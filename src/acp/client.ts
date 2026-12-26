import { spawn, type ChildProcess } from "node:child_process";
import {
  buildEnrichedPath,
  getPathEnvValue,
  resolveCommandForSpawn,
  setPathEnvValue,
} from "../config/discovery.js";
import { scrubHostEnvironment } from "./profiles.js";
import {
  JSONRPC_METHOD_NOT_FOUND,
  JsonRpcError,
  JsonRpcStdioPeer,
} from "./jsonrpc.js";

export interface AcpMcpServerHttp {
  type: "http";
  name: string;
  url: string;
  headers?: Array<{ name: string; value: string }>;
}

export interface AcpMcpServerStdio {
  type?: "stdio";
  name: string;
  command: string;
  args: string[];
  env?: Array<{ name: string; value: string }>;
}

export type AcpMcpServerSpec = AcpMcpServerHttp | AcpMcpServerStdio;

export interface AcpConfigOptionValue {
  value: string;
  name?: string;
  description?: string;
}

export interface AcpConfigOption {
  id: string;
  category?: string;
  name?: string;
  currentValue?: string;
  options?: AcpConfigOptionValue[];
}

export interface AcpCapabilities {
  loadSession: boolean;
  resumeSession: boolean;
  sessionFork: boolean;
  mcpHttp: boolean;
  promptImage: boolean;
  raw: Record<string, unknown>;
}

export interface AcpSessionUpdateEvent {
  sessionId: string;
  update: Record<string, unknown>;
}

export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

export interface AcpPermissionRequest {
  sessionId: string;
  toolCall?: Record<string, unknown>;
  options: AcpPermissionOption[];
}

export type AcpPermissionDecision =
  | { outcome: { outcome: "selected"; optionId: string } }
  | { outcome: { outcome: "cancelled" } };

export interface AcpPromptResult {
  stopReason?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    cachedReadTokens?: number;
    cachedWriteTokens?: number;
    thoughtTokens?: number;
  };
  raw: Record<string, unknown>;
}

export interface AcpSessionCreated {
  sessionId: string;
  configOptions: AcpConfigOption[];
  models?: {
    availableModels?: Array<{ modelId: string; name?: string; description?: string }>;
    currentModelId?: string;
  };
  raw: Record<string, unknown>;
}

export interface AcpClientHandlers {
  onSessionUpdate?: (event: AcpSessionUpdateEvent) => void;
  onPermissionRequest?: (
    req: AcpPermissionRequest,
  ) => Promise<AcpPermissionDecision> | AcpPermissionDecision;
  onElicitation?: (
    params: Record<string, unknown>,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  onExit?: (info: {
    code: number | null;
    signal: NodeJS.Signals | null;
    stderrTail: string;
  }) => void;
}

export interface AcpLaunchSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd: string;
  initTimeoutMs?: number;
  cancelGraceMs?: number;
  scrubHostSecrets?: boolean;
  handlers?: AcpClientHandlers;
}

export interface AcpRpcCallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

const DEFAULT_INIT_TIMEOUT_MS = 20_000;
const DEFAULT_CANCEL_GRACE_MS = 10_000;
const DISPOSE_SIGTERM_WAIT_MS = 1_500;
const DISPOSE_SIGKILL_WAIT_MS = 1_000;
const MAX_STDERR_TAIL_CHARS = 16_384;
export const ACP_CLIENT_NAME = "generic-acp";
export const ACP_CLIENT_VERSION = "0.3.0";

export interface ResolvedSpawnInvocation {
  readonly command: string;
  readonly args: string[];
  readonly windowsVerbatimArguments: boolean;
}

