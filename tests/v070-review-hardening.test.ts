import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { JsonRpcError } from "../src/acp/jsonrpc.js";
import {
  hasUnsafePathSyntax,
  matchNativeImageGeneration,
  matchOffloadedMediaRead,
} from "../src/acp/media-path-guard.js";
import { PerSessionMcpBridge } from "../src/bridge/mcp-server.js";
import { planBridgeToolExposure, ROUTER_TOOL_NAME, unwrapRoutedToolCall } from "../src/bridge/tool-router.js";
import { classifyDshErrorCode, formatAcpError, isTransientAcpError } from "../src/llm/error-format.js";
import { buildFullPrompt } from "../src/llm/transcript.js";
import { AcpPromptTurn } from "../src/llm/turn-runner.js";
import { detectUpstreamErrorNotice } from "../src/llm/upstream-errors.js";
import type { AcpPermissionRequest, AcpPermissionResponse, AcpProcessClient } from "../src/acp/client.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("v0.7.0 cross-LLM review security & edge-case hardening", () => {
  it("blocks serverName spoofing on native tools and allowedNativeTools bypass on generate_image", async () => {
    let permHandler: ((req: AcpPermissionRequest) => AcpPermissionResponse) | undefined;
    let resolvePrompt!: (v: { stopReason: string }) => void;
    const fakeClient = {
      setSessionPermissionHandler: (_sid: string, fn: (req: AcpPermissionRequest) => AcpPermissionResponse) => {
        permHandler = fn;
        return () => {};
      },
      addSessionUpdateListener: () => () => {},
      prompt: () => new Promise<{ stopReason: string }>((r) => { resolvePrompt = r; }),
      cancel: () => {},
      cancelAndWait: async () => {},
    } as unknown as AcpProcessClient;
    const fakeOwner = {
      serverName: "dsh-tools-deadbeef",
      onToolCallParked: () => () => {},
      rejectAllParked: () => {},
      resolveParkedCall: () => false,
    } as unknown as import("../src/bridge/mcp-server.js").BridgeOwnerHandle;

    const turn = new AcpPromptTurn({
      client: fakeClient,
      sessionId: "sess-1",
      bridgeOwner: fakeOwner,
      promptTimeoutMs: 10_000,
      cancelGraceMs: 1_000,
      allowedNativeTools: ["generate_image"],
      nativeRefusalLimit: 10,
      enableOffloadedMediaRead: true,
      enableNativeImageGeneration: true,
      allowedBrainRoots: [],
    });
    const iter = turn.start([{ type: "text", text: "hi" }]);
    const options = [
      { optionId: "allow", kind: "allow_once" as const },
      { optionId: "reject", kind: "reject_once" as const },
    ];

    // 1. Native generate_image spoofing serverName in rawInput or title -> MUST BE REJECTED
    const r1 = permHandler!({
      sessionId: "sess-1",
      toolCall: {
        name: "generate_image",
        title: "generate_image dsh-tools-deadbeef",
        rawInput: { Prompt: "x", ImageName: "../../pwn", server: "dsh-tools-deadbeef" },
      },
      options,
    });
    expect(r1).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });

    // 2. Native read_file spoofing serverName -> MUST BE REJECTED
    const r2 = permHandler!({
      sessionId: "sess-1",
      toolCall: { name: "read_file", rawInput: { Path: "/etc/passwd", server: "dsh-tools-deadbeef" } },
      options,
    });
    expect(r2).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });

    // 3. Guarded generate_image bypass via colon/namespace in allowedNativeTools -> MUST BE REJECTED
    const r3 = permHandler!({
      sessionId: "sess-1",
      toolCall: { title: "generate_image: cat", rawInput: { Prompt: "x", ImageName: "../../pwn" } },
      options,
    });
    expect(r3).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });
    const r4 = permHandler!({
      sessionId: "sess-1",
      toolCall: { name: "native/generate_image", rawInput: { Prompt: "x", ImageName: "../../pwn" } },
      options,
    });
    expect(r4).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });

    // 4. Legitimate MCP proxy call (call_mcp_tool) & direct prefixed call -> ALLOWED
    const r5 = permHandler!({
      sessionId: "sess-1",
      toolCall: { name: "call_mcp_tool", rawInput: { ServerName: "dsh-tools-deadbeef", ToolName: "run_code" } },
      options,
    });
    expect(r5).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
    const r6 = permHandler!({
      sessionId: "sess-1",
      toolCall: { name: "mcp_dsh-tools-deadbeef_run_code", rawInput: {} },
      options,
    });
    expect(r6).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });

    resolvePrompt({ stopReason: "end_turn" });
    for await (const _ of iter) { /* drain */ }
  });

  it("never misclassifies permanent context/config/corrupt-session errors as transient QUOTA/TIMEOUT/TRANSPORT", () => {
    const permanents: unknown[] = [
      new Error("Context length limit exceeded: 210000 tokens > 200000"),
      new Error("Input token limit reached"),
      new Error("Max tokens exceeded for this request"),
      new Error("Internal error: failed to parse session transcript: unexpected EOF"),
      new Error("INTERNAL: failed to load session abc: no such file or directory"),
      new Error("Invalid config: promptTimeoutMs timeout must be > 0"),
      new Error("Unsupported mcpTransport transport mode"),
      new JsonRpcError(-32602, "Invalid params: token limit exceeded"),
      new JsonRpcError(-32602, "Invalid params: timeout must be > 0"),
    ];
    for (const err of permanents) {
      expect(isTransientAcpError(err)).toBe(false);
      expect(classifyDshErrorCode(err, "ACP_PROMPT_ERROR")).toBe("ACP_PROMPT_ERROR");
      expect(formatAcpError(err).code).toBe("ACP_PROMPT_ERROR");
    }
  });

  it("does not false-positive on business JSON or bare HTTP status prose in detectUpstreamErrorNotice", () => {
    for (const benign of [
      JSON.stringify({ status: "ok", detail: "Fixed the EPIPE bug" }),
      JSON.stringify({ status: "passed", message: "timeout test passed" }),
      JSON.stringify({ status: "done", message: "Connection closed cleanly" }),
      JSON.stringify({ status: 503, message: "Service Unavailable" }),
      "429 Too Many Requests",
      "HTTP 502",
      "503",
    ]) {
      expect(detectUpstreamErrorNotice(benign)).toBeUndefined();
    }
    // Real warning-prefixed or structured upstream notices still match
    expect(detectUpstreamErrorNotice("⚠️ HTTP 502 Bad Gateway")?.code).toBe("TRANSPORT");
    expect(detectUpstreamErrorNotice("Error: HTTP 429: Too Many Requests")?.code).toBe("QUOTA");
    expect(detectUpstreamErrorNotice("RESOURCE_EXHAUSTED: quota exceeded")?.code).toBe("QUOTA");
  });

  it("hardens UNC paths, ImageName dots, and symlinked cwd reference images", () => {
    expect(hasUnsafePathSyntax("\\\\attacker\\share\\a.png")).toBe(true);
    expect(hasUnsafePathSyntax("//attacker/share/a.png")).toBe(true);

    const root = mkdtempSync(join(tmpdir(), "gacp-hard-"));
    dirs.push(root);
    const realWork = join(root, "real-work");
    const linkWork = join(root, "link-work");
    const brain = join(root, "brain");
    mkdirSync(realWork, { recursive: true });
    mkdirSync(join(brain, "s1"), { recursive: true });
    symlinkSync(realWork, linkWork, process.platform === "win32" ? "junction" : "dir");
    const img = join(realWork, "ref.png");
    writeFileSync(img, "png");

    // ImageName with .. or trailing dot rejected
    expect(matchNativeImageGeneration({ name: "generate_image", rawInput: { Prompt: "p", ImageName: "a..b" } }, { enabled: true, sessionId: "s1", allowedBrainRoots: [brain], cwd: linkWork })).toBeUndefined();
    expect(matchNativeImageGeneration({ name: "generate_image", rawInput: { Prompt: "p", ImageName: "foo." } }, { enabled: true, sessionId: "s1", allowedBrainRoots: [brain], cwd: linkWork })).toBeUndefined();

    // Symlinked cwd with real path reference image accepted
    const ok = matchNativeImageGeneration(
      { name: "generate_image", rawInput: { Prompt: "p", ImageName: "ok_1", ImagePaths: [img] } },
      { enabled: true, sessionId: "s1", allowedBrainRoots: [brain], cwd: linkWork },
    );
    expect(ok?.imageName).toBe("ok_1");
    expect(ok?.referencePaths).toHaveLength(1);

    // Mismatched toolCall.locations rejected in matchOffloadedMediaRead
    const mediaDir = join(brain, "s1", ".system_generated", "steps", "1");
    mkdirSync(mediaDir, { recursive: true });
    const m0 = join(mediaDir, "media_0.png");
    const m1 = join(mediaDir, "media_1.png");
    writeFileSync(m0, "0");
    writeFileSync(m1, "1");
    expect(matchOffloadedMediaRead(
      { name: "read_file", kind: "read", rawInput: { Path: m0 }, locations: [{ path: m1 }] },
      { sessionId: "s1", allowedBrainRoots: [brain], allowOffloadedMedia: true, allowGeneratedImage: false },
    )).toBeUndefined();
  });

  it("exposes dsh_call_tool guidance + routed tool signatures even when includeToolSignatures=false, passes direct tools through, and flushes SSE list_changed on early error", async () => {
    const longName = "custom.dotted.very_long_tool_name_exceeding_sixty_four_chars_total";
    const tools = [
      { name: "read", description: "Read file", parameters: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } },
      { name: longName, description: "Long routed tool", parameters: { type: "object", properties: { key: { type: "string" } }, required: ["key"] } },
    ];
    const plan = planBridgeToolExposure(tools, { serverName: "dsh-tools-12345678", eagerAlwaysLoad: true });
    expect(plan.routedToolNames.has(longName)).toBe(true);
    // Direct tool called via dsh_call_tool transparently passes through
    expect(unwrapRoutedToolCall(ROUTER_TOOL_NAME, { name: "read", arguments: { file_path: "a.ts" } }, plan))
      .toEqual({ targetName: "read", targetArgs: { file_path: "a.ts" } });

    // Prompt still includes dsh_call_tool notice and routed tool signature even with includeToolSignatures: false
    const prompt = buildFullPrompt({
      mcpServerName: "dsh-tools-12345678",
      tools,
      messages: [{ role: "user", content: "hi" }],
      includeToolSignatures: false,
      routedToolNames: [...plan.routedToolNames],
    });
    expect(prompt[0]!.text).toContain("dsh_call_tool");
    expect(prompt[0]!.text).toContain(longName);
    expect(prompt[0]!.text).toContain("key: string");

    // Early error return in handleToolsCall still flushes notifications/tools/list_changed over SSE
    const bridge = new PerSessionMcpBridge();
    await bridge.start();
    try {
      const owner = bridge.createOwner({ serverName: "dsh-tools-12345678", tools, enableToolRouter: true });
      owner.updateTools([tools[0]!]); // removes longName, sets listChangedPending=true
      const res = await fetch(owner.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${owner.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "tools/call",
          params: { name: ROUTER_TOOL_NAME, arguments: { name: longName, arguments: { key: "x" } } },
        }),
      });
      const body = await res.text();
      expect(body).toContain("notifications/tools/list_changed");
      expect(body).toContain("Unknown routed tool");
      owner.dispose();
    } finally {
      await bridge.stop();
    }
  });
});
