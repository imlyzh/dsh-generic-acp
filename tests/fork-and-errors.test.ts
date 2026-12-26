import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { JsonRpcError } from "../src/acp/jsonrpc.js";
import { AcpProcessPool } from "../src/acp/process-pool.js";
import { PerSessionMcpBridge } from "../src/bridge/mcp-server.js";
import { AcpCatalogService } from "../src/catalog/catalog.js";
import { validateServerList } from "../src/config/schema.js";
import type { StreamChunk } from "../src/dsh-contracts.js";
import { GenericAcpLlmAdapter } from "../src/llm/adapter.js";
import { formatAcpError, redactSensitiveErrorText } from "../src/llm/error-format.js";
import { AcpSessionStore } from "../src/llm/session-store.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER = resolve(HERE, "mock-acp-server.mjs");

async function collectStream(iterable: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

function extractText(chunks: readonly StreamChunk[]): string {
  return chunks
    .filter((c): c is Extract<StreamChunk, { type: "text-delta" }> => c.type === "text-delta")
    .map((c) => c.text)
    .join("");
}

describe("v0.5.0: native session/fork fast-path with strict cut-point fallback", () => {
  const tempDirs: string[] = [];
  const disposables: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (disposables.length > 0) {
      const fn = disposables.pop()!;
      await fn();
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("uses native session/fork with incremental tail only on exact HEAD match (memory & persisted) and persists child", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gacp-fork-ok-"));
    tempDirs.push(dir);
    const storePath = join(dir, "sessions.json");
    const catalogPath = join(dir, "catalog.json");

    const [server] = validateServerList([
      {
        id: "forkable",
        label: "Forkable ACP",
        command: process.execPath,
        args: [MOCK_SERVER],
        env: { MOCK_ACP_FORK: "1" },
        multiplex: "shared",
        persistSessions: true,
      },
    ]);

    const bridge = new PerSessionMcpBridge();
    await bridge.start();
    const pool = new AcpProcessPool();
    const sessionStore = new AcpSessionStore({ filePath: storePath });
    const adapter = new GenericAcpLlmAdapter({
      pool,
      bridge,
      catalog: new AcpCatalogService({ cacheFilePath: catalogPath }),
      sessionStore,
      defaultCwd: dir,
    });
    disposables.push(async () => {
      await adapter.dispose();
      await pool.dispose();
      await bridge.stop();
    });
    adapter.setServers([server!]);

    // 1. Run parent turn 1
    const parentChunks = await collectStream(adapter.stream({
      provider: server!.providerId,
      model: "mock-pro",
      sessionId: "parent-1",
      messages: [{ role: "user", content: "parent question alpha" }],
    }));
    const parentReply = extractText(parentChunks);
    expect(parentReply).toContain("parent question alpha");
    expect(sessionStore.get(`${server!.providerId}:parent-1`)?.lastAssistantHash).toBeDefined();

    // 2. Fork child-1 at exact parent HEAD -> must call session/fork and send ONLY child delta
    const childChunks = await collectStream(adapter.stream({
      provider: server!.providerId,
      model: "mock-pro",
      sessionId: "child-1",
      messages: [
        { role: "user", content: "parent question alpha" },
        { role: "assistant", content: parentReply },
        { role: "user", content: "child follow-up beta" },
      ],
    }));
    const childReply = extractText(childChunks);
    expect(childReply).toContain("forked=mock-sess-");
    expect(childReply).toContain("child follow-up beta");
    expect(childReply).not.toContain("parent question alpha");
    expect(childReply).not.toContain("<dsh-acp-policy>");

    // Forked child must also be persisted into AcpSessionStore with its own distinct acpSessionId
    const parentRec = sessionStore.get(`${server!.providerId}:parent-1`);
    const childRec = sessionStore.get(`${server!.providerId}:child-1`);
    expect(childRec).toBeDefined();
    expect(childRec!.acpSessionId).not.toBe(parentRec!.acpSessionId);
    expect(childRec!.acpSessionId).toMatch(/^mock-fork-/);

    // 3. Simulate restart: new adapter with persisted store forks child-2 from persisted parent-1
    await adapter.dispose();
    await pool.dispose();
    await bridge.stop();

    const bridge2 = new PerSessionMcpBridge();
    await bridge2.start();
    const pool2 = new AcpProcessPool();
    const adapter2 = new GenericAcpLlmAdapter({
      pool: pool2,
      bridge: bridge2,
      catalog: new AcpCatalogService({ cacheFilePath: catalogPath }),
      sessionStore: new AcpSessionStore({ filePath: storePath }),
      defaultCwd: dir,
    });
    disposables.push(async () => {
      await adapter2.dispose();
      await pool2.dispose();
      await bridge2.stop();
    });
    adapter2.setServers([server!]);

    const child2Chunks = await collectStream(adapter2.stream({
      provider: server!.providerId,
      model: "mock-pro",
      sessionId: "child-2-after-restart",
      messages: [
        { role: "user", content: "parent question alpha" },
        { role: "assistant", content: parentReply },
        { role: "user", content: "child after restart gamma" },
      ],
    }));
    const child2Reply = extractText(child2Chunks);
    expect(child2Reply).toContain(`forked=${parentRec!.acpSessionId}`);
    expect(child2Reply).toContain("child after restart gamma");
    expect(child2Reply).not.toContain("parent question alpha");
  });

  it("refuses native fork and falls back to session/new + replay when parent has advanced, fork is unsupported, RPC fails, or compaction occurred", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gacp-fork-fb-"));
    tempDirs.push(dir);

    const [advServer, noForkServer, rejectForkServer] = validateServerList([
      {
        id: "adv-parent",
        label: "Advanced Parent",
        command: process.execPath,
        args: [MOCK_SERVER],
        env: { MOCK_ACP_FORK: "1" },
        multiplex: "shared",
      },
      {
        id: "no-fork",
        label: "No Fork",
        command: process.execPath,
        args: [MOCK_SERVER],
        env: { MOCK_ACP_FORK: "0" },
        multiplex: "shared",
      },
      {
        id: "reject-fork",
        label: "Reject Fork",
        command: process.execPath,
        args: [MOCK_SERVER],
        env: { MOCK_ACP_FORK: "1", MOCK_ACP_REJECT_FORK: "1" },
        multiplex: "shared",
      },
    ]);

    const bridge = new PerSessionMcpBridge();
    await bridge.start();
    const pool = new AcpProcessPool();
    const adapter = new GenericAcpLlmAdapter({
      pool,
      bridge,
      catalog: new AcpCatalogService({ cacheFilePath: join(dir, "catalog.json") }),
      defaultCwd: dir,
    });
    disposables.push(async () => {
      await adapter.dispose();
      await pool.dispose();
      await bridge.stop();
    });
    adapter.setServers([advServer!, noForkServer!, rejectForkServer!]);

    // Case A: Parent completes turn 1 AND advances to turn 2; child tries to fork from turn 1 -> MUST NOT fork.
    const t1Reply = extractText(await collectStream(adapter.stream({
      provider: advServer!.providerId,
      model: "mock-pro",
      sessionId: "p-adv",
      messages: [{ role: "user", content: "turn 1 msg" }],
    })));
    await collectStream(adapter.stream({
      provider: advServer!.providerId,
      model: "mock-pro",
      sessionId: "p-adv",
      messages: [
        { role: "user", content: "turn 1 msg" },
        { role: "assistant", content: t1Reply },
        { role: "user", content: "turn 2 secret parent msg" },
      ],
    }));
    const staleChildReply = extractText(await collectStream(adapter.stream({
      provider: advServer!.providerId,
      model: "mock-pro",
      sessionId: "c-stale",
      messages: [
        { role: "user", content: "turn 1 msg" },
        { role: "assistant", content: t1Reply },
        { role: "user", content: "stale branch question" },
      ],
    })));
    expect(staleChildReply).not.toContain("forked=");
    expect(staleChildReply).toContain("<dsh-acp-policy>");
    expect(staleChildReply).toContain("turn 1 msg");
    expect(staleChildReply).toContain("stale branch question");
    expect(staleChildReply).not.toContain("turn 2 secret parent msg");

    // Case B: Child contains a compaction checkpoint -> MUST NOT fork.
    const compactedChildReply = extractText(await collectStream(adapter.stream({
      provider: advServer!.providerId,
      model: "mock-pro",
      sessionId: "c-compacted",
      messages: [
        { role: "user", content: "turn 1 msg" },
        { role: "assistant", content: t1Reply },
        { role: "user", content: "turn 2 secret parent msg" },
        { role: "user", content: "compacted summary", source: { kind: "compact-checkpoint" } },
        { role: "user", content: "after compact fork" },
      ],
    })));
    expect(compactedChildReply).not.toContain("forked=");
    expect(compactedChildReply).toContain("after compact fork");

    // Case C: Server does not advertise sessionCapabilities.fork -> falls back cleanly.
    const nfParentReply = extractText(await collectStream(adapter.stream({
      provider: noForkServer!.providerId,
      model: "mock-pro",
      sessionId: "p-nf",
      messages: [{ role: "user", content: "nf parent" }],
    })));
    const nfChildReply = extractText(await collectStream(adapter.stream({
      provider: noForkServer!.providerId,
      model: "mock-pro",
      sessionId: "c-nf",
      messages: [
        { role: "user", content: "nf parent" },
        { role: "assistant", content: nfParentReply },
        { role: "user", content: "nf child" },
      ],
    })));
    expect(nfChildReply).not.toContain("forked=");
    expect(nfChildReply).toContain("nf parent");
    expect(nfChildReply).toContain("nf child");

    // Case D: Server advertises fork but session/fork RPC rejects -> seamless fallback to session/new + replay.
    const rfParentReply = extractText(await collectStream(adapter.stream({
      provider: rejectForkServer!.providerId,
      model: "mock-pro",
      sessionId: "p-rf",
      messages: [{ role: "user", content: "rf parent" }],
    })));
    const rfChildReply = extractText(await collectStream(adapter.stream({
      provider: rejectForkServer!.providerId,
      model: "mock-pro",
      sessionId: "c-rf",
      messages: [
        { role: "user", content: "rf parent" },
        { role: "assistant", content: rfParentReply },
        { role: "user", content: "rf child" },
      ],
    })));
    expect(rfChildReply).not.toContain("forked=");
    expect(rfChildReply).toContain("<dsh-acp-policy>");
    expect(rfChildReply).toContain("rf parent");
    expect(rfChildReply).toContain("rf child");
  });
});