function quoteWinCmdArg(arg: string): string {
  if (arg.length === 0) return '""';
  const escaped = arg.replace(/(\\+)"/g, "$1$1\\\"").replace(/(?<!\\)"/g, "\\\"").replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

/**
 * Resolve how to spawn a command cross-platform.
 * On Windows (Node >= 20.12), `.cmd` and `.bat` shims cannot be spawned directly without `cmd.exe`,
 * so we wrap them cleanly via `%ComSpec% /d /s /c` with explicit quoting and `windowsVerbatimArguments`.
 */
export function resolveSpawnInvocation(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedSpawnInvocation {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(command.trim())) {
    const comspec = env.ComSpec || env.COMSPEC || "cmd.exe";
    const cmdLine = [quoteWinCmdArg(command), ...args.map(quoteWinCmdArg)].join(" ");
    return {
      command: comspec,
      args: ["/d", "/s", "/c", `"${cmdLine}"`],
      windowsVerbatimArguments: true,
    };
  }
  return {
    command,
    args: [...args],
    windowsVerbatimArguments: false,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asOptionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseConfigOptionValues(raw: unknown): AcpConfigOptionValue[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: AcpConfigOptionValue[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    if (typeof item.value === "string") {
      const entry: AcpConfigOptionValue = { value: item.value };
      const name = asOptionalString(item.name);
      const description = asOptionalString(item.description);
      if (name !== undefined) entry.name = name;
      if (description !== undefined) entry.description = description;
      out.push(entry);
      continue;
    }
    // Support ACP grouped option lists: { group, name, options: [...] }
    if (Array.isArray(item.options)) {
      const nested = parseConfigOptionValues(item.options);
      if (nested) out.push(...nested);
    }
  }
  return out;
}

function parseConfigOptions(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const result: AcpConfigOption[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.id !== "string" || !item.id) continue;
    const opt: AcpConfigOption = { id: item.id };
    const category = asOptionalString(item.category);
    const name = asOptionalString(item.name);
    const currentValue = asOptionalString(item.currentValue);
    const options = parseConfigOptionValues(item.options);
    if (category !== undefined) opt.category = category;
    if (name !== undefined) opt.name = name;
    if (currentValue !== undefined) opt.currentValue = currentValue;
    if (options !== undefined) opt.options = options;
    result.push(opt);
  }
  return result;
}

function parseModelsPayload(raw: unknown): AcpSessionCreated["models"] | undefined {
  if (!isRecord(raw)) return undefined;
  const currentModelId = asOptionalString(raw.currentModelId);
  let availableModels: Array<{ modelId: string; name?: string; description?: string }> | undefined;
  if (Array.isArray(raw.availableModels)) {
    availableModels = [];
    for (const item of raw.availableModels) {
      if (!isRecord(item)) continue;
      const modelId = asOptionalString(item.modelId) ?? asOptionalString(item.id);
      if (!modelId) continue;
      const entry: { modelId: string; name?: string; description?: string } = { modelId };
      const name = asOptionalString(item.name);
      const description = asOptionalString(item.description);
      if (name !== undefined) entry.name = name;
      if (description !== undefined) entry.description = description;
      availableModels.push(entry);
    }
  }
  if (currentModelId === undefined && availableModels === undefined) return undefined;
  return {
    ...(availableModels !== undefined ? { availableModels } : {}),
    ...(currentModelId !== undefined ? { currentModelId } : {}),
  };
}

function parseCapabilities(rawResult: unknown): AcpCapabilities {
  const raw = isRecord(rawResult) ? rawResult : {};
  const agentCaps = isRecord(raw.agentCapabilities)
    ? raw.agentCapabilities
    : isRecord(raw.capabilities)
      ? raw.capabilities
      : {};
  const sessionCaps = isRecord(agentCaps.sessionCapabilities)
    ? agentCaps.sessionCapabilities
    : isRecord(agentCaps.session)
      ? agentCaps.session
      : {};
  const mcpCaps = isRecord(agentCaps.mcpCapabilities)
    ? agentCaps.mcpCapabilities
    : isRecord(agentCaps.mcp)
      ? agentCaps.mcp
      : {};
  const promptCaps = isRecord(agentCaps.promptCapabilities)
    ? agentCaps.promptCapabilities
    : isRecord(agentCaps.prompt)
      ? agentCaps.prompt
      : {};

  const loadSession = Boolean(agentCaps.loadSession);
  const resumeSession = Boolean(
    agentCaps.resumeSession ||
      (sessionCaps.resume !== undefined && sessionCaps.resume !== false && sessionCaps.resume !== null),
  );
  const sessionFork = Boolean(
    agentCaps.forkSession ||
      (sessionCaps.fork !== undefined && sessionCaps.fork !== false && sessionCaps.fork !== null),
  );
  const mcpHttp = Boolean(mcpCaps.http);
  const promptImage = Boolean(promptCaps.image);

  return {
    loadSession,
    resumeSession,
    sessionFork,
    mcpHttp,
    promptImage,
    raw,
  };
}

function parseSessionCreated(rawResult: unknown, fallbackSessionId?: string): AcpSessionCreated {
  const raw = isRecord(rawResult) ? rawResult : {};
  const sessionId = asOptionalString(raw.sessionId) ?? fallbackSessionId ?? "";
  if (!sessionId) {
    throw new Error("ACP session response did not include a valid sessionId");
  }
  const configOptions = parseConfigOptions(raw.configOptions);
  const models = parseModelsPayload(raw.models);
  return {
    sessionId,
    configOptions,
    ...(models !== undefined ? { models } : {}),
    raw,
  };
}

function parsePromptUsage(raw: Record<string, unknown>): AcpPromptResult["usage"] | undefined {
  const candidate = isRecord(raw.usage)
    ? raw.usage
    : isRecord(raw._meta) && isRecord(raw._meta.usage)
      ? raw._meta.usage
      : isRecord(raw.meta) && isRecord(raw.meta.usage)
        ? raw.meta.usage
        : undefined;
  if (!candidate) return undefined;

  const inputTokens = asOptionalNumber(candidate.inputTokens) ?? asOptionalNumber(candidate.input_tokens);
  const outputTokens = asOptionalNumber(candidate.outputTokens) ?? asOptionalNumber(candidate.output_tokens);
  const totalTokens = asOptionalNumber(candidate.totalTokens) ?? asOptionalNumber(candidate.total_tokens);
  const cachedReadTokens =
    asOptionalNumber(candidate.cachedReadTokens) ??
    asOptionalNumber(candidate.cached_read_tokens) ??
    asOptionalNumber(candidate.cacheReadTokens);
  const cachedWriteTokens =
    asOptionalNumber(candidate.cachedWriteTokens) ??
    asOptionalNumber(candidate.cached_write_tokens) ??
    asOptionalNumber(candidate.cacheWriteTokens);
  const thoughtTokens =
    asOptionalNumber(candidate.thoughtTokens) ??
    asOptionalNumber(candidate.thought_tokens) ??
    asOptionalNumber(candidate.reasoningTokens);

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    totalTokens === undefined &&
    cachedReadTokens === undefined &&
    cachedWriteTokens === undefined &&
    thoughtTokens === undefined
  ) {
    return undefined;
  }

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
  };
}

