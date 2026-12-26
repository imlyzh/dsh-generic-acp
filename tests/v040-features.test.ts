import { existsSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { AcpProcessPool } from "../src/acp/process-pool.js";
import { PerSessionMcpBridge } from "../src/bridge/mcp-server.js";
import { sanitizeRe2Pattern, sanitizeToolJsonSchema } from "../src/bridge/schema-sanitizer.js";
import { AcpCatalogService } from "../src/catalog/catalog.js";
import { validateServerList } from "../src/config/schema.js";
import type { ImageReader, StreamChunk, ToolSchema } from "../src/dsh-contracts.js";
import { GenericAcpLlmAdapter } from "../src/llm/adapter.js";
import { AcpSessionStore } from "../src/llm/session-store.js";
import { MID_TURN_EVENTS_CLOSE, MID_TURN_EVENTS_OPEN } from "../src/llm/transcript.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER = resolve(HERE, "mock-acp-server.mjs");
const TINY_PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);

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

describe("v0.4.0 features: multimodal images, <dsh-mid-turn-events>, optional schema sanitizer & session store", () => {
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

  it("sanitizes $ref/$defs, decorative keys, nullable unions, and non-RE2 patterns only when enabled", async () => {
    expect(sanitizeRe2Pattern("^[a-z0-9_-]+$")).toEqual({ pattern: "^[a-z0-9_-]+$" });
    const bad = sanitizeRe2Pattern("^(?!admin)[a-z]+$");
    expect(bad.pattern).toBeUndefined();
    expect(bad.hint).toContain("^(?!admin)[a-z]+$");

    const complexSchema: Record<string, unknown> = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      title: "ComplexTool",
      $defs: {
        Tag: { type: "string", pattern: "^(?!reserved_)[a-z]+$", examples: ["alpha"] },
      },
      type: "object",
      properties: {
        tag: { $ref: "#/$defs/Tag" },
        note: { anyOf: [{ type: "string" }, { type: "null" }] },
        mode: { const: "strict" },
      },
      required: ["tag"],
    };

    const sanitized = sanitizeToolJsonSchema(complexSchema);
    expect(sanitized.$schema).toBeUndefined();
    expect(sanitized.$defs).toBeUndefined();
    expect(sanitized.title).toBeUndefined();
    const props = sanitized.properties as Record<string, Record<string, unknown>>;
    expect(props.tag?.type).toBe("string");
    expect(props.tag?.pattern).toBeUndefined();
    expect(String(props.tag?.description)).toContain("^(?!reserved_)[a-z]+$");
    expect(props.note?.type).toBe("string");
    expect(String(props.note?.description)).toContain("nullable");
    expect(props.mode?.enum).toEqual(["strict"]);

    // Verify optional toggle on PerSessionMcpBridge tools/list: off = raw passthrough, on = sanitized.
    const bridge = new PerSessionMcpBridge();
    await bridge.start();
    disposables.push(() => bridge.stop());
    const tool: ToolSchema = { name: "check", description: "Check", parameters: complexSchema };

    const rawOwner = bridge.createOwner({ serverName: "raw", tools: [tool], sanitizeSchemas: false });
    const cleanOwner = bridge.createOwner({ serverName: "clean", tools: [tool], sanitizeSchemas: true });
    disposables.push(() => { rawOwner.dispose(); cleanOwner.dispose(); });

    const fetchList = async (url: string, token: string) => {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      return (await res.json()) as { result: { tools: Array<{ inputSchema: Record<string, unknown> }> } };
    };

    const rawList = await fetchList(rawOwner.url, rawOwner.token);
    expect(rawList.result.tools[0]?.inputSchema.$defs).toBeDefined();

    const cleanList = await fetchList(cleanOwner.url, cleanOwner.token);
    expect(cleanList.result.tools[0]?.inputSchema.$defs).toBeUndefined();
    expect((cleanList.result.tools[0]?.inputSchema.properties as Record<string, Record<string, unknown>>).tag?.type).toBe("string");
  });

  it("forwards real user images, tool-result images, and <dsh-mid-turn-events> end-to-end, with graceful fallback on text-only agents", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gacp-v040-mm-"));
    tempDirs.push(dir);

    const bridge = new PerSessionMcpBridge();
    await bridge.start();
    const pool = new AcpProcessPool();
    const catalog = new AcpCatalogService({ cacheFilePath: join(dir, "catalog.json") });
    const readImage: ImageReader = async (ref) => ({
      ref: { attachmentId: ref.attachmentId ?? "sha256:img1", mediaType: ref.mediaType ?? "image/png", bytes: TINY_PNG.byteLength },
      data: TINY_PNG,
    });
    const adapter = new GenericAcpLlmAdapter({
      pool,
      bridge,
      catalog,
      readImage,
      canReadImages: () => true,
      defaultCwd: dir,
    });
    disposables.push(async () => {
      await adapter.dispose();
      await pool.dispose();
      await bridge.stop();
    });

    const [mmServer, textOnlyServer] = validateServerList([
      {
        id: "mm-agent",
        label: "Multimodal Agent",
        command: process.execPath,
        args: [MOCK_SERVER],
        env: { MOCK_ACP_PROMPT_IMAGE: "1", MOCK_ACP_CAP_HTTP: "1" },
        multiplex: "per-session",
        mcpTransport: "http",
      },
      {
        id: "text-only",
        label: "Text Only Agent",
        command: process.execPath,
        args: [MOCK_SERVER],
        env: { MOCK_ACP_PROMPT_IMAGE: "0" },
        multiplex: "per-session",
        mcpTransport: "http",
      },
    ]);
    adapter.setServers([mmServer!, textOnlyServer!]);

    // 1. Multimodal agent advertises text+image after probing.
    const mmModels = await adapter.listModels(mmServer!.providerId);
    expect(mmModels[0]?.inputModalities).toEqual(["text", "image"]);

    // 2. Text-only agent advertises text only after probing.
    const textModels = await adapter.listModels(textOnlyServer!.providerId);
    expect(textModels[0]?.inputModalities).toEqual(["text"]);

    // 3. Send a user message with real PNG + trigger parked MCP tool call + return tool image & mid-turn host event.
    const tool: ToolSchema = {
      name: "read_image",
      description: "Read image",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    };
    const userMsg = {
      role: "user" as const,
      content: [
        { type: "text" as const, text: "Describe this and USE_MCP:read_image:{\"path\":\"shot.png\"}" },
        { type: "image" as const, attachment: { attachmentId: "sha256:u1", mediaType: "image/png", bytes: TINY_PNG.byteLength, name: "user.png" } },
      ],
    };

    const step1 = await collectStream(adapter.stream({
      provider: mmServer!.providerId,
      model: "mock-pro",
      sessionId: "conv-mm-1",
      messages: [userMsg],
      tools: [tool],
    }));
    const toolBlock = step1.find((c) => c.type === "block-end" && c.block.type === "tool-call");
    expect(toolBlock).toBeDefined();
    const callId = (toolBlock as Extract<StreamChunk, { type: "block-end" }> & { block: { id: string } }).block.id;

    const step2 = await collectStream(adapter.stream({
      provider: mmServer!.providerId,
      model: "mock-pro",
      sessionId: "conv-mm-1",
      messages: [
        userMsg,
        { role: "assistant", content: [{ type: "tool-call", id: callId, name: "read_image", arguments: "{\"path\":\"shot.png\"}" }] },
        {
          role: "tool",
          toolCallId: callId,
          toolName: "read_image",
          content: [
            { type: "text", text: "Loaded shot.png" },
            { type: "image", attachment: { attachmentId: "sha256:t1", mediaType: "image/png", bytes: TINY_PNG.byteLength, name: "shot.png" } },
          ],
        },
        {
          role: "user",
          content: [{ type: "text", text: "[subagent worker-1 finished: build passed]" }],
        },
      ],
      tools: [tool],
    }));

    const reply = extractText(step2);
    // User image reached ACP server with exact byte size.
    expect(reply).toContain(`images=[{"mimeType":"image/png","bytes":${TINY_PNG.byteLength}}]`);
    // Tool result returned BOTH text AND real MCP image block + <dsh-mid-turn-events> envelope.
    expect(reply).toContain("Loaded shot.png");
    expect(reply).toContain("\"type\":\"image\"");
    expect(reply).toContain(Buffer.from(TINY_PNG).toString("base64"));
    expect(reply).toContain(MID_TURN_EVENTS_OPEN);
    expect(reply).toContain("[subagent worker-1 finished: build passed]");
    expect(reply).toContain(MID_TURN_EVENTS_CLOSE);

    // 4. Text-only agent gracefully omits pixels without throwing.
    const textOnlyStep = await collectStream(adapter.stream({
      provider: textOnlyServer!.providerId,
      model: "mock-pro",
      sessionId: "conv-text-1",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Hello text-only" },
            { type: "image", attachment: { attachmentId: "sha256:u2", mediaType: "image/png", bytes: TINY_PNG.byteLength, name: "pic.png" } },
          ],
        },
      ],
    }));
    const textOnlyReply = extractText(textOnlyStep);
    expect(textOnlyReply).not.toContain("images=[");
    expect(textOnlyReply).toContain("Image omitted (pic.png)");
  });

  it("persists and resumes sessions across restarts only when persistSessions is enabled, with safe fallback and compaction reset", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gacp-v040-persist-"));
    tempDirs.push(dir);
    const sessionStorePath = join(dir, "sessions.json");
    const catalogPath = join(dir, "catalog.json");

    const [offServer, onServer] = validateServerList([
      {
        id: "persist-off",
        label: "Persist Off",
        command: process.execPath,
        args: [MOCK_SERVER],
        persistSessions: false,
      },
      {
        id: "persist-on",
        label: "Persist On",
        command: process.execPath,
        args: [MOCK_SERVER],
        persistSessions: true,
      },
    ]);

    // First adapter lifecycle
    const bridge1 = new PerSessionMcpBridge();
    await bridge1.start();
    const pool1 = new AcpProcessPool();
    const store1 = new AcpSessionStore({ filePath: sessionStorePath });
    const adapter1 = new GenericAcpLlmAdapter({
      pool: pool1,
      bridge: bridge1,
      catalog: new AcpCatalogService({ cacheFilePath: catalogPath }),
      sessionStore: store1,
      defaultCwd: dir,
    });
    adapter1.setServers([offServer!, onServer!]);

    // With persistSessions: false, nothing is persisted.
    await collectStream(adapter1.stream({
      provider: offServer!.providerId,
      model: "mock-pro",
      sessionId: "s-off",
      messages: [{ role: "user", content: "turn 1 off" }],
    }));
    expect(store1.size()).toBe(0);
    expect(existsSync(sessionStorePath)).toBe(false);

    // With persistSessions: true, session is saved with 0o600 permissions.
    await collectStream(adapter1.stream({
      provider: onServer!.providerId,
      model: "mock-pro",
      sessionId: "s-on",
      messages: [{ role: "user", content: "turn 1 on" }],
    }));
    expect(store1.size()).toBe(1);
    expect(existsSync(sessionStorePath)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(sessionStorePath).mode & 0o777).toBe(0o600);
    }

    // Simulate DSH restart: dispose adapter1 / pool1 / bridge1 completely.
    await adapter1.dispose();
    await pool1.dispose();
    await bridge1.stop();

    // Second adapter lifecycle loads persisted session store and resumes via session/resume.
    const bridge2 = new PerSessionMcpBridge();
    await bridge2.start();
    const pool2 = new AcpProcessPool();
    const store2 = new AcpSessionStore({ filePath: sessionStorePath });
    const adapter2 = new GenericAcpLlmAdapter({
      pool: pool2,
      bridge: bridge2,
      catalog: new AcpCatalogService({ cacheFilePath: catalogPath }),
      sessionStore: store2,
      defaultCwd: dir,
    });
    disposables.push(async () => {
      await adapter2.dispose();
      await pool2.dispose();
      await bridge2.stop();
    });
    adapter2.setServers([onServer!]);

    const resumedChunks = await collectStream(adapter2.stream({
      provider: onServer!.providerId,
      model: "mock-pro",
      sessionId: "s-on",
      messages: [
        { role: "user", content: "turn 1 on" },
        { role: "assistant", content: "reply 1" },
        { role: "user", content: "turn 2 delta" },
      ],
    }));
    const resumedReply = extractText(resumedChunks);
    expect(resumedReply).toContain("resumed=resume:");
    expect(resumedReply).toContain("turn 2 delta");
    // Delta prompt should NOT replay turn 1 on.
    expect(resumedReply).not.toContain("turn 1 on");

    // If DSH compacts, adapter clears persisted entry and starts fresh.
    const compactedChunks = await collectStream(adapter2.stream({
      provider: onServer!.providerId,
      model: "mock-pro",
      sessionId: "s-on",
      messages: [
        { role: "user", content: "Summary checkpoint", source: { kind: "compact-checkpoint" } },
        { role: "user", content: "after compact" },
      ],
    }));
    const compactedReply = extractText(compactedChunks);
    expect(compactedReply).not.toContain("resumed=");
    expect(compactedReply).toContain("after compact");
  });
});