describe("v0.5.0: upstream rate-limit and quota error formatting", () => {
  const tempDirs: string[] = [];
  const disposables: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (disposables.length > 0) {
      const fn = disposables.pop()!;
      await fn();
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("formats explicit retry-after seconds, ISO timestamps, Unix epoch, relative durations, no-time errors, redaction, and non-rate-limit errors", () => {
    const nowMs = Date.parse("2026-12-26T10:00:00Z");
    const tz = "Asia/Shanghai";

    // 1. Structured retry_after seconds
    const secErr = formatAcpError(
      new JsonRpcError(429, "Too Many Requests", { retry_after: 180 }),
      { nowMs, timeZone: tz },
    );
    expect(secErr.code).toBe("ACP_RATE_LIMITED");
    expect(secErr.isRateLimit).toBe(true);
    expect(secErr.retryAfterMs).toBe(180_000);
    expect(secErr.message).toContain("2026-12-26 18:03");
    expect(secErr.message).toContain("3 分钟");

    // 2. Explicit ISO-8601 resetsAt timestamp
    const isoErr = formatAcpError(
      new JsonRpcError(-32000, "RESOURCE_EXHAUSTED: daily quota exceeded", { resetsAt: "2026-12-26T12:15:00Z" }),
      { nowMs, timeZone: tz },
    );
    expect(isoErr.code).toBe("ACP_RATE_LIMITED");
    expect(isoErr.resetsAt).toBe("2026-12-26T12:15:00.000Z");
    expect(isoErr.retryAfterMs).toBe(2 * 3_600_000 + 15 * 60_000);
    expect(isoErr.message).toContain("2026-12-26 20:15");
    expect(isoErr.message).toContain("2 小时 15 分钟");

    // 3. Unix epoch seconds
    const epochSec = Math.floor(Date.parse("2026-12-26T10:45:00Z") / 1000);
    const epochErr = formatAcpError(
      new JsonRpcError(-32000, "Rate limit reached", { reset_at: epochSec }),
      { nowMs, timeZone: tz },
    );
    expect(epochErr.code).toBe("ACP_RATE_LIMITED");
    expect(epochErr.retryAfterMs).toBe(45 * 60_000);
    expect(epochErr.message).toContain("2026-12-26 18:45");

    // 4. Relative duration in text (compound hours+minutes and short seconds)
    const relCompound = formatAcpError(
      new Error("Usage limit reached. Please try again in 2h 15m."),
      { nowMs, timeZone: tz },
    );
    expect(relCompound.code).toBe("ACP_RATE_LIMITED");
    expect(relCompound.retryAfterMs).toBe(135 * 60_000);
    expect(relCompound.message).toContain("2026-12-26 20:15");

    const relShort = formatAcpError(
      new Error("HTTP 429 rate_limit: wait 45s before retrying"),
      { nowMs, timeZone: tz },
    );
    expect(relShort.retryAfterMs).toBe(45_000);
    expect(relShort.message).toContain("45 秒");
    expect(relShort.message).toContain("18:00:45");

    // 5. No explicit reset time -> MUST NOT fabricate/guess any timestamp or duration
    const noTime = formatAcpError(
      new Error("Insufficient credits: account quota exhausted"),
      { nowMs, timeZone: tz },
    );
    expect(noTime.code).toBe("ACP_RATE_LIMITED");
    expect(noTime.retryAfterMs).toBeUndefined();
    expect(noTime.resetsAt).toBeUndefined();
    expect(noTime.message).toContain("上游未返回明确的重置时间");
    expect(noTime.message).not.toContain("预计重置时间");

    // 6. Redaction of tokens & API keys
    const redacted = redactSensitiveErrorText(
      "429 Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef api_key=sk-proj-abc1234567890xyz AIzaSyD12345678901234567890123",
    );
    expect(redacted).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(redacted).not.toContain("sk-proj-abc1234567890xyz");
    expect(redacted).not.toContain("AIzaSyD12345678901234567890123");

    // 7. Ordinary non-rate-limit error remains ACP_PROMPT_ERROR / ACP_SESSION_ERROR
    const normalPrompt = formatAcpError(new Error("ENOENT: file not found"), { stage: "prompt" });
    expect(normalPrompt.isRateLimit).toBe(false);
    expect(normalPrompt.code).toBe("ACP_PROMPT_ERROR");
    const normalSess = formatAcpError(new Error("spawn failed"), { stage: "session" });
    expect(normalSess.isRateLimit).toBe(false);
    expect(normalSess.code).toBe("ACP_SESSION_ERROR");
  });

  it("formats rate-limit errors end-to-end on both session/prompt and session/new", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gacp-rl-e2e-"));
    tempDirs.push(dir);

    const [promptRlServer, sessionRlServer] = validateServerList([
      {
        id: "rl-prompt",
        label: "RL Prompt",
        command: process.execPath,
        args: [MOCK_SERVER],
        multiplex: "per-session",
      },
      {
        id: "rl-session",
        label: "RL Session",
        command: process.execPath,
        args: [MOCK_SERVER],
        env: { MOCK_ACP_NEW_SESSION_RATE_LIMIT: "1" },
        multiplex: "per-session",
      },
    ]);

    const bridge = new PerSessionMcpBridge();
    await bridge.start();
    const pool = new AcpProcessPool();
    const adapter = new GenericAcpLlmAdapter({
      pool,
      bridge,
      catalog: new AcpCatalogService({ cacheFilePath: join(dir, "catalog.json") }),
      defaultCwd: dir,
    });
    disposables.push(async () => {
      await adapter.dispose();
      await pool.dispose();
      await bridge.stop();
    });
    adapter.setServers([promptRlServer!, sessionRlServer!]);

    // 1. session/prompt rate-limit with ISO timestamp & Bearer secret redaction
    const rlChunks = await collectStream(adapter.stream({
      provider: promptRlServer!.providerId,
      model: "mock-pro",
      sessionId: "rl-s1",
      messages: [{ role: "user", content: "TRIGGER_RATE_LIMIT_ISO" }],
    }));
    const finish = rlChunks.find((c) => c.type === "finish") as Extract<StreamChunk, { type: "finish" }>;
    expect(finish.reason.kind).toBe("error");
    if (finish.reason.kind === "error") {
      expect(finish.reason.failure.code).toBe("ACP_RATE_LIMITED");
      expect(finish.reason.failure.message).toContain("预计重置时间");
      expect(finish.reason.failure.message).not.toContain("secret_token_1234567890");
    }

    // 2. session/prompt rate-limit with retry_after seconds -> sets providerRetryAfterMs
    const rlRetryChunks = await collectStream(adapter.stream({
      provider: promptRlServer!.providerId,
      model: "mock-pro",
      sessionId: "rl-s2",
      messages: [{ role: "user", content: "TRIGGER_RATE_LIMIT_RETRY_AFTER" }],
    }));
    const finish2 = rlRetryChunks.find((c) => c.type === "finish") as Extract<StreamChunk, { type: "finish" }>;
    expect(finish2.reason.kind).toBe("error");
    if (finish2.reason.kind === "error") {
      expect(finish2.reason.failure.code).toBe("ACP_RATE_LIMITED");
      expect(finish2.reason.failure.providerRetryAfterMs).toBe(120_000);
      expect(finish2.reason.failure.message).toContain("2 分钟");
    }

    // 3. session/prompt rate-limit without explicit timing -> does not guess reset time
    const rlNoTimeChunks = await collectStream(adapter.stream({
      provider: promptRlServer!.providerId,
      model: "mock-pro",
      sessionId: "rl-s3",
      messages: [{ role: "user", content: "TRIGGER_RATE_LIMIT_NO_TIME" }],
    }));
    const finish3 = rlNoTimeChunks.find((c) => c.type === "finish") as Extract<StreamChunk, { type: "finish" }>;
    expect(finish3.reason.kind).toBe("error");
    if (finish3.reason.kind === "error") {
      expect(finish3.reason.failure.code).toBe("ACP_RATE_LIMITED");
      expect(finish3.reason.failure.providerRetryAfterMs).toBeUndefined();
      expect(finish3.reason.failure.message).not.toContain("预计重置时间");
    }

    // 4. session/new rate-limit -> throws LlmError with ACP_RATE_LIMITED, providerRetryAfterMs, and redacted key
    let caught: unknown;
    try {
      await collectStream(adapter.stream({
        provider: sessionRlServer!.providerId,
        model: "mock-pro",
        sessionId: "rl-sess-1",
        messages: [{ role: "user", content: "hello" }],
      }));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    const llmErr = caught as { code?: string; message?: string; failure?: { code?: string; providerRetryAfterMs?: number } };
    expect(llmErr.code ?? llmErr.failure?.code).toBe("ACP_RATE_LIMITED");
    expect(llmErr.failure?.providerRetryAfterMs).toBe(90_000);
    expect(String(llmErr.message)).not.toContain("sk-secret1234567890abcd");
  });

  it("correlates minimal session/request_permission stubs with prior session/update tool_call metadata for bridged MCP tools", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gacp-min-perm-"));
    tempDirs.push(dir);

    const [server] = validateServerList([
      {
        id: "codex-style",
        label: "Codex Style MCP Perm",
        command: process.execPath,
        args: [MOCK_SERVER],
        multiplex: "per-session",
        mcpTransport: "http",
        nativeRefusalLimit: 3,
      },
    ]);

    const bridge = new PerSessionMcpBridge();
    await bridge.start();
    const pool = new AcpProcessPool();
    const adapter = new GenericAcpLlmAdapter({
      pool,
      bridge,
      catalog: new AcpCatalogService({ cacheFilePath: join(dir, "catalog.json") }),
      defaultCwd: dir,
    });
    disposables.push(async () => {
      await adapter.dispose();
      await pool.dispose();
      await bridge.stop();
    });
    adapter.setServers([server!]);

    const tool = {
      name: "run_code",
      description: "Run code",
      parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
    };
    const step1 = await collectStream(adapter.stream({
      provider: server!.providerId,
      model: "mock-pro",
      sessionId: "min-perm-1",
      messages: [{ role: "user", content: "MINIMAL_MCP_PERM USE_MCP:run_code:{\"code\":\"1+1\"}" }],
      tools: [tool],
    }));
    const toolEnd = step1.find((c) => c.type === "block-end" && c.block.type === "tool-call");
    expect(toolEnd).toBeDefined();
    const callId = (toolEnd as Extract<StreamChunk, { type: "block-end" }> & { block: { id: string } }).block.id;

    const step2 = await collectStream(adapter.stream({
      provider: server!.providerId,
      model: "mock-pro",
      sessionId: "min-perm-1",
      messages: [
        { role: "user", content: "MINIMAL_MCP_PERM USE_MCP:run_code:{\"code\":\"1+1\"}" },
        { role: "assistant", content: [{ type: "tool-call", id: callId, name: "run_code", arguments: "{\"code\":\"1+1\"}" }] },
        { role: "tool", toolCallId: callId, toolName: "run_code", content: "2" },
      ],
      tools: [tool],
    }));
    const reply = extractText(step2);
    expect(reply).toContain("mcp=");
    expect(reply).toContain("\"text\":\"2\"");
  });

  it("injects ELECTRON_RUN_AS_NODE=1 into stdio-bridge specs and agy-minimal hooks under Electron runtimes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gacp-electron-"));
    tempDirs.push(dir);
    const bridge = new PerSessionMcpBridge();
    await bridge.start();
    disposables.push(() => bridge.stop());
    const owner = bridge.createOwner({ serverName: "dsh-tools-agy", tools: [] });
    disposables.push(() => owner.dispose());

    const spec = owner.buildStdioBridgeSpec("/tmp/mcp-bridge.mjs", {
      nodeExecutable: "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness",
      isElectron: true,
      includeEnv: true,
    });
    expect(spec.env.find((e) => e.name === "ELECTRON_RUN_AS_NODE")?.value).toBe("1");
    expect(spec.env.some((e) => e.name === "DSH_GENERIC_ACP_MCP_URL")).toBe(true);

    const { prepareCustomizationProfile } = await import("../src/acp/profiles.js");
    const { readFileSync } = await import("node:fs");
    const [agyServer] = validateServerList([{
      id: "agy-elec",
      label: "Agy Electron",
      command: "agy",
      args: ["acp"],
      customizationProfile: "agy-minimal",
    }]);
    const prof = prepareCustomizationProfile(agyServer!, {
      profilesBaseDir: dir,
      homeDir: dir,
      nodeExecutable: "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness",
      isElectron: true,
      platform: "darwin",
    });
    const hooksRaw = readFileSync(join(prof.profileDir!, ".agents", "hooks.json"), "utf8");
    expect(hooksRaw).toContain("ELECTRON_RUN_AS_NODE=1");
  });

  it("allows PascalCase ServerName/ToolName call_mcp_tool permission requests (agy ACP shape)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gacp-agy-perm-"));
    tempDirs.push(dir);
    const [server] = validateServerList([{
      id: "agy-style",
      label: "Agy Style Perm",
      command: process.execPath,
      args: [MOCK_SERVER],
      multiplex: "per-session",
      mcpTransport: "http",
    }]);
    const bridge = new PerSessionMcpBridge();
    await bridge.start();
    const pool = new AcpProcessPool();
    const adapter = new GenericAcpLlmAdapter({
      pool,
      bridge,
      catalog: new AcpCatalogService({ cacheFilePath: join(dir, "catalog.json") }),
      defaultCwd: dir,
    });
    disposables.push(async () => {
      await adapter.dispose();
      await pool.dispose();
      await bridge.stop();
    });
    adapter.setServers([server!]);

    const tool = { name: "run_code", description: "Run", parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"] } };
    const step1 = await collectStream(adapter.stream({
      provider: server!.providerId,
      model: "mock-pro",
      sessionId: "agy-perm-1",
      messages: [{ role: "user", content: "AGY_MCP_PERM USE_MCP:run_code:{\"code\":\"7*6\"}" }],
      tools: [tool],
    }));
    const toolEnd = step1.find((c) => c.type === "block-end" && c.block.type === "tool-call");
    expect(toolEnd).toBeDefined();
    const callId = (toolEnd as Extract<StreamChunk, { type: "block-end" }> & { block: { id: string } }).block.id;
    const step2 = await collectStream(adapter.stream({
      provider: server!.providerId,
      model: "mock-pro",
      sessionId: "agy-perm-1",
      messages: [
        { role: "user", content: "AGY_MCP_PERM USE_MCP:run_code:{\"code\":\"7*6\"}" },
        { role: "assistant", content: [{ type: "tool-call", id: callId, name: "run_code", arguments: "{\"code\":\"7*6\"}" }] },
        { role: "tool", toolCallId: callId, toolName: "run_code", content: "42" },
      ],
      tools: [tool],
    }));
    expect(extractText(step2)).toContain("\"text\":\"42\"");
  });

  it("isolates per-session MCP server names and omits MCP bridge on empty-tool auxiliary requests on shared processes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gacp-shared-aux-"));
    tempDirs.push(dir);
    const [server] = validateServerList([{
      id: "shared-aux",
      label: "Shared Aux Isolation",
      command: process.execPath,
      args: [MOCK_SERVER],
      multiplex: "shared",
      mcpTransport: "http",
    }]);
    const bridge = new PerSessionMcpBridge();
    await bridge.start();
    const pool = new AcpProcessPool();
    const adapter = new GenericAcpLlmAdapter({
      pool,
      bridge,
      catalog: new AcpCatalogService({ cacheFilePath: join(dir, "catalog.json") }),
      defaultCwd: dir,
    });
    disposables.push(async () => {
      await adapter.dispose();
      await pool.dispose();
      await bridge.stop();
    });
    adapter.setServers([server!]);

    const tool = { name: "run_code", description: "Run", parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"] } };
    // Run main session with run_code concurrently with a tool-less session-title auxiliary request.
    const [mainStep1, auxChunks] = await Promise.all([
      collectStream(adapter.stream({
        provider: server!.providerId,
        model: "mock-pro",
        sessionId: "main-conv",
        messages: [{ role: "user", content: "USE_MCP:run_code:{\"code\":\"1+1\"}" }],
        tools: [tool],
      })),
      collectStream(adapter.stream({
        provider: server!.providerId,
        model: "mock-pro",
        sessionId: "main-conv",
        purpose: "session-title",
        messages: [{ role: "user", content: "Generate title" }],
        tools: [],
      })),
    ]);

    const auxReply = extractText(auxChunks);
    expect(auxReply).toContain("Generate title");
    expect(auxReply).not.toContain("mcp=");

    const toolEnd = mainStep1.find((c) => c.type === "block-end" && c.block.type === "tool-call");
    expect(toolEnd).toBeDefined();
    const callId = (toolEnd as Extract<StreamChunk, { type: "block-end" }> & { block: { id: string } }).block.id;
    const mainStep2 = await collectStream(adapter.stream({
      provider: server!.providerId,
      model: "mock-pro",
      sessionId: "main-conv",
      messages: [
        { role: "user", content: "USE_MCP:run_code:{\"code\":\"1+1\"}" },
        { role: "assistant", content: [{ type: "tool-call", id: callId, name: "run_code", arguments: "{\"code\":\"1+1\"}" }] },
        { role: "tool", toolCallId: callId, toolName: "run_code", content: "2" },
      ],
      tools: [tool],
    }));
    expect(extractText(mainStep2)).toContain("\"text\":\"2\"");
  });
});
