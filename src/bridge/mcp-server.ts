import { randomBytes, timingSafeEqual } from "node:crypto";
import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { McpToolContentBlock, ToolSchema } from "../dsh-contracts.js";
import {
  ROUTER_TOOL_NAME, planBridgeToolExposure, toMcpInputSchema, unwrapRoutedToolCall,
  type BridgeToolExposurePlan,
} from "./tool-router.js";

export const MCP_BRIDGE_URL_ENV = "DSH_GENERIC_ACP_MCP_URL";
export const MCP_BRIDGE_TOKEN_ENV = "DSH_GENERIC_ACP_MCP_TOKEN";
export const MCP_PROTOCOL_VERSION = "2025-06-18";
export const MAX_MCP_REQUEST_BODY_BYTES = 4 * 1024 * 1024;

export interface ParkedToolCallResult {
  content: string | readonly McpToolContentBlock[];
  isError?: boolean;
}

export interface ParkedToolCall {
  readonly callId: string;
  readonly name: string;
  readonly rawArguments: string;
  readonly argumentsObj: Record<string, unknown>;
  resolve(result: ParkedToolCallResult): void;
  reject(err: Error): void;
}

export interface StdioBridgeSpec {
  type: "stdio";
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

export interface HttpBridgeSpec {
  type: "http";
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export interface BuildStdioBridgeSpecOptions {
  urlEnv?: string;
  tokenEnv?: string;
  includeEnv?: boolean;
  nodeExecutable?: string;
  isElectron?: boolean;
}

export interface BridgeOwnerHandle {
  readonly ownerId: string;
  readonly token: string;
  readonly url: string;
  readonly serverName: string;
  readonly httpRequestCount: () => number;
  readonly routedToolNames: () => readonly string[];
  updateTools(tools: readonly ToolSchema[]): boolean;
  getParkedCalls(): ParkedToolCall[];
  resolveParkedCall(callId: string, result: ParkedToolCallResult): boolean;
  rejectAllParked(reason: Error): void;
  onToolCallParked(listener: (call: ParkedToolCall) => void): () => void;
  buildStdioBridgeSpec(
    bridgeBinPath: string,
    options?: BuildStdioBridgeSpecOptions,
  ): {
    type: "stdio";
    name: string;
    command: string;
    args: string[];
    env: Array<{ name: string; value: string }>;
  };
  buildHttpSpec(): {
    type: "http";
    name: string;
    url: string;
    headers: Array<{ name: string; value: string }>;
  };
  buildEnvSecretVars(): Record<string, string>;
  dispose(): void;
}

export interface CreateBridgeOwnerOptions {
  serverName?: string;
  tools?: readonly ToolSchema[];
  sanitizeSchemas?: boolean;
  enableToolRouter?: boolean;
  maxToolsPayloadBytes?: number;
  eagerAlwaysLoad?: boolean;
}

type JsonRpcId = string | number | null;

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: unknown;
}

interface InternalParkedCall {
  readonly handle: ParkedToolCall;
  isSettled(): boolean;
}

interface InternalOwnerState {
  readonly ownerId: string;
  readonly token: string;
  readonly url: string;
  readonly serverName: string;
  readonly sanitizeSchemas: boolean;
  plan?: BridgeToolExposurePlan;
  httpRequestCount: number;
  tools: ToolSchema[];
  toolsSignature: string;
  listChangedPending: boolean;
  disposed: boolean;
  readonly parkedCalls: Map<string, InternalParkedCall>;
  readonly listeners: Set<(call: ParkedToolCall) => void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function computeToolsSignature(tools: readonly ToolSchema[]): string {
  return JSON.stringify(
    tools.map((tool) => [tool.name, tool.description, JSON.stringify(tool.parameters ?? {})]),
  );
}

function verifyBearerToken(authHeader: string | string[] | undefined, expectedToken: string): boolean {
  const raw = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (!raw) return false;
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  const providedStr = match?.[1];
  if (!providedStr) return false;

  const provided = Buffer.from(providedStr, "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (provided.length !== expected.length) {
    timingSafeEqual(expected, expected);
    return false;
  }
  return timingSafeEqual(provided, expected);
}

function acceptsEventStream(acceptHeader: string | string[] | undefined): boolean {
  const raw = Array.isArray(acceptHeader) ? acceptHeader.join(",") : (acceptHeader ?? "");
  return raw.toLowerCase().includes("text/event-stream");
}

class PayloadTooLargeError extends Error {
  constructor() {
    super("Request body exceeds maximum allowed size");
    this.name = "PayloadTooLargeError";
  }
}

async function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const contentLengthHeader = req.headers["content-length"];
  const contentLengthRaw = Array.isArray(contentLengthHeader) ? contentLengthHeader[0] : contentLengthHeader;
  if (contentLengthRaw !== undefined) {
    const declared = Number(contentLengthRaw);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      throw new PayloadTooLargeError();
    }
  }

  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let tooLarge = false;