function parsePermissionRequest(params: unknown): AcpPermissionRequest {
  const obj = isRecord(params) ? params : {};
  const sessionId = typeof obj.sessionId === "string" ? obj.sessionId : "";
  const toolCall = isRecord(obj.toolCall) ? obj.toolCall : undefined;
  const options: AcpPermissionOption[] = [];
  if (Array.isArray(obj.options)) {
    for (const item of obj.options) {
      if (!isRecord(item) || typeof item.optionId !== "string") continue;
      const opt: AcpPermissionOption = { optionId: item.optionId };
      const name = asOptionalString(item.name);
      const kind = asOptionalString(item.kind);
      if (name !== undefined) opt.name = name;
      if (kind !== undefined) opt.kind = kind;
      options.push(opt);
    }
  }
  return {
    sessionId,
    ...(toolCall !== undefined ? { toolCall } : {}),
    options,
  };
}

export class AcpProcessClient {
  readonly capabilities: AcpCapabilities;
  readonly #child: ChildProcess;
  readonly #peer: JsonRpcStdioPeer;
  readonly #cancelGraceMs: number;
  #handlers: AcpClientHandlers;
  readonly #sessionUpdateListeners = new Map<string, Set<(update: Record<string, unknown>) => void>>();
  readonly #sessionPermissionHandlers = new Map<
    string,
    (req: AcpPermissionRequest) => Promise<AcpPermissionDecision> | AcpPermissionDecision
  >();
  #elicitTail: Promise<void> = Promise.resolve();
  #stderrTail = "";
  #exited = false;
  #closed = false;
  #exitNotified = false;
  #disposePromise?: Promise<void>;

