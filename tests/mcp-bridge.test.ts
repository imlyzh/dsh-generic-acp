import { spawn } from "node:child_process";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  MCP_BRIDGE_TOKEN_ENV,
  MCP_BRIDGE_URL_ENV,
  MCP_PROTOCOL_VERSION,
  PerSessionMcpBridge,
  type ParkedToolCall,
} from "../src/bridge/mcp-server.js";
import { parseBridgeCliArgs, runStdioToHttpBridge } from "../src/bridge/mcp-bridge-cli.js";
import type { ToolSchema } from "../src/dsh-contracts.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_BIN_PATH = path.resolve(__dirname, "../bin/mcp-bridge.mjs");

const SAMPLE_TOOLS_V1: ToolSchema[] = [
  {
    name: "read_file",
    description: "Read a UTF-8 text file",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
      },
      required: ["path"],
    },
  },
];

const SAMPLE_TOOLS_V2: ToolSchema[] = [
  ...SAMPLE_TOOLS_V1,
  {
    name: "write_file",
    description: "Write UTF-8 content to disk",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
  },
];

function parseSsePayloads(body: string): unknown[] {
  const events: unknown[] = [];
  let dataLines: string[] = [];
  const flush = () => {
    if (dataLines.length === 0) return;
    const raw = dataLines.join("\n").trim();
    dataLines = [];
    if (raw) events.push(JSON.parse(raw));
  };
  for (const line of body.split(/\r\n|\n/)) {
    if (line === "") {
      flush();
    } else if (line.startsWith("data:")) {
      const v = line.slice("data:".length);
      dataLines.push(v.startsWith(" ") ? v.slice(1) : v);
    }
  }
  flush();
  return events;
}

async function postJsonRpc(
  url: string,
  token: string,
  payload: Record<string, unknown>,
  accept = "application/json, text/event-stream",
): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: accept,
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });
}