    req.on("data", (chunk: Buffer | string) => {
      if (tooLarge) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        req.resume();
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (tooLarge) return;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });

    req.on("error", (err) => {
      if (tooLarge) return;
      reject(err);
    });
  });
}

function writeJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(body, "utf8")),
    ...extraHeaders,
  });
  res.end(body);
}

function writeSseMessages(
  res: ServerResponse,
  messages: readonly unknown[],
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded || res.destroyed) return;
  const chunks = messages.map((msg) => `event: message\ndata: ${JSON.stringify(msg)}\n\n`).join("");
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    "Content-Length": String(Buffer.byteLength(chunks, "utf8")),
    ...extraHeaders,
  });
  res.end(chunks);
}

function extractJsonRpcId(value: unknown): JsonRpcId | undefined {
  if (!isRecord(value) || !Object.prototype.hasOwnProperty.call(value, "id")) {
    return undefined;
  }
  const id = value.id;
  if (id === null || typeof id === "string" || typeof id === "number") {
    return id;
  }
  return undefined;
}

function parseJsonRpcRequest(rawBody: string): { ok: true; request: JsonRpcRequest } | { ok: false; status: number; error: { code: number; message: string }; id: JsonRpcId } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return {
      ok: false,
      status: 400,
      error: { code: -32700, message: "Parse error" },
      id: null,
    };
  }

  if (!isRecord(parsed) || parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string") {
    return {
      ok: false,
      status: 400,
      error: { code: -32600, message: "Invalid Request" },
      id: extractJsonRpcId(parsed) ?? null,
    };
  }

  const hasId = Object.prototype.hasOwnProperty.call(parsed, "id") && parsed.id !== undefined;
  if (hasId) {
    const id = parsed.id;
    if (id !== null && typeof id !== "string" && typeof id !== "number") {
      return {
        ok: false,
        status: 400,
        error: { code: -32600, message: "Invalid Request: id must be string, number, or null" },
        id: null,
      };
    }
  }

  const request: JsonRpcRequest = {
    jsonrpc: "2.0",
    method: parsed.method,
    ...(hasId ? { id: parsed.id as JsonRpcId } : {}),
    ...(Object.prototype.hasOwnProperty.call(parsed, "params") ? { params: parsed.params } : {}),
  };
  return { ok: true, request };
}

export class PerSessionMcpBridge {
  private server: Server | undefined;
  private startPromise: Promise<void> | undefined;
  private _port: number | undefined;
  private _listening = false;
  private readonly owners = new Map<string, InternalOwnerState>();

  get listening(): boolean {
    return this._listening;
  }

  get port(): number | undefined {
    return this._port;
  }

