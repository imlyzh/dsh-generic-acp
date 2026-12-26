import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AcpProcessPool } from "../src/acp/process-pool.js";
import { PerSessionMcpBridge } from "../src/bridge/mcp-server.js";
import { AcpCatalogService } from "../src/catalog/catalog.js";
import { validateServerList } from "../src/config/schema.js";
import type { RequestMessage, StreamChunk } from "../src/dsh-contracts.js";
import { GenericAcpLlmAdapter } from "../src/llm/adapter.js";
import {
  capturePrefixSnapshot,
  decideSessionReuse,
  detectUpstreamCompactionCliff,
  DSH_TOOL_RESULT_PRUNE_MARKER,
  type UpstreamCompactionAlert,
} from "../src/llm/session-reuse.js";

const MOCK_SERVER = resolve(process.cwd(), "tests/mock-acp-server.mjs");
const BRIDGE_BIN = resolve(process.cwd(), "bin/mcp-bridge.mjs");

async function collectText(iter: AsyncIterable<StreamChunk>): Promise<string> {
  const parts: string[] = [];
  for await (const c of iter) {
    if (c.type === "text-delta") parts.push(c.text);
  }
  return parts.join("");
}

describe("DSH Single Compaction Authority & double-compaction prevention", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("reuses warm session across dynamic system refreshes and retirable notice/snapshot injections", () => {
    const turn1: RequestMessage[] = [
      { role: "system", content: "System prompt v1" },
      { role: "user", id: "n1", source: { kind: "host", form: "notice" }, content: "Time: 09:00" },
      { role: "user", id: "u1", content: "Hello world" },
    ];
    const snap = capturePrefixSnapshot(turn1);

    const turn2: RequestMessage[] = [
      { role: "system", content: "System prompt v2 (new skill catalog)" },
      // Notice n1 retired and replaced with developer snapshot!
      { role: "developer", id: "d1", content: "Updated tool catalog" },
      { role: "user", id: "u1", content: "Hello world" },
      { role: "assistant", id: "a1", content: [{ type: "text", text: "Hi!" }] },
      { role: "user", id: "u2", content: "Follow-up" },
    ];
    const decision = decideSessionReuse(snap, turn2);
    expect(decision.kind).toBe("reuse");
    if (decision.kind === "reuse") {
      expect(turn2[decision.deltaStartIndex]?.id).toBe("a1");
    }
  });

  it("triggers reset-fresh on DSH compact-checkpoint or in-place tool-result pruning", () => {
    const before: RequestMessage[] = [
      { role: "user", id: "u1", content: "Run big build" },
      { role: "assistant", id: "a1", content: [{ type: "tool-call", id: "tc1", name: "bash", arguments: "{}" }] },
      { role: "tool", id: "t1", toolCallId: "tc1", toolName: "bash", content: "FULL_100KB_LOG_OUTPUT" },
    ];
    const snap = capturePrefixSnapshot(before);

    // Case A: DSH compact-checkpoint replaces earlier turns
    const afterCompact: RequestMessage[] = [
      {
        role: "user",
        id: "cp1",
        source: { kind: "compact-checkpoint" },
        content: "Summary of prior conversation",
      },
      { role: "user", id: "u2", content: "Continue" },
    ];
    const d1 = decideSessionReuse(snap, afterCompact);
    expect(d1).toMatchObject({ kind: "reset-fresh", trigger: "compaction-checkpoint" });

    // Case B: dsh-compaction-tool-result-pruner rewrites tool result middle in place
    const afterPrune: RequestMessage[] = [
      { role: "user", id: "u1", content: "Run big build" },
      { role: "assistant", id: "a1", content: [{ type: "tool-call", id: "tc1", name: "bash", arguments: "{}" }] },
      {
        role: "tool",
        id: "t1",
        toolCallId: "tc1",
        toolName: "bash",
        content: `HEAD${DSH_TOOL_RESULT_PRUNE_MARKER}TAIL`,
      },
      { role: "user", id: "u2", content: "Next" },
    ];
    const d2 = decideSessionReuse(snap, afterPrune);
    expect(d2).toMatchObject({ kind: "reset-fresh", trigger: "prefix-pruned-or-rewritten" });
  });

  it("isolates purpose:compaction requests and resets main ACP session cleanly after DSH compacts", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "generic-acp-compact-"));
    const pool = new AcpProcessPool();
    const bridge = new PerSessionMcpBridge();
    const catalog = new AcpCatalogService({ cacheFilePath: join(tmp, "cache.json"), probeTimeoutMs: 10_000 });
    const resets: Array<{ trigger: string; reason: string }> = [];
    const adapter = new GenericAcpLlmAdapter({
      pool,
      bridge,
      catalog,
      bridgeBinPath: BRIDGE_BIN,
      defaultCwd: tmp,
      onSessionReset: (info) => resets.push({ trigger: info.trigger, reason: info.reason }),
    });
    cleanups.push(async () => {
      await adapter.dispose();
      await pool.dispose();
      await bridge.stop();
      rmSync(tmp, { recursive: true, force: true });
    });

    adapter.setServers(
      validateServerList([
        {
          id: "mock-compact",
          label: "Mock Compact",
          command: process.execPath,
          args: [MOCK_SERVER],
          env: { MOCK_ACP_CAP_HTTP: "1" },
          multiplex: "shared",
          mcpTransport: "auto",
          defaultContextWindow: 180000,
          exposeAsLlm: true,
        },
      ]),
    );

    // Verify defaultContextWindow is surfaced via resolveModel()
    const resolved = await adapter.resolveModel("acp.mock-compact", "mock-pro");
    expect(resolved.context).toEqual({ contextWindow: 180000 });

    // Turn 1: establish main session
    const t1 = await collectText(
      adapter.stream({
        provider: "acp.mock-compact",
        model: "mock-pro",
        sessionId: "main-sess-1",
        messages: [{ role: "user", id: "u1", content: "TURN_ONE_MARKER" }],
      }),
    );
    expect(t1).toContain("TURN_ONE_MARKER");
    expect(resets).toHaveLength(0);

    // Auxiliary compaction summarizer call sharing the SAME sessionId MUST NOT pollute or reset main session
    const aux = await collectText(
      adapter.stream({
        provider: "acp.mock-compact",
        model: "mock-pro",
        sessionId: "main-sess-1",
        purpose: "compaction",
        messages: [{ role: "user", content: "Summarize TURN_ONE_MARKER" }],
      }),
    );
    expect(aux).toContain("Summarize TURN_ONE_MARKER");
    expect(resets).toHaveLength(0);

    // Turn 2 (warm delta reuse): main session still intact, sends only delta (no TURN_ONE_MARKER re-sent)
    const t2 = await collectText(
      adapter.stream({
        provider: "acp.mock-compact",
        model: "mock-pro",
        sessionId: "main-sess-1",
        messages: [
          { role: "user", id: "u1", content: "TURN_ONE_MARKER" },
          { role: "assistant", id: "a1", content: [{ type: "text", text: "ok" }] },
          { role: "user", id: "u2", content: "TURN_TWO_DELTA" },
        ],
      }),
    );
    expect(t2).toContain("TURN_TWO_DELTA");
    expect(t2).not.toContain("TURN_ONE_MARKER");
    expect(resets).toHaveLength(0);

    // Turn 3: DSH commits a compact-checkpoint -> adapter MUST reset-fresh and replay compacted history cleanly
    const t3 = await collectText(
      adapter.stream({
        provider: "acp.mock-compact",
        model: "mock-pro",
        sessionId: "main-sess-1",
        messages: [
          {
            role: "user",
            id: "cp-1",
            source: { kind: "compact-checkpoint" },
            content: "COMPACTED_SUMMARY_V1",
          },
          { role: "user", id: "u3", content: "TURN_THREE_AFTER_COMPACT" },
        ],
      }),
    );
    expect(resets).toHaveLength(1);
    expect(resets[0]?.trigger).toBe("compaction-checkpoint");
    expect(t3).toContain("COMPACTED_SUMMARY_V1");
    expect(t3).toContain("TURN_THREE_AFTER_COMPACT");
  });

  it("detects suspected upstream auto-compaction when inputTokens drops sharply on a warm session", async () => {
    expect(detectUpstreamCompactionCliff(20_000, 8_000)).toBe(true);
    expect(detectUpstreamCompactionCliff(20_000, 18_000)).toBe(false);
    expect(detectUpstreamCompactionCliff(5_000, 1_000)).toBe(false);

    const tmp = mkdtempSync(join(tmpdir(), "generic-acp-cliff-"));
    const pool = new AcpProcessPool();
    const bridge = new PerSessionMcpBridge();
    const catalog = new AcpCatalogService({ cacheFilePath: join(tmp, "cache.json"), probeTimeoutMs: 10_000 });
    const alerts: UpstreamCompactionAlert[] = [];
    const adapter = new GenericAcpLlmAdapter({
      pool,
      bridge,
      catalog,
      bridgeBinPath: BRIDGE_BIN,
      defaultCwd: tmp,
      cliffCheckMinTokens: 500,
      onUpstreamCompactionSuspected: (a) => alerts.push(a),
    });
    cleanups.push(async () => {
      await adapter.dispose();
      await pool.dispose();
      await bridge.stop();
      rmSync(tmp, { recursive: true, force: true });
    });

    adapter.setServers(
      validateServerList([
        {
          id: "mock-cliff",
          label: "Mock Cliff",
          command: process.execPath,
          args: [MOCK_SERVER],
          env: { MOCK_ACP_CAP_HTTP: "1" },
          multiplex: "shared",
          mcpTransport: "auto",
          exposeAsLlm: true,
        },
      ]),
    );

    // Mock server reports inputTokens = promptText.length; send a big turn 1 (>500 chars) then tiny delta turn 2
    const bigMsg = "X".repeat(900);
    await collectText(
      adapter.stream({
        provider: "acp.mock-cliff",
        model: "mock-pro",
        sessionId: "cliff-sess",
        messages: [{ role: "user", id: "u1", content: bigMsg }],
      }),
    );
    await collectText(
      adapter.stream({
        provider: "acp.mock-cliff",
        model: "mock-pro",
        sessionId: "cliff-sess",
        messages: [
          { role: "user", id: "u1", content: bigMsg },
          { role: "user", id: "u2", content: "ok" },
        ],
      }),
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.currentInputTokens).toBeLessThan(alerts[0]!.previousInputTokens * 0.65);
  });
});