describe("PerSessionMcpBridge & stdio-to-HTTP bridge", () => {
  const activeBridges: PerSessionMcpBridge[] = [];

  afterEach(async () => {
    while (activeBridges.length > 0) {
      const bridge = activeBridges.pop();
      if (bridge) {
        await bridge.stop();
      }
    }
  });

  async function startBridge(): Promise<PerSessionMcpBridge> {
    const bridge = new PerSessionMcpBridge();
    activeBridges.push(bridge);
    await bridge.start();
    return bridge;
  }

  it("isolates multiple owners and enforces Bearer auth, 404, 405, and 413 limits", async () => {
    const bridge = await startBridge();
    expect(bridge.listening).toBe(true);
    expect(typeof bridge.port).toBe("number");

    const ownerA = bridge.createOwner({ serverName: "dsh-a", tools: SAMPLE_TOOLS_V1 });
    const ownerB = bridge.createOwner({ serverName: "dsh-b", tools: SAMPLE_TOOLS_V2 });

    expect(ownerA.ownerId).not.toBe(ownerB.ownerId);
    expect(ownerA.token).toMatch(/^[0-9a-f]{64}$/);
    expect(ownerB.token).toMatch(/^[0-9a-f]{64}$/);
    expect(ownerA.token).not.toBe(ownerB.token);
    expect(ownerA.url).toBe(`http://127.0.0.1:${bridge.port}/mcp/${ownerA.ownerId}`);

    // Cross-owner token rejected with 401
    const crossAuth = await postJsonRpc(ownerA.url, ownerB.token, { jsonrpc: "2.0", id: 1, method: "ping" });
    expect(crossAuth.status).toBe(401);

    // Wrong-length token rejected with 401 (safe timingSafeEqual)
    const shortToken = await postJsonRpc(ownerA.url, "short", { jsonrpc: "2.0", id: 1, method: "ping" });
    expect(shortToken.status).toBe(401);

    // Missing Authorization header rejected with 401
    const noAuth = await fetch(ownerA.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(noAuth.status).toBe(401);

    // Unknown owner returns 404
    const unknownOwner = await postJsonRpc(
      `http://127.0.0.1:${bridge.port}/mcp/nonexistent-owner`,
      ownerA.token,
      { jsonrpc: "2.0", id: 1, method: "ping" },
    );
    expect(unknownOwner.status).toBe(404);

    // GET /mcp/:ownerId returns 405
    const getResp = await fetch(ownerA.url, {
      method: "GET",
      headers: { Authorization: `Bearer ${ownerA.token}` },
    });
    expect(getResp.status).toBe(405);
    expect(getResp.headers.get("allow")).toBe("POST");

    // Independent tool lists per owner
    const listAResp = await postJsonRpc(ownerA.url, ownerA.token, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const listBResp = await postJsonRpc(ownerB.url, ownerB.token, { jsonrpc: "2.0", id: 3, method: "tools/list" });
    const listA = (await listAResp.json()) as { result: { tools: Array<{ name: string }> } };
    const listB = (await listBResp.json()) as { result: { tools: Array<{ name: string }> } };
    expect(listA.result.tools.map((t) => t.name)).toEqual(["read_file"]);
    expect(listB.result.tools.map((t) => t.name)).toEqual(["read_file", "write_file"]);

    // Payload > 4MB returns 413
    const oversizedBody = JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping", params: { pad: "x".repeat(4 * 1024 * 1024 + 64) } });
    const tooLargeResp = await fetch(ownerA.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ownerA.token}`,
      },
      body: oversizedBody,
    });
    expect(tooLargeResp.status).toBe(413);

    // Disposing ownerA isolates ownerB and returns 404 for ownerA
    ownerA.dispose();
    const afterDisposeA = await postJsonRpc(ownerA.url, ownerA.token, { jsonrpc: "2.0", id: 5, method: "ping" });
    expect(afterDisposeA.status).toBe(404);
    const stillAliveB = await postJsonRpc(ownerB.url, ownerB.token, { jsonrpc: "2.0", id: 6, method: "ping" });
    expect(stillAliveB.status).toBe(200);
  });

  it("handles initialize, ping, tools/list, updateTools signature detection, and SSE list_changed", async () => {
    const bridge = await startBridge();
    const owner = bridge.createOwner({ serverName: "dsh-tools-main", tools: SAMPLE_TOOLS_V1 });

    // initialize
    const initResp = await postJsonRpc(owner.url, owner.token, {
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: { protocolVersion: MCP_PROTOCOL_VERSION, clientInfo: { name: "test", version: "1.0.0" } },
    });
    expect(initResp.status).toBe(200);
    const initJson = (await initResp.json()) as {
      id: number;
      result: { protocolVersion: string; capabilities: { tools: { listChanged: boolean } }; serverInfo: { name: string } };
    };
    expect(initJson.id).toBe(0);
    expect(initJson.result.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
    expect(initJson.result.capabilities.tools.listChanged).toBe(true);
    expect(initJson.result.serverInfo.name).toBe("dsh-tools-main");

    // notifications/initialized -> 202 empty body
    const notifResp = await postJsonRpc(owner.url, owner.token, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(notifResp.status).toBe(202);
    expect(await notifResp.text()).toBe("");

    // Identical tools -> updateTools returns false
    expect(owner.updateTools([...SAMPLE_TOOLS_V1])).toBe(false);

    // Changed tools -> updateTools returns true
    expect(owner.updateTools(SAMPLE_TOOLS_V2)).toBe(true);
    // Repeating identical V2 -> returns false
    expect(owner.updateTools([...SAMPLE_TOOLS_V2])).toBe(false);

    // Auto-resolve parked calls
    owner.onToolCallParked((call) => {
      owner.resolveParkedCall(call.callId, { content: `ran:${call.name}` });
    });

    // If client does NOT accept text/event-stream, returns standard application/json
    const jsonOnlyResp = await postJsonRpc(
      owner.url,
      owner.token,
      { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "read_file", arguments: { path: "a.txt" } } },
      "application/json",
    );
    expect(jsonOnlyResp.status).toBe(200);
    expect(jsonOnlyResp.headers.get("content-type")).toContain("application/json");
    const jsonOnlyBody = (await jsonOnlyResp.json()) as { result: { content: Array<{ text: string }>; isError: boolean } };
    expect(jsonOnlyBody.result).toEqual({ content: [{ type: "text", text: "ran:read_file" }], isError: false });

    // Now with Accept: application/json, text/event-stream, listChangedPending emits SSE notification + result
    const sseResp = await postJsonRpc(
      owner.url,
      owner.token,
      { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "write_file", arguments: { path: "b.txt", content: "hi" } } },
      "application/json, text/event-stream",
    );
    expect(sseResp.status).toBe(200);
    expect(sseResp.headers.get("content-type")).toContain("text/event-stream");
    const sseEvents = parseSsePayloads(await sseResp.text());
    expect(sseEvents).toEqual([
      { jsonrpc: "2.0", method: "notifications/tools/list_changed" },
      {
        jsonrpc: "2.0",
        id: 11,
        result: {
          content: [{ type: "text", text: "ran:write_file" }],
          isError: false,
        },
      },
    ]);

    // Next tools/call after listChangedPending was consumed returns standard application/json
    const afterConsumed = await postJsonRpc(
      owner.url,
      owner.token,
      { jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "read_file", arguments: { path: "c.txt" } } },
      "application/json, text/event-stream",
    );
    expect(afterConsumed.headers.get("content-type")).toContain("application/json");
  });

  it("parks tools/call until resolved, propagates isError, and cleanly rejects via rejectAllParked", async () => {
    const bridge = await startBridge();
    const owner = bridge.createOwner({ tools: SAMPLE_TOOLS_V1 });

    const parkedEvents: ParkedToolCall[] = [];
    let notifyParked!: (call: ParkedToolCall) => void;
    const nextParked = () =>
      new Promise<ParkedToolCall>((resolve) => {
        notifyParked = resolve;
      });

    const unsubscribe = owner.onToolCallParked((call) => {
      parkedEvents.push(call);
      notifyParked?.(call);
    });

    // 1. Park and resolve normally
    const firstWait = nextParked();
    const firstFetch = postJsonRpc(owner.url, owner.token, {
      jsonrpc: "2.0",
      id: "call-1",
      method: "tools/call",
      params: { name: "read_file", arguments: { path: "README.md" } },
    });

    const firstCall = await firstWait;
    expect(firstCall.name).toBe("read_file");
    expect(firstCall.argumentsObj).toEqual({ path: "README.md" });
    expect(JSON.parse(firstCall.rawArguments)).toEqual({ path: "README.md" });
    expect(owner.getParkedCalls()).toHaveLength(1);
    expect(owner.getParkedCalls()[0]?.callId).toBe(firstCall.callId);

    expect(owner.resolveParkedCall(firstCall.callId, { content: "hello world" })).toBe(true);
    // Double resolve returns false
    expect(owner.resolveParkedCall(firstCall.callId, { content: "duplicate" })).toBe(false);
    expect(owner.getParkedCalls()).toHaveLength(0);

    const firstJson = (await (await firstFetch).json()) as {
      id: string;
      result: { content: Array<{ type: string; text: string }>; isError: boolean };
    };
    expect(firstJson.id).toBe("call-1");
    expect(firstJson.result).toEqual({
      content: [{ type: "text", text: "hello world" }],
      isError: false,
    });

    // 2. Park and resolve with isError: true
    const secondWait = nextParked();
    const secondFetch = postJsonRpc(owner.url, owner.token, {
      jsonrpc: "2.0",
      id: "call-2",
      method: "tools/call",
      params: { name: "read_file", arguments: { path: "missing.md" } },
    });
    const secondCall = await secondWait;
    owner.resolveParkedCall(secondCall.callId, { content: "ENOENT", isError: true });
    const secondJson = (await (await secondFetch).json()) as {
      result: { content: Array<{ type: string; text: string }>; isError: boolean };
    };
    expect(secondJson.result).toEqual({
      content: [{ type: "text", text: "ENOENT" }],
      isError: true,
    });

    // 3. Park and reject via rejectAllParked
    const thirdWait = nextParked();
    const thirdFetch = postJsonRpc(owner.url, owner.token, {
      jsonrpc: "2.0",
      id: "call-3",
      method: "tools/call",
      params: { name: "read_file", arguments: { path: "slow.md" } },
    });
    await thirdWait;
    expect(owner.getParkedCalls()).toHaveLength(1);
    owner.rejectAllParked(new Error("Host cancelled turn"));
    expect(owner.getParkedCalls()).toHaveLength(0);

    const thirdJson = (await (await thirdFetch).json()) as {
      id: string;
      error: { code: number; message: string };
    };
    expect(thirdJson.id).toBe("call-3");
    expect(thirdJson.error.code).toBe(-32000);
    expect(thirdJson.error.message).toBe("Host cancelled turn");

    unsubscribe();
    expect(parkedEvents).toHaveLength(3);
  });

  it("builds safe specs without leaking secrets into stdio mcpServers config", async () => {
    const bridge = await startBridge();
    const owner = bridge.createOwner({ serverName: "dsh-safe", tools: SAMPLE_TOOLS_V1 });

    const stdioSpec = owner.buildStdioBridgeSpec(BRIDGE_BIN_PATH);
    expect(stdioSpec).toEqual({
      type: "stdio",
      name: "dsh-safe",
      command: process.execPath,
      args: [BRIDGE_BIN_PATH],
      env: [],
    });
    const serializedStdio = JSON.stringify(stdioSpec);
    expect(serializedStdio).not.toContain(owner.token);
    expect(serializedStdio).not.toContain(owner.url);

    const customEnvSpec = owner.buildStdioBridgeSpec(BRIDGE_BIN_PATH, {
      urlEnv: "CUSTOM_MCP_URL",
      tokenEnv: "CUSTOM_MCP_TOKEN",
    });
    expect(customEnvSpec.args).toEqual([
      BRIDGE_BIN_PATH,
      "--url-env",
      "CUSTOM_MCP_URL",
      "--token-env",
      "CUSTOM_MCP_TOKEN",
    ]);
    expect(customEnvSpec.env).toEqual([]);
    expect(JSON.stringify(customEnvSpec)).not.toContain(owner.token);

    const envVars = owner.buildEnvSecretVars();
    expect(envVars).toEqual({
      [MCP_BRIDGE_URL_ENV]: owner.url,
      [MCP_BRIDGE_TOKEN_ENV]: owner.token,
    });

    const httpSpec = owner.buildHttpSpec();
    expect(httpSpec).toEqual({
      type: "http",
      name: "dsh-safe",
      url: owner.url,
      headers: [{ name: "Authorization", value: `Bearer ${owner.token}` }],
    });

    // CLI arg parser forbids plaintext --token / --url flags
    expect(() => parseBridgeCliArgs(["--token", "secret"])).toThrow(/forbidden/i);
    expect(() => parseBridgeCliArgs(["--url=http://127.0.0.1"])).toThrow(/forbidden/i);
    expect(parseBridgeCliArgs(["--url-env", "A_URL", "--token-env=A_TOK"])).toEqual({
      urlEnv: "A_URL",
      tokenEnv: "A_TOK",
    });
  });

  it("bridges stdio streams in-process via runStdioToHttpBridge including SSE and upstream errors", async () => {
    const bridge = await startBridge();
    const owner = bridge.createOwner({ serverName: "dsh-inproc", tools: SAMPLE_TOOLS_V1 });

    owner.onToolCallParked((call) => {
      owner.resolveParkedCall(call.callId, { content: `inproc:${call.name}:${String(call.argumentsObj.path)}` });
    });

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();

    const outLines: string[] = [];
    let outBuf = "";
    stdout.on("data", (chunk: Buffer) => {
      outBuf += chunk.toString("utf8");
      const parts = outBuf.split("\n");
      outBuf = parts.pop() ?? "";
      for (const p of parts) {
        if (p.length > 0) outLines.push(p);
      }
    });

    const bridgeTask = runStdioToHttpBridge({
      argv: ["--url-env", "TEST_BRIDGE_URL", "--token-env", "TEST_BRIDGE_TOKEN"],
      env: {
        TEST_BRIDGE_URL: owner.url,
        TEST_BRIDGE_TOKEN: owner.token,
      },
      stdin,
      stdout,
      stderr,
    });

    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    owner.updateTools(SAMPLE_TOOLS_V2);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "read_file", arguments: { path: "中文.txt" } } })}\n`);
    stdin.end();

    await bridgeTask;

    const parsed = outLines.map((line) => JSON.parse(line) as Record<string, unknown>);
    // 1 initialize response + 1 list_changed notification + 1 tools/call response (NO line for 202 initialized!)
    expect(parsed).toHaveLength(3);
    const initMsg = parsed.find((m) => m.id === 1) as { result: { protocolVersion: string } };
    expect(initMsg.result.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
    const listChangedMsg = parsed.find((m) => m.method === "notifications/tools/list_changed");
    expect(listChangedMsg).toBeDefined();
    const callMsg = parsed.find((m) => m.id === 2) as { result: { content: Array<{ text: string }>; isError: boolean } };
    expect(callMsg.result.content[0]?.text).toBe("inproc:read_file:中文.txt");
    expect(callMsg.result.isError).toBe(false);

    // Verify upstream HTTP 401 is converted to standard JSON-RPC error frame
    const errIn = new PassThrough();
    const errOut = new PassThrough();
    const errErr = new PassThrough();
    const errChunks: string[] = [];
    errOut.on("data", (c: Buffer) => errChunks.push(c.toString("utf8")));

    const errTask = runStdioToHttpBridge({
      url: owner.url,
      token: "wrong-token",
      stdin: errIn,
      stdout: errOut,
      stderr: errErr,
    });
    errIn.write(`${JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping" })}\n`);
    errIn.end();
    await errTask;

    const errJson = JSON.parse(errChunks.join("").trim()) as { id: number; error: { code: number; message: string } };
    expect(errJson.id).toBe(99);
    expect(errJson.error.code).toBe(-32000);
    expect(errJson.error.message).toContain("HTTP 401");
  });

  it("spawns real node bin/mcp-bridge.mjs subprocess end-to-end with parked tools/call", async () => {
    const bridge = await startBridge();
    const owner = bridge.createOwner({ serverName: "dsh-e2e", tools: SAMPLE_TOOLS_V1 });

    const spec = owner.buildStdioBridgeSpec(BRIDGE_BIN_PATH);
    // Confirm spec never leaks token or URL
    expect(spec.env).toEqual([]);
    expect(JSON.stringify(spec)).not.toContain(owner.token);
    expect(JSON.stringify(spec)).not.toContain(owner.url);

    const child = spawn(spec.command, spec.args, {
      env: {
        ...process.env,
        ...owner.buildEnvSecretVars(),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const lineQueue: Record<string, unknown>[] = [];
    const lineWaiters: Array<(msg: Record<string, unknown>) => void> = [];
    let stdoutBuf = "";
    let stderrText = "";

    child.stderr.on("data", (chunk: Buffer) => {
      stderrText += chunk.toString("utf8");
    });

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split("\n");
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        const waiter = lineWaiters.shift();
        if (waiter) {
          waiter(msg);
        } else {
          lineQueue.push(msg);
        }
      }
    });

    const nextLine = (): Promise<Record<string, unknown>> => {
      const queued = lineQueue.shift();
      if (queued) return Promise.resolve(queued);
      return new Promise((resolve) => {
        lineWaiters.push(resolve);
      });
    };

    const send = (msg: Record<string, unknown>): void => {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    };

    try {
      // 1. initialize
      send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: MCP_PROTOCOL_VERSION } });
      const initMsg = (await nextLine()) as { id: number; result: { protocolVersion: string; serverInfo: { name: string } } };
      expect(initMsg.id).toBe(1);
      expect(initMsg.result.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
      expect(initMsg.result.serverInfo.name).toBe("dsh-e2e");

      // 2. notifications/initialized (must not emit any stdout line)
      send({ jsonrpc: "2.0", method: "notifications/initialized" });

      // 3. tools/list
      send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      const listMsg = (await nextLine()) as { id: number; result: { tools: Array<{ name: string }> } };
      expect(listMsg.id).toBe(2);
      expect(listMsg.result.tools.map((t) => t.name)).toEqual(["read_file"]);

      // 4. Update tools then invoke tools/call -> parked -> resolveParkedCall -> receive SSE list_changed + result
      expect(owner.updateTools(SAMPLE_TOOLS_V2)).toBe(true);

      const parkedPromise = new Promise<ParkedToolCall>((resolve) => {
        const unsub = owner.onToolCallParked((call) => {
          unsub();
          resolve(call);
        });
      });

      send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "write_file", arguments: { path: "out.txt", content: "hello e2e" } },
      });

      const parked = await parkedPromise;
      expect(parked.name).toBe("write_file");
      expect(parked.argumentsObj).toEqual({ path: "out.txt", content: "hello e2e" });
      expect(owner.getParkedCalls()).toHaveLength(1);

      // Resume parked call from host
      expect(owner.resolveParkedCall(parked.callId, { content: "wrote 9 bytes" })).toBe(true);

      const msgA = await nextLine();
      const msgB = await nextLine();
      expect(msgA).toEqual({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
      expect(msgB).toEqual({
        jsonrpc: "2.0",
        id: 3,
        result: {
          content: [{ type: "text", text: "wrote 9 bytes" }],
          isError: false,
        },
      });

      // 5. Close stdin and expect clean exit 0
      child.stdin.end();
      const exitCode = await new Promise<number | null>((resolve) => {
        child.once("exit", (code) => resolve(code));
      });
      expect(exitCode).toBe(0);
      expect(stderrText).toBe("");
    } finally {
      if (child.exitCode === null) {
        child.kill();
      }
    }
  });
});
