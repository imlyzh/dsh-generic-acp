#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";

const CAP_HTTP = process.env.MOCK_ACP_CAP_HTTP !== "0";
const CAP_RESUME = process.env.MOCK_ACP_RESUME !== "0";
const CAP_LOAD =
  process.env.MOCK_ACP_LOAD !== undefined ? process.env.MOCK_ACP_LOAD !== "0" : CAP_RESUME;
const CAP_FORK = process.env.MOCK_ACP_FORK !== "0";
const CAP_PROMPT_IMAGE = process.env.MOCK_ACP_PROMPT_IMAGE !== "0";
const REJECT_RESUME = process.env.MOCK_ACP_REJECT_RESUME === "1";
const REJECT_FORK = process.env.MOCK_ACP_REJECT_FORK === "1";
const NEW_SESSION_RATE_LIMIT = process.env.MOCK_ACP_NEW_SESSION_RATE_LIMIT === "1";
const DEFAULT_DELAY_MS = Math.max(0, Number(process.env.MOCK_ACP_DELAY_MS ?? "0") || 0);
const INIT_DELAY_MS = Math.max(0, Number(process.env.MOCK_ACP_INIT_DELAY_MS ?? "0") || 0);
const PROBE_LOG_PATH = process.env.MOCK_ACP_PROBE_LOG;
const EXPOSE_MODE = process.env.MOCK_ACP_EXPOSE_MODE === "1";

const MODELS = [
  { modelId: "mock-pro", name: "Mock Pro", description: "Flagship mock ACP model" },
  { modelId: "mock-fast", name: "Mock Fast", description: "Fast mock ACP model" },
];

const THOUGHT_OPTIONS_BY_MODEL = {
  "mock-pro": [
    { value: "none", name: "None" },
    { value: "low", name: "Low" },
    { value: "medium", name: "Medium" },
    { value: "high", name: "High" },
    { value: "xhigh", name: "Extra High" },
  ],
  "mock-fast": [
    { value: "off", name: "Off" },
    { value: "low", name: "Low" },
    { value: "medium", name: "Medium" },
  ],
};

let nextSessionSeq = 0;
let nextOutgoingId = 0;
const sessions = new Map();
const activePrompts = new Map(); // sessionId -> { cancelled: boolean, wake: Set<() => void> }
const pendingOutgoing = new Map(); // id -> { resolve, reject }