  private constructor(
    child: ChildProcess,
    peer: JsonRpcStdioPeer,
    capabilities: AcpCapabilities,
    cancelGraceMs: number,
    handlers: AcpClientHandlers,
    initialStderrTail: () => string,
    onAttach: (callbacks: {
      handleNotification: (method: string, params: unknown) => void;
      handleRequest: (method: string, params: unknown) => Promise<unknown>;
      handleExit: (code: number | null, signal: NodeJS.Signals | null) => void;
      appendStderr: (chunk: string) => void;
    }) => void,
  ) {
    this.#child = child;
    this.#peer = peer;
    this.capabilities = capabilities;
    this.#cancelGraceMs = cancelGraceMs;
    this.#handlers = { ...handlers };
    this.#stderrTail = initialStderrTail();

    onAttach({
      handleNotification: (method, params) => this.#onNotification(method, params),
      handleRequest: (method, params) => this.#onRequest(method, params),
      handleExit: (code, signal) => this.#onExit(code, signal),
      appendStderr: (chunk) => this.#appendStderr(chunk),
    });
  }

  static async launch(spec: AcpLaunchSpec): Promise<AcpProcessClient> {
    const initTimeoutMs = spec.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
    const cancelGraceMs = spec.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;

    const mergedEnv: NodeJS.ProcessEnv = scrubHostEnvironment(process.env, spec.env ?? {}, spec.scrubHostSecrets ?? true);
    const explicitHasPath = spec.env ? getPathEnvValue(spec.env).length > 0 : false;
    if (!explicitHasPath) {
      setPathEnvValue(mergedEnv, buildEnrichedPath({ env: mergedEnv }));
    }
    const resolvedCommand = resolveCommandForSpawn(spec.command, { env: mergedEnv });
    const invocation = resolveSpawnInvocation(resolvedCommand, spec.args, process.platform, mergedEnv);
    const child = spawn(invocation.command, invocation.args, {
      cwd: spec.cwd,
      env: mergedEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });

    if (!child.stdin || !child.stdout) {
      child.kill("SIGKILL");
      throw new Error(`Failed to open stdio pipes for ACP command "${spec.command}"`);
    }

    let preAttachStderr = "";
    let attached: {
      handleNotification: (method: string, params: unknown) => void;
      handleRequest: (method: string, params: unknown) => Promise<unknown>;
      handleExit: (code: number | null, signal: NodeJS.Signals | null) => void;
      appendStderr: (chunk: string) => void;
    } | undefined;

    const appendPreStderr = (chunk: string): void => {
      if (attached) {
        attached.appendStderr(chunk);
        return;
      }
      preAttachStderr += chunk;
      if (preAttachStderr.length > MAX_STDERR_TAIL_CHARS) {
        preAttachStderr = preAttachStderr.slice(-MAX_STDERR_TAIL_CHARS);
      }
    };

    child.stderr?.on("data", (buf: Buffer | string) => {
      appendPreStderr(typeof buf === "string" ? buf : buf.toString("utf8"));
    });

    const peer = new JsonRpcStdioPeer(child.stdin, child.stdout, {
      onNotification: (method, params) => {
        attached?.handleNotification(method, params);
      },
      onRequest: (method, params) => {
        if (attached) return attached.handleRequest(method, params);
        if (method === "session/request_permission") {
          return { outcome: { outcome: "cancelled" } };
        }
        if (method === "elicitation/create") {
          return { action: "cancel" };
        }
        throw new JsonRpcError(JSONRPC_METHOD_NOT_FOUND, `Client does not support method: ${method}`);
      },
    });

    let exitedDuringInit = false;
    let spawnError: Error | undefined;

    child.on("error", (err: Error) => {
      spawnError = err;
      peer.close(new Error(`Failed to spawn ACP command "${spec.command}": ${err.message}`));
    });

    child.on("exit", (code, signal) => {
      exitedDuringInit = true;
      if (attached) {
        attached.handleExit(code, signal);
      } else {
        const tail = preAttachStderr.trim();
        const suffix = tail ? ` (stderr: ${tail.slice(-500)})` : "";
        peer.close(
          new Error(
            `ACP process "${spec.command}" exited before initialize completed (code=${String(code)}, signal=${String(signal)})${suffix}`,
          ),
        );
      }
    });

    let initResult: unknown;
    try {
      initResult = await peer.request(
        "initialize",
        {
          protocolVersion: 1,
          clientInfo: { name: ACP_CLIENT_NAME, version: ACP_CLIENT_VERSION },
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
        },
        { timeoutMs: initTimeoutMs },
      );
    } catch (err) {
      peer.close(err instanceof Error ? err : new Error(String(err)));
      if (!exitedDuringInit && !spawnError && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
      const tail = preAttachStderr.trim();
      if (spawnError) {
        throw new Error(`Failed to launch ACP server "${spec.command}": ${spawnError.message}`);
      }
      const baseMsg = err instanceof Error ? err.message : String(err);
      if (tail && !baseMsg.includes("stderr:")) {
        throw new Error(`${baseMsg} (stderr: ${tail.slice(-500)})`);
      }
      throw err;
    }

    const capabilities = parseCapabilities(initResult);
    return new AcpProcessClient(
      child,
      peer,
      capabilities,
      cancelGraceMs,
      spec.handlers ?? {},
      () => preAttachStderr,
      (callbacks) => {
        attached = callbacks;
      },
    );
  }

  get closed(): boolean {
    return this.#closed || this.#exited || this.#peer.closed;
  }

  get stderrTail(): string {
    return this.#stderrTail;
  }

  get pid(): number | undefined {
    return this.#child.pid;
  }

  setHandlers(handlers: AcpClientHandlers): void {
    this.#handlers = { ...handlers };
  }

  addSessionUpdateListener(
    sessionId: string,
    fn: (update: Record<string, unknown>) => void,
  ): () => void {
    let set = this.#sessionUpdateListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.#sessionUpdateListeners.set(sessionId, set);
    }
    set.add(fn);
    return () => {
      const current = this.#sessionUpdateListeners.get(sessionId);
      if (!current) return;
      current.delete(fn);
      if (current.size === 0) {
        this.#sessionUpdateListeners.delete(sessionId);
      }
    };
  }