  async start(): Promise<void> {
    if (this._listening && this.server) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = new Promise<void>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleHttpRequest(req, res);
      });

      const onStartupError = (err: Error) => {
        this.server = undefined;
        this._listening = false;
        this._port = undefined;
        this.startPromise = undefined;
        reject(err);
      };

      server.once("error", onStartupError);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", onStartupError);
        const address = server.address() as AddressInfo | null;
        if (!address || typeof address === "string") {
          server.close();
          this.startPromise = undefined;
          reject(new Error("Failed to resolve bound loopback MCP bridge port"));
          return;
        }
        this.server = server;
        this._port = address.port;
        this._listening = true;
        this.startPromise = undefined;
        resolve();
      });
    });

    return this.startPromise;
  }

  createOwner(options?: CreateBridgeOwnerOptions): BridgeOwnerHandle {
    if (!this._listening || this._port === undefined) {
      throw new Error("PerSessionMcpBridge must be started before creating an owner");
    }

    const ownerId = randomBytes(12).toString("hex");
    const token = randomBytes(32).toString("hex");
    const url = `http://127.0.0.1:${this._port}/mcp/${ownerId}`;
    const serverName = options?.serverName?.trim() || `dsh-tools-${ownerId.slice(0, 8)}`;
    const initialTools = options?.tools ? options.tools.map((t) => ({ ...t })) : [];
    const routerOptions = options?.enableToolRouter ? {
      serverName,
      sanitizeSchemas: options.sanitizeSchemas,
      maxPayloadBytes: options.maxToolsPayloadBytes,
      eagerAlwaysLoad: options.eagerAlwaysLoad,
    } : undefined;

    const state: InternalOwnerState = {
      ownerId,
      token,
      url,
      serverName,
      sanitizeSchemas: options?.sanitizeSchemas === true,
      tools: initialTools,
      plan: routerOptions && planBridgeToolExposure(initialTools, routerOptions),
      httpRequestCount: 0,
      toolsSignature: computeToolsSignature(initialTools),
      listChangedPending: false,
      disposed: false,
      parkedCalls: new Map<string, InternalParkedCall>(),
      listeners: new Set<(call: ParkedToolCall) => void>(),
    };

    this.owners.set(ownerId, state);

    const rejectAllParked = (reason: Error): void => {
      const entries = [...state.parkedCalls.values()];
      for (const entry of entries) {
        entry.handle.reject(reason);
      }
    };

    const handle: BridgeOwnerHandle = {
      ownerId: state.ownerId,
      token: state.token,
      url: state.url,
      serverName: state.serverName,
      httpRequestCount: () => state.httpRequestCount,
      routedToolNames: () => (state.plan ? [...state.plan.routedToolNames] : []),

      updateTools(tools: readonly ToolSchema[]): boolean {
        if (state.disposed) return false;
        const nextSignature = computeToolsSignature(tools);
        if (nextSignature === state.toolsSignature) {
          return false;
        }
        if (routerOptions) state.plan = planBridgeToolExposure(tools, routerOptions);
        state.tools = tools.map((t) => ({ ...t }));
        state.toolsSignature = nextSignature;
        state.listChangedPending = true;
        return true;
      },

      getParkedCalls(): ParkedToolCall[] {
        return [...state.parkedCalls.values()].map((entry) => entry.handle);
      },

      resolveParkedCall(callId: string, result: ParkedToolCallResult): boolean {
        const entry = state.parkedCalls.get(callId);
        if (!entry || entry.isSettled()) {
          return false;
        }
        entry.handle.resolve(result);
        return true;
      },

      rejectAllParked,

      onToolCallParked(listener: (call: ParkedToolCall) => void): () => void {
        if (state.disposed) {
          return () => {};
        }
        state.listeners.add(listener);
        return () => {
          state.listeners.delete(listener);
        };
      },

      buildStdioBridgeSpec(
        bridgeBinPath: string,
        specOptions?: BuildStdioBridgeSpecOptions,
      ): StdioBridgeSpec {
        const urlEnv = specOptions?.urlEnv?.trim();
        const tokenEnv = specOptions?.tokenEnv?.trim();
        const command = specOptions?.nodeExecutable ?? process.execPath;
        const needsElectronRunAsNode =
          specOptions?.isElectron ?? Boolean((process.versions as Record<string, string | undefined>).electron);
        const args: string[] = [bridgeBinPath];
        if (urlEnv) {
          args.push("--url-env", urlEnv);
        }
        if (tokenEnv) {
          args.push("--token-env", tokenEnv);
        }
        const env: Array<{ name: string; value: string }> = [];
        if (needsElectronRunAsNode) {
          env.push({ name: "ELECTRON_RUN_AS_NODE", value: "1" });
        }
        if (specOptions?.includeEnv) {
          env.push(
            { name: urlEnv || MCP_BRIDGE_URL_ENV, value: state.url },
            { name: tokenEnv || MCP_BRIDGE_TOKEN_ENV, value: state.token },
          );
        }
        return {
          type: "stdio",
          name: state.serverName,
          command,
          args,
          env,
        };
      },

      buildHttpSpec(): HttpBridgeSpec {
        return {
          type: "http",
          name: state.serverName,
          url: state.url,
          headers: [{ name: "Authorization", value: `Bearer ${state.token}` }],
        };
      },

      buildEnvSecretVars(): Record<string, string> {
        return {
          [MCP_BRIDGE_URL_ENV]: state.url,
          [MCP_BRIDGE_TOKEN_ENV]: state.token,
        };
      },

      dispose: (): void => {
        if (state.disposed) return;
        state.disposed = true;
        this.owners.delete(state.ownerId);
        rejectAllParked(new Error("MCP bridge owner disposed"));
        state.listeners.clear();
      },
    };

    return handle;
  }

  async stop(): Promise<void> {
    const ownerStates = [...this.owners.values()];
    this.owners.clear();
    const stopError = new Error("PerSessionMcpBridge stopped");
    for (const state of ownerStates) {
      state.disposed = true;
      for (const entry of [...state.parkedCalls.values()]) {
        entry.handle.reject(stopError);
      }
      state.listeners.clear();
    }

    const server = this.server;
    this.server = undefined;
    this._listening = false;
    this._port = undefined;
    this.startPromise = undefined;

    if (!server) return;

    await new Promise<void>((resolve) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(forceTimer);
        resolve();
      };

      server.closeIdleConnections?.();
      server.close(() => done());

      const forceTimer = setTimeout(() => {
        server.closeAllConnections?.();
        done();
      }, 250);
      forceTimer.unref?.();
    });
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let pathname: string;
    try {
      pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      writeJson(res, 400, { error: "Invalid request URL" });
      return;
    }

    const match = /^\/mcp\/([^/]+)$/.exec(pathname);
    if (!match?.[1]) {
      writeJson(res, 404, { error: "Not found" });
      return;
    }

    let ownerId: string;
    try {
      ownerId = decodeURIComponent(match[1]);
    } catch {
      writeJson(res, 404, { error: "Unknown MCP bridge owner" });
      return;
    }

    const owner = this.owners.get(ownerId);
    if (!owner || owner.disposed) {
      writeJson(res, 404, { error: "Unknown MCP bridge owner" });
      return;
    }

    if (!verifyBearerToken(req.headers.authorization, owner.token)) {
      writeJson(res, 401, { error: "Unauthorized" }, { "WWW-Authenticate": "Bearer" });
      return;
    }

    owner.httpRequestCount++;
    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "POST") {
      writeJson(res, 405, { error: "Method Not Allowed" }, { Allow: "POST" });
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readRequestBody(req, MAX_MCP_REQUEST_BODY_BYTES);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        writeJson(res, 413, { error: "Request body exceeds 4MB limit" });
        return;
      }
      writeJson(res, 400, { error: "Failed to read request body" });
      return;
    }

    const parsed = parseJsonRpcRequest(rawBody);
    if (!parsed.ok) {
      writeJson(res, parsed.status, {
        jsonrpc: "2.0",
        id: parsed.id,
        error: parsed.error,
      });
      return;
    }

    await this.handleJsonRpc(owner, parsed.request, req, res);
  }

  private async handleJsonRpc(
    owner: InternalOwnerState,
    rpc: JsonRpcRequest,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const isNotification = rpc.id === undefined;
    const sessionHeaders = { "Mcp-Session-Id": owner.ownerId };

    if (rpc.method === "notifications/initialized") {
      res.writeHead(202, sessionHeaders);
      res.end();
      return;
    }

    if (isNotification && rpc.method.startsWith("notifications/")) {
      res.writeHead(202, sessionHeaders);
      res.end();
      return;
    }

    const responseId: JsonRpcId = rpc.id ?? null;

    if (rpc.method === "initialize") {
      writeJson(
        res,
        200,
        {
          jsonrpc: "2.0",
          id: responseId,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {
              tools: {
                listChanged: true,
              },
            },
            serverInfo: {
              name: owner.serverName,
              version: "0.1.0",
            },
          },
        },
        sessionHeaders,
      );
      return;
    }

    if (rpc.method === "ping") {
      writeJson(
        res,
        200,
        {
          jsonrpc: "2.0",
          id: responseId,
          result: {},
        },
        sessionHeaders,
      );
      return;
    }

    if (rpc.method === "tools/list") {
      writeJson(
        res,
        200,
        {
          jsonrpc: "2.0",
          id: responseId,
          result: {
            tools: owner.plan?.exposedTools ?? owner.tools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: toMcpInputSchema(tool.parameters, owner.sanitizeSchemas),
            })),
          },
        },
        sessionHeaders,
      );
      return;
    }

    if (rpc.method === "tools/call") {
      await this.handleToolsCall(owner, responseId, rpc.params, req, res, sessionHeaders);
      return;
    }

    writeJson(
      res,
      200,
      {
        jsonrpc: "2.0",
        id: responseId,
        error: {
          code: -32601,
          message: `Method not found: ${rpc.method}`,
        },
      },
      sessionHeaders,
    );
  }

  private async handleToolsCall(
    owner: InternalOwnerState,
    responseId: JsonRpcId,
    params: unknown,
    req: IncomingMessage,
    res: ServerResponse,
    sessionHeaders: Record<string, string>,
  ): Promise<void> {
    const clientAcceptsSse = acceptsEventStream(req.headers.accept);
    const sendRpcResponse = (rpcResponse: Record<string, unknown>, extraHeaders?: Record<string, string>) => {
      const headers = extraHeaders ? { ...sessionHeaders, ...extraHeaders } : sessionHeaders;
      if (clientAcceptsSse && owner.listChangedPending) {
        owner.listChangedPending = false;
        writeSseMessages(
          res,
          [
            { jsonrpc: "2.0", method: "notifications/tools/list_changed" },
            rpcResponse,
          ],
          headers,
        );
        return;
      }
      writeJson(res, 200, rpcResponse, headers);
    };

    if (!isRecord(params) || typeof params.name !== "string" || params.name.trim().length === 0) {
      sendRpcResponse({
        jsonrpc: "2.0",
        id: responseId,
        error: {
          code: -32602,
          message: "Invalid params: tools/call requires a non-empty string name",
        },
      });
      return;
    }

    let toolName = params.name;
    let argumentsObj: Record<string, unknown>;
    let rawArguments: string;
    if (owner.plan && toolName === ROUTER_TOOL_NAME) {
      const call = unwrapRoutedToolCall(toolName, params.arguments, owner.plan);
      if ("error" in call) {
        sendRpcResponse({
          jsonrpc: "2.0",
          id: responseId,
          result: { isError: true, content: [{ type: "text", text: call.error }] },
        });
        return;
      }
      toolName = call.targetName;
      argumentsObj = call.targetArgs;
      rawArguments = JSON.stringify(argumentsObj);
    } else if (params.arguments === undefined) {
      argumentsObj = {};
      rawArguments = "{}";
    } else if (isRecord(params.arguments)) {
      argumentsObj = params.arguments;
      rawArguments = JSON.stringify(params.arguments);
    } else if (typeof params.arguments === "string") {
      try {
        const parsedArgs: unknown = JSON.parse(params.arguments);
        if (!isRecord(parsedArgs)) {
          throw new Error("Tool arguments JSON must decode to an object");
        }
        argumentsObj = parsedArgs;
        rawArguments = params.arguments;
      } catch {
        sendRpcResponse({
          jsonrpc: "2.0",
          id: responseId,
          error: {
            code: -32602,
            message: "Invalid params: arguments must be an object or JSON object string",
          },
        });
        return;
      }
    } else {
      sendRpcResponse({
        jsonrpc: "2.0",
        id: responseId,
        error: {
          code: -32602,
          message: "Invalid params: arguments must be an object",
        },
      });
      return;
    }

    const callId = `call_${randomBytes(12).toString("hex")}`;

    let settled = false;
    let resolveDeferred!: (result: ParkedToolCallResult) => void;
    let rejectDeferred!: (err: Error) => void;

    const deferred = new Promise<ParkedToolCallResult>((resolve, reject) => {
      resolveDeferred = resolve;
      rejectDeferred = reject;
    });

    const cleanup = (): void => {
      owner.parkedCalls.delete(callId);
    };

    const parkedCall: ParkedToolCall = {
      callId,
      name: toolName,
      rawArguments,
      argumentsObj,
      resolve(result: ParkedToolCallResult): void {
        if (settled) return;
        settled = true;
        cleanup();
        resolveDeferred(result);
      },
      reject(err: Error): void {
        if (settled) return;
        settled = true;
        cleanup();
        rejectDeferred(err);
      },
    };

    owner.parkedCalls.set(callId, {
      handle: parkedCall,
      isSettled: () => settled,
    });

    const onResponseClose = (): void => {
      if (!res.writableEnded && !settled) {
        settled = true;
        cleanup();
        rejectDeferred(new Error("Client disconnected while tool call was parked"));
      }
    };
    res.once("close", onResponseClose);

    for (const listener of [...owner.listeners]) {
      try {
        listener(parkedCall);
      } catch {
        // Isolate listener failures so other listeners and parked call settlement remain intact.
      }
    }

    try {
      const result = await deferred;
      res.off("close", onResponseClose);
      if (res.writableEnded || res.destroyed) return;

      const mcpContent: McpToolContentBlock[] = Array.isArray(result.content)
        ? [...result.content]
        : [{ type: "text", text: result.content }];
      const rpcResponse = {
        jsonrpc: "2.0",
        id: responseId,
        result: {
          content: mcpContent.length > 0 ? mcpContent : [{ type: "text", text: "" }],
          isError: Boolean(result.isError),
        },
      };

      sendRpcResponse(rpcResponse);
    } catch (err) {
      res.off("close", onResponseClose);
      if (res.writableEnded || res.destroyed) return;
      const message = err instanceof Error ? err.message : String(err || "Tool call rejected");
      const responseHeaders: Record<string, string> = owner.disposed
        ? { ...sessionHeaders, Connection: "close" }
        : sessionHeaders;
      writeJson(
        res,
        200,
        {
          jsonrpc: "2.0",
          id: responseId,
          error: {
            code: -32000,
            message,
          },
        },
        responseHeaders,
      );
    }
  }
}