function sendJson(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function sendResult(id, result) {
  sendJson({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  sendJson({ jsonrpc: "2.0", id, error });
}

function sendNotification(method, params) {
  sendJson({ jsonrpc: "2.0", method, params });
}

function sendRequestToClient(method, params) {
  const id = `srv-${++nextOutgoingId}`;
  return new Promise((resolve, reject) => {
    pendingOutgoing.set(id, { resolve, reject });
    sendJson({ jsonrpc: "2.0", id, method, params });
  });
}

function buildConfigOptions(session) {
  const thoughtOptions =
    THOUGHT_OPTIONS_BY_MODEL[session.model] ?? THOUGHT_OPTIONS_BY_MODEL["mock-pro"];
  const validThoughtValues = new Set(thoughtOptions.map((o) => o.value));
  const currentThought = validThoughtValues.has(session.thoughtLevel)
    ? session.thoughtLevel
    : "medium";
  session.thoughtLevel = currentThought;
  return [
    {
      id: "model",
      category: "model",
      name: "Model",
      currentValue: session.model,
      options: MODELS.map((m) => ({
        value: m.modelId,
        name: m.name,
        description: m.description,
      })),
    },
    {
      id: "thought_level",
      category: "thought_level",
      name: "Thought Level",
      currentValue: currentThought,
      options: thoughtOptions,
    },
    ...(EXPOSE_MODE
      ? [
          {
            id: "mode",
            category: "mode",
            name: "Mode",
            currentValue: session.mode ?? "auto",
            options: [
              { value: "read-only", name: "Read Only" },
              { value: "auto", name: "Auto" },
              { value: "full-access", name: "Full Access" },
            ],
          },
        ]
      : []),
  ];
}

function buildSessionPayload(session) {
  return {
    sessionId: session.sessionId,
    configOptions: buildConfigOptions(session),
    models: {
      availableModels: MODELS,
      currentModelId: session.model,
    },
  };
}

function sleepInterruptible(ms, promptState) {
  if (ms <= 0) return Promise.resolve();
  if (promptState?.cancelled) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      promptState?.wake.delete(done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    promptState?.wake.add(done);
  });
}

async function postHttpMcp(server, payload) {
  const headers = { "content-type": "application/json", accept: "application/json" };
  for (const h of server.headers ?? []) {
    if (h && typeof h.name === "string" && typeof h.value === "string") {
      headers[h.name] = h.value;
    }
  }
  const res = await fetch(server.url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP MCP status ${res.status}: ${text}`);
  }
  if (!text.trim()) return null;
  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    const dataLines = text
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .filter(Boolean);
    return dataLines.length > 0 ? JSON.parse(dataLines[dataLines.length - 1]) : null;
  }
  return JSON.parse(text);
}

async function callMcpOverHttp(server, requestedTool, requestedArgs) {
  try {
    await postHttpMcp(server, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "mock-acp-server", version: "1.0.0" },
      },
    });
  } catch {
    // Some lightweight HTTP MCP endpoints accept tools/list directly.
  }
  const listResp = await postHttpMcp(server, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
    params: {},
  });
  const tools = listResp?.result?.tools ?? [];
  const targetTool = requestedTool || tools[0]?.name;
  if (!targetTool) {
    return { tools: [], callResult: null };
  }
  const callResp = await postHttpMcp(server, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: targetTool, arguments: requestedArgs },
  });
  return { tools: tools.map((t) => t.name), targetTool, callResult: callResp?.result ?? callResp };
}

function callMcpOverStdio(server, requestedTool, requestedArgs) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    for (const pair of server.env ?? []) {
      if (pair && typeof pair.name === "string" && typeof pair.value === "string") {
        env[pair.name] = pair.value;
      }
    }
    const child = spawn(server.command, server.args ?? [], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buf = "";
    let settled = false;
    const pending = new Map();
    let seq = 0;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      try {
        child.stdin?.end();
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      if (err) reject(err);
      else resolve(value);
    };
    const rpc = (method, params) => {
      const id = ++seq;
      return new Promise((res, rej) => {
        pending.set(String(id), { res, rej });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    };
    child.on("error", (err) => finish(err));
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx = buf.indexOf("\n");
      while (idx !== -1) {
        const line = buf.slice(0, idx).replace(/\r$/, "").trim();
        buf = buf.slice(idx + 1);
        if (line) {
          try {
            const msg = JSON.parse(line);
            if (msg && msg.id !== undefined && pending.has(String(msg.id))) {
              const p = pending.get(String(msg.id));
              pending.delete(String(msg.id));
              if (msg.error) p.rej(new Error(msg.error.message || "Stdio MCP error"));
              else p.res(msg.result);
            }
          } catch {
            // ignore non-JSON lines
          }
        }
        idx = buf.indexOf("\n");
      }
    });
    (async () => {
      await rpc("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "mock-acp-server", version: "1.0.0" },
      });
      child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n",
      );
      const listRes = await rpc("tools/list", {});
      const tools = listRes?.tools ?? [];
      const targetTool = requestedTool || tools[0]?.name;
      if (!targetTool) {
        finish(null, { tools: [], callResult: null });
        return;
      }
      const callResult = await rpc("tools/call", {
        name: targetTool,
        arguments: requestedArgs,
      });
      finish(null, { tools: tools.map((t) => t.name), targetTool, callResult });
    })().catch((err) => finish(err));
  });
}

function parseMcpDirective(promptText) {
  const explicit = /(?:USE_MCP|CALL_TOOL):([a-zA-Z0-9._-]+)(?::(\{[^\n]*\}))?/.exec(promptText);
  if (explicit) {
    let args = {};
    if (explicit[2]) {
      try {
        args = JSON.parse(explicit[2]);
      } catch {
        args = {};
      }
    }
    return { toolName: explicit[1], args };
  }
  if (/\b(?:USE_MCP|CALL_TOOL)\b/.test(promptText)) {
    return { toolName: undefined, args: {} };
  }
  return null;
}

async function handlePrompt(id, params) {
  const sessionId = params?.sessionId;
  const session = sessions.get(sessionId);
  if (!session) {
    sendError(id, -32602, `Unknown sessionId: ${String(sessionId)}`);
    return;
  }

  const blocks = Array.isArray(params?.prompt) ? params.prompt : [];
  const promptText = blocks
    .filter((b) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
  const imageBlocks = blocks
    .filter((b) => b && typeof b === "object" && b.type === "image")
    .map((b) => ({ mimeType: b.mimeType, bytes: typeof b.data === "string" ? Buffer.from(b.data, "base64").length : 0 }));

  const promptState = { cancelled: false, wake: new Set() };
  activePrompts.set(sessionId, promptState);

  try {
    sendNotification("session/update", {
      sessionId,
      update: {
        sessionUpdate: "agent_thought_chunk",
        content: {
          type: "text",
          text: `Thinking with ${session.model} (${session.thoughtLevel})`,
        },
      },
    });

    const delayMatch = /\[DELAY:(\d+)\]/.exec(promptText);
    const explicitDelay = delayMatch ? Number(delayMatch[1]) : 0;
    const waitMs = /\b(?:CANCEL_ME|WAIT_CANCEL)\b/.test(promptText)
      ? Math.max(5_000, explicitDelay, DEFAULT_DELAY_MS)
      : Math.max(explicitDelay, DEFAULT_DELAY_MS);

    if (waitMs > 0) {
      await sleepInterruptible(waitMs, promptState);
    }

    if (promptState.cancelled) {
      sendResult(id, { stopReason: "cancelled" });
      return;
    }

    const parts = [];

    const envMatches = [...promptText.matchAll(/ECHO_ENV:([A-Za-z0-9_]+)/g)];
    for (const m of envMatches) {
      const key = m[1];
      const val = process.env[key];
      parts.push(`env:${key}=${val === undefined ? "UNSET" : val}`);
    }
    if (/\bECHO_MODE\b/.test(promptText)) {
      parts.push(`mode=${session.mode ?? "auto"}`);
    }
    const permN = /REQUEST_PERM_N:([a-zA-Z0-9._-]+):(\d+)/.exec(promptText);
    if (permN) {
      const toolName = permN[1];
      const count = Math.min(10, Math.max(1, Number(permN[2]) || 1));
      const decisions = [];
      for (let i = 0; i < count; i++) {
        if (promptState.cancelled) break;
        const decision = await sendRequestToClient("session/request_permission", {
          sessionId,
          toolCall: {
            toolCallId: `perm-${i + 1}`,
            title: toolName,
            name: toolName,
            kind: "execute",
          },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject-once", name: "Reject once", kind: "reject_once" },
          ],
        });
        const outcome = decision?.outcome;
        decisions.push(outcome?.outcome === "selected" ? outcome.optionId : "cancelled");
      }
      parts.push(`permN=${decisions.join(",")}`);
    }
    if (/\b(?:REQUEST_PERMISSION|USE_NATIVE_TOOL)\b/.test(promptText)) {
      const decision = await sendRequestToClient("session/request_permission", {
        sessionId,
        toolCall: {
          toolCallId: "native-call-1",
          title: "Execute native command",
          kind: "execute",
        },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject once", kind: "reject_once" },
        ],
      });
      const outcome = decision?.outcome;
      if (outcome?.outcome === "selected") {
        parts.push(`permission=selected:${outcome.optionId}`);
      } else {
        parts.push("permission=cancelled");
      }
    }

    if (promptState.cancelled) {
      sendResult(id, { stopReason: "cancelled" });
      return;
    }
    if (promptText.includes("TRIGGER_RATE_LIMIT_ISO")) {
      sendError(id, -32000, "HTTP 429 RESOURCE_EXHAUSTED: quota exceeded with Bearer secret_token_1234567890", {
        status: 429,
        resetsAt: "2026-12-26T18:30:00Z",
      });
      return;
    }
    if (promptText.includes("TRIGGER_RATE_LIMIT_RETRY_AFTER")) {
      sendError(id, 429, "Too many requests, try again in 2m", {
        retry_after: 120,
      });
      return;
    }
    if (promptText.includes("TRIGGER_RATE_LIMIT_NO_TIME")) {
      sendError(id, -32000, "Usage limit reached for current plan");
      return;
    }

    const mcpDirective = parseMcpDirective(promptText);
    if (mcpDirective && session.mcpServers.length > 0) {
      const server = session.mcpServers[0];
      // Simulate codex-acp two-step MCP permission flow: emit `tool_call` update with server/title,
      // then send a minimal `session/request_permission` stub containing ONLY toolCallId/kind/status.
      if (promptText.includes("MINIMAL_MCP_PERM")) {
        const tcId = `mcp-exec-${Date.now()}`;
        sendNotification("session/update", {
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: tcId,
            kind: "execute",
            title: `${server.name}: ${mcpDirective.toolName ?? "tool"}`,
            status: "in_progress",
            rawInput: { server: server.name, tool: mcpDirective.toolName ?? "tool", arguments: mcpDirective.args },
            _meta: { is_mcp_tool_call: true },
          },
        });
        const perm = await sendRequestToClient("session/request_permission", {
          sessionId,
          toolCall: { toolCallId: tcId, kind: "execute", status: "pending" },
          options: [
            { optionId: "allow_once", name: "Allow", kind: "allow_once" },
            { optionId: "cancel", name: "Cancel", kind: "reject_once" },
          ],
        });
        const outcome = perm?.outcome;
        if (outcome?.outcome !== "selected" || outcome.optionId !== "allow_once") {
          sendError(id, -32000, "Bridged MCP tool permission was unexpectedly rejected");
          return;
        }
      }
      // Simulate agy call_mcp_tool permission payload with PascalCase ServerName/ToolName.
      if (promptText.includes("AGY_MCP_PERM")) {
        const tcId = `agy-mcp-${Date.now()}`;
        const perm = await sendRequestToClient("session/request_permission", {
          sessionId,
          toolCall: {
            toolCallId: tcId,
            name: "call_mcp_tool",
            title: `MCP Tool ${mcpDirective.toolName ?? "tool"}`,
            kind: "execute",
            status: "pending",
            args: { ServerName: server.name, ToolName: mcpDirective.toolName ?? "tool", Arguments: mcpDirective.args },
            rawInput: { ServerName: server.name, ToolName: mcpDirective.toolName ?? "tool", Arguments: mcpDirective.args },
          },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        });
        const outcome = perm?.outcome;
        if (outcome?.outcome !== "selected" || outcome.optionId !== "allow") {
          sendError(id, -32000, "Agy bridged MCP tool permission was unexpectedly rejected");
          return;
        }
      }
      const mcpRes =
        server.type === "http"
          ? await callMcpOverHttp(server, mcpDirective.toolName, mcpDirective.args)
          : await callMcpOverStdio(server, mcpDirective.toolName, mcpDirective.args);
      parts.push(`mcp=${JSON.stringify(mcpRes)}`);
    }
    if (imageBlocks.length > 0) {
      parts.push(`images=${JSON.stringify(imageBlocks)}`);
    }
    if (session.resumedFrom) {
      parts.push(`resumed=${session.resumedFrom}`);
    }
    if (session.forkedFrom) {
      parts.push(`forked=${session.forkedFrom}`);
    }

    if (promptState.cancelled) {
      sendResult(id, { stopReason: "cancelled" });
      return;
    }

    parts.push(`reply[${session.model}/${session.thoughtLevel}]: ${promptText}`);
    const finalText = parts.join(" | ");

    const midpoint = Math.ceil(finalText.length / 2);
    const chunks = finalText.length > 1 ? [finalText.slice(0, midpoint), finalText.slice(midpoint)] : [finalText];
    for (const chunk of chunks) {
      sendNotification("session/update", {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: chunk },
        },
      });
    }

    sendResult(id, {
      stopReason: "end_turn",
      usage: {
        inputTokens: Math.max(1, promptText.length),
        outputTokens: Math.max(1, finalText.length),
        totalTokens: Math.max(2, promptText.length + finalText.length),
        thoughtTokens: 12,
      },
    });
  } catch (err) {
    sendError(id, -32603, err instanceof Error ? err.message : String(err));
  } finally {
    if (activePrompts.get(sessionId) === promptState) {
      activePrompts.delete(sessionId);
    }
  }
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  switch (method) {
    case "initialize": {
      if (PROBE_LOG_PATH) {
        try {
          appendFileSync(PROBE_LOG_PATH, `init:${process.pid}\n`, "utf8");
        } catch {
          // ignore
        }
      }
      if (INIT_DELAY_MS > 0) {
        await new Promise((r) => setTimeout(r, INIT_DELAY_MS));
      }
      sendResult(id, {
        protocolVersion: 1,
        agentInfo: { name: "mock-acp-server", version: "1.0.0" },
        agentCapabilities: {
          loadSession: CAP_LOAD,
          sessionCapabilities: {
            ...(CAP_RESUME ? { resume: {} } : {}),
            ...(CAP_FORK ? { fork: {} } : {}),
          },
          mcpCapabilities: { http: CAP_HTTP, sse: false },
          promptCapabilities: { image: CAP_PROMPT_IMAGE },
        },
      });
      return;
    }
    case "session/new": {
      if (NEW_SESSION_RATE_LIMIT) {
        sendError(id, 429, "Rate limit exceeded during session/new (api_key=sk-secret1234567890abcd)", {
          retryAfter: 90,
        });
        return;
      }
      const sessionId = `mock-sess-${++nextSessionSeq}`;
      const session = {
        sessionId,
        cwd: typeof params?.cwd === "string" ? params.cwd : process.cwd(),
        mcpServers: Array.isArray(params?.mcpServers) ? params.mcpServers : [],
        model: "mock-pro",
        thoughtLevel: "medium",
      };
      sessions.set(sessionId, session);
      sendResult(id, buildSessionPayload(session));
      return;
    }
    case "session/load": {
      if (!CAP_LOAD || REJECT_RESUME) {
        sendError(id, -32601, "session/load is not supported");
        return;
      }
      const sessionId = typeof params?.sessionId === "string" ? params.sessionId : "";
      if (!sessionId) {
        sendError(id, -32602, "sessionId is required");
        return;
      }
      let session = sessions.get(sessionId);
      if (!session) {
        session = {
          sessionId,
          cwd: typeof params?.cwd === "string" ? params.cwd : process.cwd(),
          mcpServers: Array.isArray(params?.mcpServers) ? params.mcpServers : [],
          model: "mock-pro",
          thoughtLevel: "medium",
          resumedFrom: `load:${sessionId}`,
        };
        sessions.set(sessionId, session);
      } else {
        if (typeof params?.cwd === "string") session.cwd = params.cwd;
        if (Array.isArray(params?.mcpServers)) session.mcpServers = params.mcpServers;
      }
      sendResult(id, buildSessionPayload(session));
      return;
    }
    case "session/resume": {
      if (!CAP_RESUME || REJECT_RESUME) {
        sendError(id, -32601, "session/resume is not supported");
        return;
      }
      const sessionId = typeof params?.sessionId === "string" ? params.sessionId : "";
      if (!sessionId) {
        sendError(id, -32602, "sessionId is required");
        return;
      }
      let session = sessions.get(sessionId);
      if (!session) {
        session = {
          sessionId,
          cwd: typeof params?.cwd === "string" ? params.cwd : process.cwd(),
          mcpServers: Array.isArray(params?.mcpServers) ? params.mcpServers : [],
          model: "mock-pro",
          thoughtLevel: "medium",
          resumedFrom: `resume:${sessionId}`,
        };
        sessions.set(sessionId, session);
      } else {
        if (typeof params?.cwd === "string") session.cwd = params.cwd;
        if (Array.isArray(params?.mcpServers)) session.mcpServers = params.mcpServers;
      }
      sendResult(id, buildSessionPayload(session));
      return;
    }
    case "session/fork": {
      if (!CAP_FORK || REJECT_FORK) {
        sendError(id, -32002, "session/fork rejected or parent session unavailable");
        return;
      }
      const parentId = typeof params?.sessionId === "string" ? params.sessionId : "";
      if (!parentId) {
        sendError(id, -32602, "sessionId is required for session/fork");
        return;
      }
      const parent = sessions.get(parentId);
      const childId = `mock-fork-${++nextSessionSeq}`;
      const childSession = {
        sessionId: childId,
        cwd: typeof params?.cwd === "string" ? params.cwd : parent?.cwd ?? process.cwd(),
        mcpServers: Array.isArray(params?.mcpServers) ? params.mcpServers : [],
        model: parent?.model ?? "mock-pro",
        thoughtLevel: parent?.thoughtLevel ?? "medium",
        forkedFrom: parentId,
      };
      sessions.set(childId, childSession);
      sendResult(id, buildSessionPayload(childSession));
      return;
    }
    case "session/set_config_option": {
      const session = sessions.get(params?.sessionId);
      if (!session) {
        sendError(id, -32602, `Unknown sessionId: ${String(params?.sessionId)}`);
        return;
      }
      if (params?.configId === "model" && typeof params?.value === "string") {
        session.model = params.value;
      } else if (params?.configId === "thought_level" && typeof params?.value === "string") {
        session.thoughtLevel = params.value;
      } else if (params?.configId === "mode" && typeof params?.value === "string") {
        session.mode = params.value;
      }
      sendResult(id, { configOptions: buildConfigOptions(session) });
      return;
    }
    case "session/set_model": {
      const session = sessions.get(params?.sessionId);
      if (!session) {
        sendError(id, -32602, `Unknown sessionId: ${String(params?.sessionId)}`);
        return;
      }
      if (typeof params?.modelId === "string") {
        session.model = params.modelId;
      }
      sendResult(id, {});
      return;
    }
    case "session/prompt": {
      void handlePrompt(id, params);
      return;
    }
    default: {
      sendError(id, -32601, `Method not found: ${method}`);
      return;
    }
  }
}

function handleNotification(msg) {
  if (msg.method === "session/cancel") {
    const sessionId = msg.params?.sessionId;
    const state = activePrompts.get(sessionId);
    if (state) {
      state.cancelled = true;
      for (const wake of [...state.wake]) wake();
    }
  }
}

if (process.env.MOCK_ACP_NOISE === "1") {
  process.stdout.write("[mock-acp-server] non-json boot banner\n");
}

let inputBuffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  inputBuffer += chunk;
  let nl = inputBuffer.indexOf("\n");
  while (nl !== -1) {
    const line = inputBuffer.slice(0, nl).replace(/\r$/, "").trim();
    inputBuffer = inputBuffer.slice(nl + 1);
    if (line) {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        msg = null;
      }
      if (msg && typeof msg === "object") {
        const hasMethod = typeof msg.method === "string";
        const hasId = msg.id !== undefined && msg.id !== null;
        if (!hasMethod && hasId && ("result" in msg || "error" in msg)) {
          const pending = pendingOutgoing.get(String(msg.id));
          if (pending) {
            pendingOutgoing.delete(String(msg.id));
            if (msg.error) pending.reject(new Error(msg.error.message || "Client error"));
            else pending.resolve(msg.result);
          }
        } else if (hasMethod && hasId) {
          void handleRequest(msg);
        } else if (hasMethod && !hasId) {
          handleNotification(msg);
        }
      }
    }
    nl = inputBuffer.indexOf("\n");
  }
});

process.stdin.on("end", () => {
  process.exit(0);
});