  setSessionPermissionHandler(
    sessionId: string,
    fn: (req: AcpPermissionRequest) => Promise<AcpPermissionDecision> | AcpPermissionDecision,
  ): () => void {
    this.#sessionPermissionHandlers.set(sessionId, fn);
    return () => {
      if (this.#sessionPermissionHandlers.get(sessionId) === fn) {
        this.#sessionPermissionHandlers.delete(sessionId);
      }
    };
  }

  async newSession(
    params: { cwd: string; mcpServers?: AcpMcpServerSpec[]; _meta?: Record<string, unknown> },
    options?: AcpRpcCallOptions,
  ): Promise<AcpSessionCreated> {
    const raw = await this.#peer.request(
      "session/new",
      {
        cwd: params.cwd,
        mcpServers: params.mcpServers ?? [],
        ...(params._meta ? { _meta: params._meta } : {}),
      },
      options,
    );
    return parseSessionCreated(raw);
  }

  async loadSession(
    params: { sessionId: string; cwd: string; mcpServers?: AcpMcpServerSpec[]; _meta?: Record<string, unknown> },
    options?: AcpRpcCallOptions,
  ): Promise<AcpSessionCreated> {
    const raw = await this.#peer.request(
      "session/load",
      {
        sessionId: params.sessionId,
        cwd: params.cwd,
        mcpServers: params.mcpServers ?? [],
        ...(params._meta ? { _meta: params._meta } : {}),
      },
      options,
    );
    return parseSessionCreated(raw, params.sessionId);
  }

  async resumeSession(
    params: { sessionId: string; cwd: string; mcpServers?: AcpMcpServerSpec[]; _meta?: Record<string, unknown> },
    options?: AcpRpcCallOptions,
  ): Promise<AcpSessionCreated> {
    const raw = await this.#peer.request(
      "session/resume",
      {
        sessionId: params.sessionId,
        cwd: params.cwd,
        mcpServers: params.mcpServers ?? [],
        ...(params._meta ? { _meta: params._meta } : {}),
      },
      options,
    );
    return parseSessionCreated(raw, params.sessionId);
  }

  async forkSession(
    params: { sessionId: string; cwd: string; mcpServers?: AcpMcpServerSpec[]; _meta?: Record<string, unknown> },
    options?: AcpRpcCallOptions,
  ): Promise<AcpSessionCreated> {
    const raw = await this.#peer.request(
      "session/fork",
      {
        sessionId: params.sessionId,
        cwd: params.cwd,
        mcpServers: params.mcpServers ?? [],
        ...(params._meta ? { _meta: params._meta } : {}),
      },
      options,
    );
    return parseSessionCreated(raw);
  }

  async setConfigOption(
    params: { sessionId: string; configId: string; value: string },
    options?: AcpRpcCallOptions,
  ): Promise<{ configOptions: AcpConfigOption[] }> {
    const raw = await this.#peer.request(
      "session/set_config_option",
      {
        sessionId: params.sessionId,
        configId: params.configId,
        value: params.value,
      },
      options,
    );
    const obj = isRecord(raw) ? raw : {};
    return { configOptions: parseConfigOptions(obj.configOptions) };
  }

  async setModel(
    params: { sessionId: string; modelId: string },
    options?: AcpRpcCallOptions,
  ): Promise<void> {
    try {
      await this.#peer.request(
        "session/set_model",
        {
          sessionId: params.sessionId,
          modelId: params.modelId,
        },
        options,
      );
    } catch (err) {
      if (err instanceof JsonRpcError && err.code === JSONRPC_METHOD_NOT_FOUND) {
        return;
      }
      throw err;
    }
  }

  async prompt(
    params: { sessionId: string; prompt: Array<Record<string, unknown>> },
    options?: AcpRpcCallOptions,
  ): Promise<AcpPromptResult> {
    const rawResult = await this.#peer.request(
      "session/prompt",
      {
        sessionId: params.sessionId,
        prompt: params.prompt,
      },
      options,
    );
    const raw = isRecord(rawResult) ? rawResult : {};
    const stopReason = asOptionalString(raw.stopReason);
    const usage = parsePromptUsage(raw);
    return {
      ...(stopReason !== undefined ? { stopReason } : {}),
      ...(usage !== undefined ? { usage } : {}),
      raw,
    };
  }

  cancel(sessionId: string): void {
    if (this.closed) return;
    this.#peer.notify("session/cancel", { sessionId });
  }

  async cancelAndWait(
    sessionId: string,
    promptPromise: Promise<unknown>,
    graceMs: number = this.#cancelGraceMs,
  ): Promise<void> {
    this.cancel(sessionId);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = promptPromise.then(
      () => "settled" as const,
      () => "settled" as const,
    );
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), Math.max(0, graceMs));
    });
    try {
      const outcome = await Promise.race([settled, timeout]);
      if (outcome === "timeout") {
        await this.dispose();
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  dispose(): Promise<void> {
    if (this.#disposePromise) return this.#disposePromise;
    this.#closed = true;
    this.#disposePromise = this.#disposeInternal();
    return this.#disposePromise;
  }

  async #disposeInternal(): Promise<void> {
    this.#peer.close(new Error("ACP process client disposed"));

    try {
      this.#child.stdin?.end();
    } catch {
      // ignore
    }

    if (this.#exited || this.#child.exitCode !== null || this.#child.signalCode !== null) {
      return;
    }

    if (process.platform === "win32") {
      if (this.#child.pid !== undefined) {
        try {
          const killer = spawn("taskkill", ["/pid", String(this.#child.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          });
          killer.on("error", () => {});
        } catch {
          // Fallback to child.kill() below.
        }
      }
      await this.#killAndWait("SIGTERM", DISPOSE_SIGTERM_WAIT_MS);
      return;
    }
    const exited = await this.#killAndWait("SIGTERM", DISPOSE_SIGTERM_WAIT_MS);
    if (!exited && !this.#exited && this.#child.exitCode === null && this.#child.signalCode === null) {
      await this.#killAndWait("SIGKILL", DISPOSE_SIGKILL_WAIT_MS);
    }
  }

  #killAndWait(signal: NodeJS.Signals, waitMs: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      if (this.#exited || this.#child.exitCode !== null || this.#child.signalCode !== null) {
        resolve(true);
        return;
      }
      let done = false;
      const finish = (result: boolean): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.#child.off("exit", onExit);
        this.#child.off("close", onExit);
        resolve(result);
      };
      const onExit = (): void => finish(true);
      const timer = setTimeout(() => finish(false), waitMs);
      timer.unref?.();
      this.#child.once("exit", onExit);
      this.#child.once("close", onExit);
      try {
        this.#child.kill(signal);
      } catch {
        finish(true);
      }
    });
  }

  #appendStderr(chunk: string): void {
    this.#stderrTail += chunk;
    if (this.#stderrTail.length > MAX_STDERR_TAIL_CHARS) {
      this.#stderrTail = this.#stderrTail.slice(-MAX_STDERR_TAIL_CHARS);
    }
  }

  #onNotification(method: string, params: unknown): void {
    if (method !== "session/update" || !isRecord(params)) return;
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const update = isRecord(params.update) ? params.update : {};
    const listeners = this.#sessionUpdateListeners.get(sessionId);
    if (listeners) {
      for (const fn of [...listeners]) {
        try {
          fn(update);
        } catch {
          // isolate listener errors
        }
      }
    }
    try {
      this.#handlers.onSessionUpdate?.({ sessionId, update });
    } catch {
      // isolate handler errors
    }
  }

  #onRequest(method: string, params: unknown): Promise<unknown> {
    if (method === "session/request_permission") {
      const req = parsePermissionRequest(params);
      const sessionHandler = this.#sessionPermissionHandlers.get(req.sessionId);
      const handler = sessionHandler ?? this.#handlers.onPermissionRequest;
      if (!handler) {
        return Promise.resolve<AcpPermissionDecision>({ outcome: { outcome: "cancelled" } });
      }
      return Promise.resolve(handler(req));
    }

    if (method === "elicitation/create") {
      const payload = isRecord(params) ? params : {};
      const run = this.#elicitTail.then(async () => {
        const handler = this.#handlers.onElicitation;
        if (!handler) {
          return { action: "cancel" } as Record<string, unknown>;
        }
        return await handler(payload);
      });
      this.#elicitTail = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    }

    return Promise.reject(
      new JsonRpcError(JSONRPC_METHOD_NOT_FOUND, `Client does not support method: ${method}`),
    );
  }

  #onExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.#exited = true;
    this.#closed = true;
    const tail = this.#stderrTail.trim();
    const suffix = tail ? ` (stderr: ${tail.slice(-500)})` : "";
    this.#peer.close(
      new Error(`ACP process exited (code=${String(code)}, signal=${String(signal)})${suffix}`),
    );
    if (!this.#exitNotified) {
      this.#exitNotified = true;
      try {
        this.#handlers.onExit?.({ code, signal, stderrTail: this.#stderrTail });
      } catch {
        // ignore
      }
    }
  }
}
