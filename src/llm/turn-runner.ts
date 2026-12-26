import type { AcpProcessClient, AcpPromptResult } from "../acp/client.js";
import type { BridgeOwnerHandle, ParkedToolCall } from "../bridge/mcp-server.js";
import type { AcpPromptBlock, FinishReason, McpToolContentBlock, StreamChunk, TokenUsage } from "../dsh-contracts.js";
import { formatAcpError } from "./error-format.js";

interface AsyncQueueItem {
  chunk?: StreamChunk;
  stepDone?: true;
  turnEnded?: true;
}

function extractChunkText(update: Record<string, unknown>): string {
  const content = update.content;
  if (typeof content === "string") return content;
  if (content && typeof content === "object" && !Array.isArray(content)) {
    const text = (content as Record<string, unknown>).text;
    if (typeof text === "string") return text;
  }
  if (typeof update.text === "string") return update.text;
  return "";
}

function mapUsage(result: AcpPromptResult): TokenUsage | undefined {
  const u = result.usage;
  if (!u) return undefined;
  const inputTokens = typeof u.inputTokens === "number" ? u.inputTokens : 0;
  const outputTokens = typeof u.outputTokens === "number" ? u.outputTokens : 0;
  if (inputTokens === 0 && outputTokens === 0 && !u.totalTokens) return undefined;
  return {
    inputTokens,
    outputTokens,
    totalTokens: u.totalTokens,
    cacheReadTokens: u.cachedReadTokens,
    reasoningTokens: u.thoughtTokens,
  };
}

export interface PromptTurnOptions {
  readonly client: AcpProcessClient;
  readonly sessionId: string;
  readonly bridgeOwner: BridgeOwnerHandle;
  readonly promptTimeoutMs: number;
  readonly cancelGraceMs: number;
  readonly parkSettleMs?: number;
  readonly allowedNativeTools?: readonly string[];
  readonly nativeRefusalLimit?: number;
}

function extractToolIdentifiers(toolCall?: Record<string, unknown>): string[] {
  if (!toolCall) return [];
  const out: string[] = [];
  for (const key of ["title", "name", "toolName", "mcpToolName"]) {
    const val = toolCall[key];
    if (typeof val === "string" && val.trim()) {
      out.push(val.trim());
    }
  }
  const rawInput = toolCall.rawInput;
  for (const container of [rawInput, toolCall.args]) {
    if (container && typeof container === "object" && !Array.isArray(container)) {
      const r = container as Record<string, unknown>;
      const rawServer = r.server ?? r.serverName ?? r.ServerName;
      const rawTool = r.tool ?? r.toolName ?? r.ToolName;
      const server = typeof rawServer === "string" ? rawServer.trim() : "";
      const tool = typeof rawTool === "string" ? rawTool.trim() : "";
      if (server && tool) {
        out.push(`${server}:${tool}`);
      } else if (tool) {
        out.push(tool);
      }
    }
  }
  return out;
}

function isBridgeToolRequest(
  toolCall: Record<string, unknown> | undefined,
  identifiers: readonly string[],
  serverName: string,
): boolean {
  if (!serverName) return false;
  const normalized = serverName.replace(/[^a-zA-Z0-9_]/g, "_");
  for (const container of [toolCall?.rawInput, toolCall?.args]) {
    if (container && typeof container === "object" && !Array.isArray(container)) {
      const r = container as Record<string, unknown>;
      const server = r.server ?? r.serverName ?? r.ServerName;
      if (typeof server === "string" && (server.trim() === serverName || server.trim() === normalized)) {
        return true;
      }
    }
  }
  const meta = toolCall?._meta;
  if (meta && typeof meta === "object" && !Array.isArray(meta)) {
    const m = meta as Record<string, unknown>;
    const server = m.server ?? m.mcpServer ?? m.ServerName;
    if (typeof server === "string" && (server.trim() === serverName || server.trim() === normalized)) {
      return true;
    }
  }
  for (const id of identifiers) {
    if (
      id.includes(serverName) ||
      id.includes(`mcp_${normalized}_`) ||
      id.includes(`mcp__${normalized}__`)
    ) {
      return true;
    }
  }
  return false;
}

function mergeToolCallMetadata(
  base?: Record<string, unknown>,
  incoming?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!base && !incoming) return undefined;
  const merged: Record<string, unknown> = { ...(base ?? {}) };
  if (incoming) {
    for (const [k, v] of Object.entries(incoming)) {
      if (v !== undefined && v !== null && v !== "") {
        merged[k] = v;
      }
    }
  }
  return merged;
}

