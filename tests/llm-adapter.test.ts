import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AcpProcessPool } from "../src/acp/process-pool.js";
import { PerSessionMcpBridge } from "../src/bridge/mcp-server.js";
import { AcpCatalogService } from "../src/catalog/catalog.js";
import { validateServerList } from "../src/config/schema.js";
import type { StreamChunk } from "../src/dsh-contracts.js";
import { GenericAcpLlmAdapter } from "../src/llm/adapter.js";

const MOCK_SERVER = resolve(process.cwd(), "tests/mock-acp-server.mjs");
const BRIDGE_BIN = resolve(process.cwd(), "bin/mcp-bridge.mjs");

async function collectChunks(iter: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = [];
  for await (const c of iter) out.push(c);
  return out;
}

describe("GenericAcpLlmAdapter end-to-end", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it("streams reasoning + text and round-trips parked MCP tool calls over stdio-bridge (per-session)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "generic-acp-e2e-"));
    const pool = new AcpProcessPool();
    const bridge = new PerSessionMcpBridge();
    const catalog = new AcpCatalogService({ cacheFilePath: join(tmp, "cache.json"), probeTimeoutMs: 10_000 });
    const adapter = new GenericAcpLlmAdapter({
      pool,
      bridge,
      catalog,
      bridgeBinPath: BRIDGE_BIN,
      defaultCwd: tmp,
    });
    cleanups.push(async () => {
      await adapter.dispose();
      await pool.dispose();
      await bridge.stop();
      rmSync(tmp, { recursive: true, force: true });
    });

    const servers = validateServerList([
      {
        id: "mock-codex",
        label: "Mock Codex ACP",
        command: process.execPath,
        args: [MOCK_SERVER],
        env: { MOCK_ACP_CAP_HTTP: "0", MOCK_ACP_RESUME: "1" },
        multiplex: "per-session",
        mcpTransport: "stdio-bridge",
        exposeAsLlm: true,
      },
    ]);
    adapter.setServers(servers);

    const models = await adapter.listModels("acp.mock-codex");
    expect(models.length).toBeGreaterThan(0);

    // Step 1: trigger a tool call via mock ACP directive "CALL_TOOL:echo_test"
    const step1 = await collectChunks(
      adapter.stream({
        provider: "acp.mock-codex",
        model: models[0]!.id,
        reasoningEffort: "high",
        sessionId: "sess-tool-1",
        messages: [{ role: "user", content: "Please CALL_TOOL:echo_test:{\"msg\":\"ping\"} now" }],
        tools: [
          {
            name: "echo_test",
            description: "Echo input text",
            parameters: { type: "object", properties: { msg: { type: "string" } } },
          },
        ],
      }),
    );

    const toolEnd = step1.find((c) => c.type === "block-end" && c.block.type === "tool-call");
    expect(toolEnd).toBeDefined();
    const toolBlock = (toolEnd as Extract<StreamChunk, { type: "block-end" }>).block as {
      type: "tool-call";
      id: string;
      name: string;
      arguments: string;
    };
    expect(toolBlock.name).toBe("echo_test");
    expect(step1.at(-1)).toMatchObject({ type: "finish", reason: { kind: "tool-calls" } });

    // Step 2: feed back tool result into the same session -> resumes in-flight ACP turn
    const step2 = await collectChunks(
      adapter.stream({
        provider: "acp.mock-codex",
        model: models[0]!.id,
        sessionId: "sess-tool-1",
        messages: [
          { role: "user", content: "Please CALL_TOOL:echo_test:{\"msg\":\"ping\"} now" },
          { role: "assistant", content: [toolBlock] },
          { role: "tool", toolCallId: toolBlock.id, toolName: "echo_test", content: "RESULT_FROM_DSH_SANDBOX" },
        ],
        tools: [
          {
            name: "echo_test",
            description: "Echo input text",
            parameters: { type: "object", properties: { msg: { type: "string" } } },
          },
        ],
      }),
    );

    const textDeltas = step2
      .filter((c): c is Extract<StreamChunk, { type: "text-delta" }> => c.type === "text-delta")
      .map((c) => c.text)
      .join("");
    expect(textDeltas).toContain("RESULT_FROM_DSH_SANDBOX");
    expect(textDeltas).toContain("reply[mock-pro/high]");
    expect(step2.at(-1)).toMatchObject({ type: "finish", reason: { kind: "stop" } });
  });

  it("denies external native tool permission prompts on the LlmAdapter path", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "generic-acp-perm-"));
    const pool = new AcpProcessPool();
    const bridge = new PerSessionMcpBridge();
    const catalog = new AcpCatalogService({ cacheFilePath: join(tmp, "cache.json"), probeTimeoutMs: 10_000 });
    const adapter = new GenericAcpLlmAdapter({
      pool,
      bridge,
      catalog,
      bridgeBinPath: BRIDGE_BIN,
      defaultCwd: tmp,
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
          id: "mock-perm",
          label: "Mock Perm",
          command: process.execPath,
          args: [MOCK_SERVER],
          env: { MOCK_ACP_CAP_HTTP: "1" },
          multiplex: "per-session",
          mcpTransport: "auto",
          exposeAsLlm: true,
        },
      ]),
    );

    const chunks = await collectChunks(
      adapter.stream({
        provider: "acp.mock-perm",
        model: "mock-pro",
        sessionId: "sess-perm-1",
        messages: [{ role: "user", content: "Try REQUEST_PERMISSION native shell" }],
      }),
    );
    const text = chunks
      .filter((c): c is Extract<StreamChunk, { type: "text-delta" }> => c.type === "text-delta")
      .map((c) => c.text)
      .join("");
    expect(text).toContain("permission=selected:reject-once");
    expect(chunks.at(-1)).toMatchObject({ type: "finish", reason: { kind: "stop" } });
  });

  it("isolates concurrent sessions sharing one ACP process (shared + http MCP)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "generic-acp-shared-"));
    const pool = new AcpProcessPool();
    const bridge = new PerSessionMcpBridge();
    const catalog = new AcpCatalogService({ cacheFilePath: join(tmp, "cache.json"), probeTimeoutMs: 10_000 });
    const adapter = new GenericAcpLlmAdapter({
      pool,
      bridge,
      catalog,
      bridgeBinPath: BRIDGE_BIN,
      defaultCwd: tmp,
    });
    cleanups.push(async () => {
      await adapter.dispose();
      await pool.dispose();
      await bridge.stop();
      rmSync(tmp, { recursive: true, force: true });
    });

    const servers = validateServerList([
      {
        id: "mock-shared",
        label: "Mock Shared ACP",
        command: process.execPath,
        args: [MOCK_SERVER],
        env: { MOCK_ACP_CAP_HTTP: "1", MOCK_ACP_RESUME: "1" },
        multiplex: "shared",
        mcpTransport: "auto",
        exposeAsLlm: true,
      },
    ]);
    adapter.setServers(servers);

    const [chunksA, chunksB] = await Promise.all([
      collectChunks(
        adapter.stream({
          provider: "acp.mock-shared",
          model: "mock-model-pro",
          sessionId: "lead-session",
          messages: [{ role: "user", content: "Hello ALPHA" }],
        }),
      ),
      collectChunks(
        adapter.stream({
          provider: "acp.mock-shared",
          model: "mock-model-pro",
          sessionId: "subagent-session",
          messages: [{ role: "user", content: "Hello BETA" }],
        }),
      ),
    ]);

    const textA = chunksA
      .filter((c): c is Extract<StreamChunk, { type: "text-delta" }> => c.type === "text-delta")
      .map((c) => c.text)
      .join("");
    const textB = chunksB
      .filter((c): c is Extract<StreamChunk, { type: "text-delta" }> => c.type === "text-delta")
      .map((c) => c.text)
      .join("");

    expect(textA).toContain("ALPHA");
    expect(textA).not.toContain("BETA");
    expect(textB).toContain("BETA");
    expect(textB).not.toContain("ALPHA");
  });
});