function isAllowedNativeTool(identifiers: readonly string[], allowedLower: ReadonlySet<string>): boolean {
  if (allowedLower.size === 0) return false;
  for (const raw of identifiers) {
    const lower = raw.toLowerCase();
    if (allowedLower.has(lower)) return true;
    // Also match "tool_name: ..." or "tool_name (...)" or "ns/tool_name" exact token forms.
    const head = lower.split(/[\s:(/]/)[0];
    if (head && allowedLower.has(head)) return true;
    const tail = lower.split("/").pop();
    if (tail && allowedLower.has(tail)) return true;
  }
  return false;
}

/**
 * Stateful streaming runner for one ACP `session/prompt` turn that may pause
 * across multiple DSH tool-execution steps via parked Per-Session MCP calls.
 */
export class AcpPromptTurn {
  readonly sessionId: string;
  readonly bridgeOwner: BridgeOwnerHandle;
  readonly #client: AcpProcessClient;
  readonly #promptTimeoutMs: number;
  readonly #cancelGraceMs: number;
  readonly #parkSettleMs: number;
  readonly #allowedNativeLower: Set<string>;
  readonly #nativeRefusalLimit: number;
  #nativeRefusals = 0;
  readonly #refusedNativeNames: string[] = [];
  readonly #knownToolCalls = new Map<string, Record<string, unknown>>();

  #queue: AsyncQueueItem[] = [];
  #waiters: Array<() => void> = [];
  #promptPromise?: Promise<AcpPromptResult>;
  #promptSettled = false;
  #terminated = false;
  #unsubUpdate?: () => void;
  #unsubParked?: () => void;
  #unsubPerm?: () => void;

  #nextBlockIndex = 0;
  #openBlock?: { index: number; type: "text" | "reasoning"; buffer: string };
  #stepParked: ParkedToolCall[] = [];
  #parkTimer?: ReturnType<typeof setTimeout>;
  #stepSealed = false;

  constructor(options: PromptTurnOptions) {
    this.#client = options.client;
    this.sessionId = options.sessionId;
    this.bridgeOwner = options.bridgeOwner;
    this.#promptTimeoutMs = options.promptTimeoutMs;
    this.#cancelGraceMs = options.cancelGraceMs;
    this.#parkSettleMs = options.parkSettleMs ?? 40;
    this.#allowedNativeLower = new Set(
      (options.allowedNativeTools ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean),
    );
    this.#nativeRefusalLimit = options.nativeRefusalLimit ?? 3;
  }

  get nativeRefusalCount(): number {
    return this.#nativeRefusals;
  }

  get promptSettled(): boolean {
    return this.#promptSettled;
  }

  get terminated(): boolean {
    return this.#terminated;
  }

  get parkedCallIds(): string[] {
    return this.#stepParked.map((p) => p.callId);
  }

  #push(item: AsyncQueueItem): void {
    this.#queue.push(item);
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const wake of waiters) wake();
  }

  #waitForItem(): Promise<void> {
    if (this.#queue.length > 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.#waiters.push(resolve);
    });
  }

  #closeOpenBlock(): void {
    if (!this.#openBlock) return;
    const { index, type, buffer } = this.#openBlock;
    this.#openBlock = undefined;
    this.#push({
      chunk: {
        type: "block-end",
        index,
        block: type === "reasoning" ? { type: "reasoning", text: buffer } : { type: "text", text: buffer },
      },
    });
  }

  #appendDelta(type: "text" | "reasoning", delta: string): void {
    if (!delta || this.#terminated) return;
    if (this.#openBlock && this.#openBlock.type !== type) {
      this.#closeOpenBlock();
    }
    if (!this.#openBlock) {
      const index = this.#nextBlockIndex++;
      this.#openBlock = { index, type, buffer: "" };
      this.#push({ chunk: { type: "block-start", index, blockType: type } });
    }
    this.#openBlock.buffer += delta;
    this.#push({
      chunk:
        type === "reasoning"
          ? { type: "reasoning-delta", index: this.#openBlock.index, text: delta }
          : { type: "text-delta", index: this.#openBlock.index, text: delta },
    });
  }

  #clearParkTimer(): void {
    if (this.#parkTimer) {
      clearTimeout(this.#parkTimer);
      this.#parkTimer = undefined;
    }
  }

  #sealToolCallStep(): void {
    this.#clearParkTimer();
    if (this.#stepSealed || this.#terminated || this.#stepParked.length === 0) return;
    this.#stepSealed = true;
    this.#closeOpenBlock();

    for (const call of this.#stepParked) {
      const index = this.#nextBlockIndex++;
      this.#push({ chunk: { type: "block-start", index, blockType: "tool-call" } });
      this.#push({
        chunk: {
          type: "tool-call-delta",
          index,
          id: call.callId,
          name: call.name,
          argumentsDelta: call.rawArguments,
        },
      });
      this.#push({
        chunk: {
          type: "block-end",
          index,
          block: {
            type: "tool-call",
            id: call.callId,
            name: call.name,
            arguments: call.rawArguments,
          },
        },
      });
    }

    this.#push({ chunk: { type: "finish", reason: { kind: "tool-calls" } } });
    this.#push({ stepDone: true });
  }

  #handleSessionUpdate(update: Record<string, unknown>): void {
    if (this.#terminated) return;
    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
    if (kind === "agent_thought_chunk") {
      this.#appendDelta("reasoning", extractChunkText(update));
    } else if (kind === "agent_message_chunk") {
      this.#appendDelta("text", extractChunkText(update));
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      // Cache tool-call metadata by toolCallId so subsequent minimal `session/request_permission`
      // payloads (which omit title/rawInput and only send `{ toolCallId, kind, status }`) can be
      // accurately correlated to our bridged DSH MCP server.
      const id = typeof update.toolCallId === "string" ? update.toolCallId.trim() : "";
      if (id) {
        const merged = mergeToolCallMetadata(this.#knownToolCalls.get(id), update);
        if (merged) this.#knownToolCalls.set(id, merged);
      }
    }
    // Tool updates for bridged MCP calls are delivered authoritatively via onToolCallParked.
  }

  #handleToolCallParked(call: ParkedToolCall): void {
    if (this.#terminated) {
      call.reject(new Error("ACP prompt turn already terminated"));
      return;
    }
    this.#stepParked.push(call);
    // Brief coalesce window so parallel MCP tool calls emitted together batch into one DSH step.
    this.#clearParkTimer();
    this.#parkTimer = setTimeout(() => {
      this.#sealToolCallStep();
    }, this.#parkSettleMs);
  }

  #finishTurn(reason: FinishReason, usage?: TokenUsage): void {
    if (this.#terminated) return;
    this.#clearParkTimer();
    this.#terminated = true;
    this.#promptSettled = true;
    this.#closeOpenBlock();
    if (usage) {
      this.#push({ chunk: { type: "usage", usage } });
    }
    this.#push({ chunk: { type: "finish", reason } });
    this.#push({ turnEnded: true });
    this.#cleanupListeners();
  }

  #cleanupListeners(): void {
    this.#unsubUpdate?.();
    this.#unsubUpdate = undefined;
    this.#unsubParked?.();
    this.#unsubParked = undefined;
    this.#unsubPerm?.();
    this.#unsubPerm = undefined;
  }

  start(promptBlocks: readonly AcpPromptBlock[] | Array<Record<string, unknown>>, signal?: AbortSignal): AsyncIterable<StreamChunk> {
    // Gate external permission prompts on the LlmAdapter path: allow only our DSH MCP bridge
    // or explicitly allowlisted native tools; trip circuit breaker on repeated unauthorized attempts.
    this.#unsubPerm = this.#client.setSessionPermissionHandler(this.sessionId, (req) => {
      const toolCallId =
        typeof req.toolCall?.toolCallId === "string" ? req.toolCall.toolCallId.trim() : "";
      const effectiveToolCall = mergeToolCallMetadata(
        toolCallId ? this.#knownToolCalls.get(toolCallId) : undefined,
        req.toolCall,
      );
      const identifiers = extractToolIdentifiers(effectiveToolCall);
      if (
        isBridgeToolRequest(effectiveToolCall, identifiers, this.bridgeOwner.serverName) ||
        isAllowedNativeTool(identifiers, this.#allowedNativeLower)
      ) {
        const allowOpt =
          req.options.find((o) => o.kind === "allow_once") ??
          req.options.find((o) => o.kind === "allow_always");
        if (allowOpt) return { outcome: { outcome: "selected", optionId: allowOpt.optionId } };
      }

      const fallbackKind =
        typeof effectiveToolCall?.kind === "string" && effectiveToolCall.kind.trim()
          ? `kind:${effectiveToolCall.kind.trim()}`
          : "unknown-native-tool";
      const label = identifiers[0] ?? fallbackKind;
      this.#nativeRefusals += 1;
      this.#refusedNativeNames.push(label);

      if (this.#nativeRefusalLimit > 0 && this.#nativeRefusals >= this.#nativeRefusalLimit && !this.#terminated) {
        const recent = this.#refusedNativeNames.slice(-5).join(", ");
        const reason = `External ACP server attempted unauthorized native tool calls ${this.#nativeRefusals} times (limit ${this.#nativeRefusalLimit}: ${recent}); aborted to preserve DSH tool isolation.`;
        this.bridgeOwner.rejectAllParked(new Error(reason));
        this.#finishTurn({
          kind: "error",
          failure: { code: "ACP_NATIVE_TOOL_REFUSED", message: reason },
        });
        if (this.#promptPromise) {
          void this.#client.cancelAndWait(this.sessionId, this.#promptPromise, this.#cancelGraceMs).catch(() => {});
        } else {
          this.#client.cancel(this.sessionId);
        }
      }

      const rejectOpt = req.options.find((o) => o.kind === "reject_once" || o.kind === "reject_always");
      if (rejectOpt) return { outcome: { outcome: "selected", optionId: rejectOpt.optionId } };
      return { outcome: { outcome: "cancelled" } };
    });

    this.#unsubUpdate = this.#client.addSessionUpdateListener(this.sessionId, (u) => {
      this.#handleSessionUpdate(u);
    });
    this.#unsubParked = this.bridgeOwner.onToolCallParked((call) => {
      this.#handleToolCallParked(call);
    });

    this.#promptPromise = this.#client.prompt(
      { sessionId: this.sessionId, prompt: promptBlocks as Array<Record<string, unknown>> },
      { timeoutMs: this.#promptTimeoutMs },
    );

    this.#promptPromise.then(
      (result) => {
        const usage = mapUsage(result);
        const stop = result.stopReason;
        if (stop === "cancelled") {
          this.#finishTurn(
            { kind: "aborted", failure: { code: "ABORTED", message: "ACP prompt cancelled" } },
            usage,
          );
        } else if (stop === "max_tokens" || stop === "max_turn_requests") {
          this.#finishTurn({ kind: "max-tokens" }, usage);
        } else {
          this.#finishTurn({ kind: "stop" }, usage);
        }
      },
      (err: unknown) => {
        const formatted = formatAcpError(err, { stage: "prompt" });
        this.#finishTurn({
          kind: "error",
          failure: {
            code: formatted.code,
            message: formatted.message,
            ...(formatted.retryAfterMs !== undefined ? { providerRetryAfterMs: formatted.retryAfterMs } : {}),
          },
        });
      },
    );

    return this.#consumeStep(signal);
  }

  /**
   * Resume this in-flight ACP turn after DSH executed the parked MCP tool calls.
   */
  resumeAfterTools(
    resolutions: Array<{ callId: string; content: string | readonly McpToolContentBlock[]; isError: boolean }>,
    signal?: AbortSignal,
  ): AsyncIterable<StreamChunk> {
    this.#nextBlockIndex = 0;
    this.#openBlock = undefined;
    this.#stepParked = [];
    this.#stepSealed = false;

    for (const res of resolutions) {
      this.bridgeOwner.resolveParkedCall(res.callId, {
        content: res.content,
        isError: res.isError,
      });
    }

    return this.#consumeStep(signal);
  }

  async abort(reason = "Request aborted"): Promise<void> {
    if (this.#terminated) return;
    this.bridgeOwner.rejectAllParked(new Error(reason));
    this.#finishTurn({
      kind: "aborted",
      failure: { code: "ABORTED", message: reason },
    });
    if (this.#promptPromise) {
      await this.#client.cancelAndWait(this.sessionId, this.#promptPromise, this.#cancelGraceMs);
    } else {
      this.#client.cancel(this.sessionId);
    }
  }

  async *#consumeStep(signal?: AbortSignal): AsyncIterable<StreamChunk> {
    const onAbort = () => {
      void this.abort("Caller aborted ACP stream");
    };
    if (signal?.aborted) {
      onAbort();
    } else if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      while (true) {
        while (this.#queue.length > 0) {
          const item = this.#queue.shift()!;
          if (item.chunk) yield item.chunk;
          if (item.stepDone || item.turnEnded) return;
        }
        if (this.#terminated && this.#queue.length === 0) return;
        await this.#waitForItem();
      }
    } finally {
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  }
}
