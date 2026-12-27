import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import type { AcpMcpServerSpec, AcpProcessClient } from "../acp/client.js";
import { AcpProcessPool, type PooledClientLease } from "../acp/process-pool.js";
import { resolveAgyBrainRoots } from "../acp/media-path-guard.js";
import { prepareCustomizationProfile } from "../acp/profiles.js";
import { PerSessionMcpBridge, type BridgeOwnerHandle } from "../bridge/mcp-server.js";
import { AcpCatalogService, type DiscoveredAcpModel } from "../catalog/catalog.js";
import type { NormalizedAcpServerConfig } from "../config/schema.js";
import {
  LlmAdapter,
  LlmError,
  type GenerateOptions as DshGenerateOptions,
  type LlmModelInfo as DshLlmModelInfo,
  type LlmProviderInfo as DshLlmProviderInfo,
  type LlmResolvedModelInfo as DshLlmResolvedModelInfo,
  type PreparedAdapterCall as DshPreparedAdapterCall,
  type StreamChunk as DshStreamChunk,
} from "@deepseek-ai/dsh-llm";
import type { DshLogger, GenerateOptions, ImageReader, StreamChunk } from "../dsh-contracts.js";
import {
  buildDeltaPromptBlocksAsync,
  buildFullPromptBlocksAsync,
  buildToolResultContentBlocksAsync,
  extractTrailingToolBatch,
} from "./transcript.js";
import {
  capturePrefixSnapshot,
  decideSessionReuse,
  detectUpstreamCompactionCliff,
  evaluateForkCandidate,
  hashAssistantOutput,
  type SessionPrefixSnapshot,
  type UpstreamCompactionAlert,
} from "./session-reuse.js";
import { formatAcpError, isTransientAcpError } from "./error-format.js";
import type { AcpSessionStore } from "./session-store.js";
import { AcpPromptTurn } from "./turn-runner.js";
import { totalPromptTokensOf } from "./usage-accounting.js";

interface ActiveSessionState {
  readonly serverId: string;
  readonly sessionKey: string;
  readonly cwd: string;
  lease: PooledClientLease;
  acpSessionId: string;
  bridgeOwner: BridgeOwnerHandle;
  activeTurn?: AcpPromptTurn;
  prefixSnapshot?: SessionPrefixSnapshot;
  lastAssistantHash?: string;
  pendingForkDeltaStartIndex?: number;
  lastInputTokens?: number;
  currentModel?: string;
  currentEffort?: string;
  hasReturnedToolImage?: boolean;
  hasGeneratedImage?: boolean;
  updatedAt: number;
  tailPromise: Promise<void>;
}

interface ForkCandidate {
  readonly acpSessionId: string;
  readonly deltaStartIndex: number;
  readonly matchedDurableCount: number;
  readonly fromMemory: boolean;
  readonly updatedAt: number;
  readonly model?: string;
  readonly reasoningEffort?: string;
}

function defaultBridgeBinPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // Works from both `dist/llm/adapter.js` and `src/llm/adapter.ts`.
  return resolve(here, "../../bin/mcp-bridge.mjs");
}

export interface GenericAcpLlmAdapterOptions {
  readonly pool: AcpProcessPool;
  readonly bridge: PerSessionMcpBridge;
  readonly catalog: AcpCatalogService;
  readonly sessionStore?: AcpSessionStore;
  readonly readImage?: ImageReader;
  readonly canReadImages?: () => boolean;
  readonly logger?: DshLogger;
  readonly bridgeBinPath?: string;
  readonly defaultCwd?: string;
  readonly onModelsUpdated?: (providerId: string) => void;
  readonly onSessionReset?: (info: { providerId: string; sessionKey: string; trigger: string; reason: string }) => void;
  readonly onUpstreamCompactionSuspected?: (alert: UpstreamCompactionAlert) => void;
  readonly cliffCheckMinTokens?: number;
}

/**
 * Config-driven generic ACP `LlmAdapter` supporting multiple external ACP servers
 * (e.g. `codex-acp`, `agy acp`) simultaneously as symmetric `ctx.llm` providers.
 *
 * - Both Lead sessions and in-process `spawn` subagents route through this adapter.
 * - Each DSH session gets an isolated `BridgeOwnerHandle` (own Bearer token + tool list).
 * - Supports parked MCP tool calls -> DSH approval/sandbox -> seamless continuation.
 */
export class GenericAcpLlmAdapter extends LlmAdapter {
  readonly #pool: AcpProcessPool;
  readonly #bridge: PerSessionMcpBridge;
  readonly #catalog: AcpCatalogService;
  readonly #sessionStore?: AcpSessionStore;
  readonly #readImage?: ImageReader;
  readonly #canReadImages?: () => boolean;
  readonly #logger?: DshLogger;
  readonly #bridgeBinPath: string;
  readonly #defaultCwd: string;
  readonly #onModelsUpdated?: (providerId: string) => void;
  readonly #onSessionReset?: (info: { providerId: string; sessionKey: string; trigger: string; reason: string }) => void;
  readonly #onUpstreamCompactionSuspected?: (alert: UpstreamCompactionAlert) => void;
  readonly #cliffCheckMinTokens?: number;

  #serversByProvider = new Map<string, NormalizedAcpServerConfig>();
  #sessions = new Map<string, ActiveSessionState>();
  #disposed = false;

  constructor(options: GenericAcpLlmAdapterOptions) {
    super();
    this.#pool = options.pool;
    this.#bridge = options.bridge;
    this.#catalog = options.catalog;
    this.#sessionStore = options.sessionStore;
    this.#readImage = options.readImage;
    this.#canReadImages = options.canReadImages;
    this.#logger = options.logger;
    this.#bridgeBinPath = options.bridgeBinPath ?? defaultBridgeBinPath();
    this.#defaultCwd = options.defaultCwd ?? process.cwd();
    this.#onModelsUpdated = options.onModelsUpdated;
    this.#onSessionReset = options.onSessionReset;
    this.#onUpstreamCompactionSuspected = options.onUpstreamCompactionSuspected;
    this.#cliffCheckMinTokens = options.cliffCheckMinTokens;
  }

  setServers(servers: readonly NormalizedAcpServerConfig[]): string[] {
    const nextMap = new Map<string, NormalizedAcpServerConfig>();
    for (const s of servers) {
      if (s.enabled && s.exposeAsLlm) {
        nextMap.set(s.providerId, s);
      }
    }
    this.#serversByProvider = nextMap;
    return [...nextMap.keys()];
  }

  getServer(provider: string): NormalizedAcpServerConfig | undefined {
    return this.#serversByProvider.get(provider);
  }

  override providerInfo(provider: string): DshLlmProviderInfo {
    const server = this.#serversByProvider.get(provider);
    return { id: provider, name: server?.label ?? provider };
  }

  override async listModels(provider: string): Promise<readonly DshLlmModelInfo[]> {
    const server = this.#serversByProvider.get(provider);
    if (!server) return [];
    const discovered = await this.#catalog.getModels(server);
    const hidden = new Set(server.hiddenModels);
    return discovered
      .filter((m) => !hidden.has(m.id))
      .map((m) => this.#toModelInfo(provider, server, m));
  }

  /** Unfiltered model listing for Settings UI model toggles. */
  async listAllModelsForServer(server: NormalizedAcpServerConfig): Promise<readonly DiscoveredAcpModel[]> {
    return this.#catalog.getModels(server);
  }

  override async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<DshLlmResolvedModelInfo> {
    const server = this.#serversByProvider.get(provider);
    if (!server) {
      throw LlmError.fromFailure({
        code: "UNKNOWN_PROVIDER",
        message: `Unknown generic ACP provider "${provider}"`,
      });
    }
    const discovered = await this.#catalog.getModels(server, { signal }).catch(() => [] as DiscoveredAcpModel[]);
    const hit = discovered.find((m) => m.id === model);
    const inputModalities = this.#resolveInputModalities(server);
    if (hit) {
      // Per DSH 0.4.0-alpha.1 spec, exact-route resolution omits `badge` and uses `context.contextWindow`.
      return {
        provider,
        id: hit.id,
        name: hit.name,
        inputModalities,
        context: (hit.contextWindow ?? server.defaultContextWindow) ? { contextWindow: (hit.contextWindow ?? server.defaultContextWindow)! } : undefined,
        reasoning:
          hit.reasoningEfforts.length > 0
            ? {
                efforts: hit.reasoningEfforts as unknown as NonNullable<DshLlmResolvedModelInfo["reasoning"]>["efforts"],
                defaultEffort: hit.defaultEffort as NonNullable<DshLlmResolvedModelInfo["reasoning"]>["defaultEffort"],
              }
            : undefined,
      };
    }
    return {
      provider,
      id: model,
      name: model,
      inputModalities,
      context: server.defaultContextWindow ? { contextWindow: server.defaultContextWindow } : undefined,
    };
  }

  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<DshPreparedAdapterCall> {
    const resolved = await this.resolveModel(provider, model, signal);
    return {
      model: resolved,
      stream: (options) => this.stream(options),
    };
  }

  override stream(options: DshGenerateOptions | GenerateOptions): AsyncIterable<DshStreamChunk> {
    return this.#streamSerialized(options as GenerateOptions) as AsyncIterable<DshStreamChunk>;
  }

  async *#streamSerialized(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (this.#disposed) {
      throw LlmError.fromFailure({ code: "ADAPTER_DISPOSED", message: "Generic ACP adapter disposed" });
    }
    const server = this.#serversByProvider.get(options.provider);
    if (!server) {
      throw LlmError.fromFailure({
        code: "UNKNOWN_PROVIDER",
        message: `Unknown generic ACP provider "${options.provider}"`,
      });
    }

    if (!this.#bridge.listening) {
      await this.#bridge.start();
    }

    // Auxiliary requests (e.g. `purpose: "compaction"`, `"session-title"`, `"translation"`)
    // MUST run in isolated ephemeral ACP sessions so they never pollute or reset the live main session.
    const isAuxiliary = options.purpose !== undefined;
    const isEphemeral = isAuxiliary || !options.sessionId;
    const sessionKey = isAuxiliary
      ? `aux-${options.purpose}-${randomUUID()}`
      : options.sessionId || `ephemeral-${randomUUID()}`;
    const mapKey = `${server.providerId}:${sessionKey}`;

    // Serialize turns per sessionKey while allowing distinct sessions/subagents to run concurrently.
    const existing = this.#sessions.get(mapKey);
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => {
      releaseGate = r;
    });
    const prevTail = existing?.tailPromise ?? Promise.resolve();
    if (existing) {
      existing.tailPromise = prevTail.then(() => gate);
    }
    await prevTail;

    try {
      let state = await this.#ensureSessionState(server, mapKey, sessionKey, options, gate, false, isEphemeral);
      state.bridgeOwner.updateTools(options.tools ?? []);
      const imageOpts = {
        imageSupported: state.lease.client.capabilities.promptImage,
        readImage: this.#readImage,
        signal: options.signal,
      };

      // 1. Check if this request is a tool-result continuation for an active parked turn.
      if (state.activeTurn && !state.activeTurn.terminated && !state.activeTurn.promptSettled) {
        const parkedIds = new Set(state.activeTurn.parkedCallIds);
        const batch = extractTrailingToolBatch(options.messages);
        const matched = batch.toolResults.filter((m) => m.toolCallId && parkedIds.has(m.toolCallId));
        if (parkedIds.size > 0 && matched.length === parkedIds.size) {
          const resolutions = await Promise.all(
            matched.map(async (m, idx) => {
              const extra = idx === matched.length - 1 ? batch.trailingHostMessages : [];
              const payload = await buildToolResultContentBlocksAsync(m, extra, imageOpts);
              return { callId: m.toolCallId!, content: payload.content, isError: payload.isError };
            }),
          );
          state.prefixSnapshot = capturePrefixSnapshot(options.messages);
          state.lastAssistantHash = undefined;
          state.updatedAt = Date.now();
          this.#persistSessionIfEnabled(server, mapKey, state, isEphemeral);
          yield* this.#observeTurnStream(
            server,
            mapKey,
            state,
            true,
            isEphemeral,
            state.activeTurn.resumeAfterTools(resolutions, options.signal),
          );
          if (state.activeTurn.terminated) {
            state.activeTurn = undefined;
          }
          return;
        }
        // Mismatched turn state: abort stale parked turn cleanly before starting fresh.
        await state.activeTurn.abort("Superseded by new non-continuation turn");
        state.activeTurn = undefined;
      }

      // 2. Single Compaction Authority: verify prefix continuity before reusing an ACP session.
      //    If DSH compacted (compact-checkpoint / tool-result pruning / rewind), tear down the old
      //    ACP session and launch a fresh one so external ACP context is wiped cleanly.
      let deltaStartIndex: number | undefined;
      let wasWarmReuse = false;
      if (state.pendingForkDeltaStartIndex !== undefined) {
        deltaStartIndex = state.pendingForkDeltaStartIndex;
        state.pendingForkDeltaStartIndex = undefined;
        wasWarmReuse = true;
      } else if (state.prefixSnapshot) {
        const decision = decideSessionReuse(state.prefixSnapshot, options.messages);
        if (decision.kind === "reuse") {
          deltaStartIndex = decision.deltaStartIndex;
          wasWarmReuse = true;
        } else {
          this.#logger?.info?.(`generic-acp(${server.id}): ${decision.reason}`);
          this.#onSessionReset?.({
            providerId: server.providerId,
            sessionKey,
            trigger: decision.trigger,
            reason: decision.reason,
          });
          state = await this.#ensureSessionState(server, mapKey, sessionKey, options, gate, true, isEphemeral);
          state.bridgeOwner.updateTools(options.tools ?? []);
        }
      }

      // 3. Apply model & reasoningEffort selection if changed.
      await this.#applySelection(server, state, options.model, options.reasoningEffort, options.signal);

      // 4. Build full or incremental delta prompt.
      const effectiveImageOpts = {
        imageSupported: state.lease.client.capabilities.promptImage,
        readImage: this.#readImage,
        signal: options.signal,
      };
      const promptBlocks =
        wasWarmReuse && deltaStartIndex !== undefined && deltaStartIndex < options.messages.length
          ? await buildDeltaPromptBlocksAsync(options.messages.slice(deltaStartIndex), effectiveImageOpts)
          : wasWarmReuse && deltaStartIndex !== undefined
            ? await buildDeltaPromptBlocksAsync([], effectiveImageOpts)
            : await buildFullPromptBlocksAsync({
              system: options.system,
              messages: options.messages,
              tools: options.tools,
              mcpServerName: state.bridgeOwner.serverName,
              includeToolSignatures: server.includeToolSignatures,
              policyPrompt: server.policyPrompt,
              allowedNativeTools: server.allowedNativeTools,
              allowOffloadedMediaRead: server.customizationProfile === "agy-minimal",
              enableNativeImageGeneration:
                server.customizationProfile === "agy-minimal" && server.enableNativeImageGeneration,
              routedToolNames: state.bridgeOwner.routedToolNames(),
              ...effectiveImageOpts,
            });
      state.prefixSnapshot = capturePrefixSnapshot(options.messages);
      state.lastAssistantHash = undefined;
      state.updatedAt = Date.now();
      this.#persistSessionIfEnabled(server, mapKey, state, isEphemeral);

      // 5. Run streaming ACP turn and watch usage waterline.
      const turn = new AcpPromptTurn({
        client: state.lease.client,
        sessionId: state.acpSessionId,
        bridgeOwner: state.bridgeOwner,
        promptTimeoutMs: server.promptTimeoutMs,
        cancelGraceMs: server.cancelGraceMs,
        allowedNativeTools: server.allowedNativeTools,
        nativeRefusalLimit: server.nativeRefusalLimit,
        initialContextTokens: state.lastInputTokens ?? 0,
        enableOffloadedMediaRead: server.customizationProfile === "agy-minimal",
        enableNativeImageGeneration:
          server.customizationProfile === "agy-minimal" && server.enableNativeImageGeneration,
        allowedBrainRoots:
          server.customizationProfile === "agy-minimal" ? resolveAgyBrainRoots(server) : [],
        cwd: state.cwd,
        initialHasReturnedToolImage: state.hasReturnedToolImage,
        initialHasGeneratedImage: state.hasGeneratedImage,
      });
      state.activeTurn = turn;
      yield* this.#observeTurnStream(
        server,
        mapKey,
        state,
        wasWarmReuse,
        isEphemeral,
        turn.start(promptBlocks, options.signal),
      );
      state.hasReturnedToolImage = Boolean(state.hasReturnedToolImage || turn.hasReturnedToolImage);
      state.hasGeneratedImage = Boolean(state.hasGeneratedImage || turn.hasGeneratedImage);
      if (turn.terminated) {
        state.activeTurn = undefined;
      }
    } finally {
      releaseGate();
      if (isEphemeral) {
        await this.closeSession(server.providerId, sessionKey);
      }
    }
  }

  async *#observeTurnStream(
    server: NormalizedAcpServerConfig,
    mapKey: string,
    state: ActiveSessionState,
    wasWarmReuse: boolean,
    isEphemeral: boolean,
    stream: AsyncIterable<StreamChunk>,
  ): AsyncIterable<StreamChunk> {
    const assistantParts: string[] = [];
    for await (const chunk of stream) {
      if (chunk.type === "block-end") {
        if (chunk.block.type === "text" && typeof chunk.block.text === "string" && chunk.block.text.trim()) {
          assistantParts.push(chunk.block.text.trim());
        } else if (chunk.block.type === "tool-call") {
          const tc = chunk.block as { name?: string; arguments?: string };
          assistantParts.push(`[tool-call:${tc.name ?? ""}:${tc.arguments ?? "{}"}]`);
        }
      }
      if (chunk.type === "usage") {
        const currentInput = totalPromptTokensOf(chunk.usage);
        if (
          wasWarmReuse &&
          detectUpstreamCompactionCliff(state.lastInputTokens, currentInput, {
            minWaterline: this.#cliffCheckMinTokens,
          })
        ) {
          const alert: UpstreamCompactionAlert = {
            providerId: server.providerId,
            acpSessionId: state.acpSessionId,
            previousInputTokens: state.lastInputTokens!,
            currentInputTokens: currentInput,
          };
          this.#logger?.warn?.(
            `generic-acp(${server.id}): suspected upstream auto-compaction on ${state.acpSessionId} ` +
              `(inputTokens dropped ${alert.previousInputTokens} -> ${alert.currentInputTokens}). ` +
              `Consider raising external auto-compact limits or lowering defaultContextWindow.`,
          );
          this.#onUpstreamCompactionSuspected?.(alert);
        }
        if (typeof currentInput === "number" && currentInput > 0) {
          state.lastInputTokens = currentInput;
        }
      }
      if (chunk.type === "finish" && (chunk.reason.kind === "stop" || chunk.reason.kind === "max-tokens")) {
        if (assistantParts.length > 0) {
          state.lastAssistantHash = hashAssistantOutput(assistantParts);
        }
        state.updatedAt = Date.now();
        this.#persistSessionIfEnabled(server, mapKey, state, isEphemeral);
      }
      yield chunk;
    }
  }

  async #ensureSessionState(
    server: NormalizedAcpServerConfig,
    mapKey: string,
    sessionKey: string,
    options: GenerateOptions,
    gate: Promise<void>,
    forceReset: boolean,
    isEphemeral: boolean,
  ): Promise<ActiveSessionState> {
    const current = this.#sessions.get(mapKey);
    if (!forceReset && current && !current.lease.client.closed) {
      return current;
    }

    // Only attempt session/resume or session/load when recovering a recycled process, NEVER on forceReset.
    const cwd = server.cwd ?? this.#defaultCwd;
    let priorAcpSessionId = forceReset ? undefined : current?.acpSessionId;
    let priorSnapshot = forceReset ? undefined : current?.prefixSnapshot;
    let priorAssistantHash = forceReset ? undefined : current?.lastAssistantHash;
    let priorModel = forceReset ? undefined : current?.currentModel;
    let priorEffort = forceReset ? undefined : current?.currentEffort;
    let fromDiskStore = false;

    if (forceReset && server.persistSessions && this.#sessionStore && !isEphemeral) {
      this.#sessionStore.delete(mapKey);
    }

    if (!forceReset && !priorAcpSessionId && !isEphemeral && server.persistSessions && this.#sessionStore) {
      const persisted = this.#sessionStore.get(mapKey);
      if (persisted && persisted.serverId === server.id && persisted.cwd === cwd && persisted.prefixSnapshot) {
        const reuseDecision = decideSessionReuse(persisted.prefixSnapshot, options.messages);
        if (reuseDecision.kind === "reuse") {
          priorAcpSessionId = persisted.acpSessionId;
          priorSnapshot = persisted.prefixSnapshot;
          priorAssistantHash = persisted.lastAssistantHash;
          priorModel = persisted.model;
          priorEffort = persisted.reasoningEffort;
          fromDiskStore = true;
        } else {
          this.#sessionStore.delete(mapKey);
        }
      }
    }
    if (current) {
      if (current.activeTurn && !current.activeTurn.terminated) {
        await current.activeTurn.abort("Resetting ACP session").catch(() => {});
      }
      current.bridgeOwner.dispose();
      await current.lease.release().catch(() => {});
      if (forceReset) {
        await this.#pool.releaseSession(server.id, sessionKey).catch(() => {});
      }
      this.#sessions.delete(mapKey);
    }

    const bridgeOwner = this.#bridge.createOwner({
      // Unique per-session MCP server name prevents concurrent sessions or auxiliary requests
      // (e.g. session-title with tools: []) on a shared ACP process from clobbering each other's
      // registered tool list in upstream McpManagers.
      serverName: `dsh-tools-${randomUUID().replace(/-/g, "").slice(0, 8)}`,
      tools: options.tools ?? [],
      sanitizeSchemas: server.sanitizeToolSchemas,
      enableToolRouter: server.customizationProfile === "agy-minimal",
      eagerAlwaysLoad: server.customizationProfile === "agy-minimal",
    });

    // Every session runs in its own isolated subprocess, so bridge secrets always ride strictly
    // in OS process env and NEVER enter `session/new` `mcpServers[].env`.
    const secretEnv = bridgeOwner.buildEnvSecretVars();
    let lease: PooledClientLease;
    try {
      lease = await this.#pool.acquire(server, {
        sessionKey,
        cwd,
        env: secretEnv,
        signal: options.signal,
      });
    } catch (err) {
      bridgeOwner.dispose();
      throw this.#formatSessionFailure(err, options.signal);
    }
    const cleanupFailedSession = async (): Promise<void> => {
      bridgeOwner.dispose();
      await lease.release().catch(() => {});
      await this.#pool.releaseSession(server.id, sessionKey).catch(() => {});
    };
    this.#catalog.recordCapabilities(server.id, lease.client.capabilities);

    const mcpSpec = this.#selectMcpSpec(server, lease.client, bridgeOwner);
    const hasTools = (options.tools?.length ?? 0) > 0;
    const sessionMcpServers: AcpMcpServerSpec[] = hasTools ? [mcpSpec] : [];
    const sessionMeta: Record<string, unknown> | undefined =
      server.customizationProfile === "agy-minimal"
        ? {
            disableBuiltInTools: true,
            ...(hasTools ? { antigravity: { eagerMcpServers: [bridgeOwner.serverName] } } : {}),
          }
        : undefined;

    let created;
    let resumed = false;
    let forkedDeltaStartIndex: number | undefined;
    let forkedModel: string | undefined;
    let forkedEffort: string | undefined;
    if (priorAcpSessionId && lease.client.capabilities.resumeSession) {
      try {
        created = await lease.client.resumeSession(
          { sessionId: priorAcpSessionId, cwd, mcpServers: sessionMcpServers, ...(sessionMeta ? { _meta: sessionMeta } : {}) },
          { signal: options.signal },
        );
        resumed = true;
      } catch (err) {
        if (isTransientAcpError(err)) {
          await cleanupFailedSession();
          throw this.#formatSessionFailure(err, options.signal);
        }
        this.#logger?.info?.(
          `generic-acp(${server.id}): session/resume failed for ${priorAcpSessionId}, falling back to fresh session: ${formatAcpError(err, { stage: "session" }).rawSummary}`,
        );
        created = undefined;
        if (fromDiskStore) this.#sessionStore?.delete(mapKey);
      }
    } else if (priorAcpSessionId && lease.client.capabilities.loadSession) {
      try {
        created = await lease.client.loadSession(
          { sessionId: priorAcpSessionId, cwd, mcpServers: sessionMcpServers, ...(sessionMeta ? { _meta: sessionMeta } : {}) },
          { signal: options.signal },
        );
        resumed = true;
      } catch (err) {
        if (isTransientAcpError(err)) {
          await cleanupFailedSession();
          throw this.#formatSessionFailure(err, options.signal);
        }
        this.#logger?.info?.(
          `generic-acp(${server.id}): session/load failed for ${priorAcpSessionId}, falling back to fresh session: ${formatAcpError(err, { stage: "session" }).rawSummary}`,
        );
        created = undefined;
        if (fromDiskStore) this.#sessionStore?.delete(mapKey);
      }
    } else if (fromDiskStore) {
      this.#sessionStore?.delete(mapKey);
    }

    // Native `session/fork` fast-path for brand-new DSH sessions (e.g. subagent_fork or /side):
    // requires strict cut-point match against an idle parent session; fails safe to `session/new` + replay.
    if (!created && !forceReset && !priorAcpSessionId && !isEphemeral && lease.client.capabilities.sessionFork) {
      const forkCandidate = this.#findBestForkCandidate(server, mapKey, cwd, options.messages);
      if (forkCandidate) {
        try {
          const forked = await lease.client.forkSession(
            { sessionId: forkCandidate.acpSessionId, cwd, mcpServers: sessionMcpServers, ...(sessionMeta ? { _meta: sessionMeta } : {}) },
            { signal: options.signal },
          );
          if (forked.sessionId && forked.sessionId !== forkCandidate.acpSessionId) {
            created = forked;
            forkedDeltaStartIndex = forkCandidate.deltaStartIndex;
            forkedModel = forkCandidate.model;
            forkedEffort = forkCandidate.reasoningEffort;
            this.#logger?.info?.(
              `generic-acp(${server.id}): forked ${forkCandidate.acpSessionId} -> ${forked.sessionId} (deltaStart=${forkedDeltaStartIndex})`,
            );
          } else {
            this.#logger?.warn?.(
              `generic-acp(${server.id}): session/fork returned parent sessionId unchanged; falling back to session/new`,
            );
          }
        } catch (err) {
          this.#logger?.info?.(
            `generic-acp(${server.id}): session/fork from ${forkCandidate.acpSessionId} failed, falling back to session/new + replay: ${formatAcpError(err, { stage: "session" }).rawSummary}`,
          );
          created = undefined;
        }
      }
    }

    if (!created) {
      try {
        created = await lease.client.newSession(
          { cwd, mcpServers: sessionMcpServers, ...(sessionMeta ? { _meta: sessionMeta } : {}) },
          { signal: options.signal },
        );
      } catch (err) {
        await cleanupFailedSession();
        throw this.#formatSessionFailure(err, options.signal);
      }
    }

    try {
      const changed = this.#catalog.learnFromSession(server, created);
      if (changed) {
        this.#onModelsUpdated?.(server.providerId);
      }

      // Apply optional customization profile preferred mode (e.g. `read-only` for `codex-isolated`) if advertised.
      const preparedProfile = prepareCustomizationProfile(server);
      if (preparedProfile.preferredMode) {
        const modeOpt = created.configOptions.find(
          (opt) => opt.id === "mode" || opt.category === "mode",
        );
        const hasTarget = modeOpt?.options?.some((o) => o.value === preparedProfile.preferredMode);
        if (modeOpt && hasTarget && modeOpt.currentValue !== preparedProfile.preferredMode) {
          try {
            await lease.client.setConfigOption(
              {
                sessionId: created.sessionId,
                configId: modeOpt.id,
                value: preparedProfile.preferredMode,
              },
              { signal: options.signal },
            );
          } catch (err) {
            this.#logger?.warn?.(
              `generic-acp(${server.id}): set preferred mode "${preparedProfile.preferredMode}" failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }
    } catch (err) {
      await cleanupFailedSession();
      throw this.#formatSessionFailure(err, options.signal);
    }

    const state: ActiveSessionState = {
      serverId: server.id,
      sessionKey,
      cwd,
      lease,
      acpSessionId: created.sessionId,
      bridgeOwner,
      prefixSnapshot: resumed ? priorSnapshot : undefined,
      lastAssistantHash: resumed ? priorAssistantHash : undefined,
      pendingForkDeltaStartIndex: forkedDeltaStartIndex,
      currentModel: resumed ? priorModel : forkedModel,
      currentEffort: resumed ? priorEffort : forkedEffort,
      updatedAt: Date.now(),
      tailPromise: gate,
    };
    this.#sessions.set(mapKey, state);
    return state;
  }

  #findBestForkCandidate(
    server: NormalizedAcpServerConfig,
    targetMapKey: string,
    cwd: string,
    childMessages: readonly GenerateOptions["messages"][number][],
  ): ForkCandidate | undefined {
    const seenAcpIds = new Set<string>();
    let best: ForkCandidate | undefined;

    const consider = (cand: {
      acpSessionId: string;
      prefixSnapshot?: SessionPrefixSnapshot;
      lastAssistantHash?: string;
      fromMemory: boolean;
      updatedAt: number;
      model?: string;
      reasoningEffort?: string;
    }): void => {
      if (!cand.acpSessionId || seenAcpIds.has(cand.acpSessionId) || !cand.prefixSnapshot) return;
      seenAcpIds.add(cand.acpSessionId);
      const evaluated = evaluateForkCandidate(cand.prefixSnapshot, cand.lastAssistantHash, childMessages);
      if (!evaluated.eligible || evaluated.deltaStartIndex === undefined || evaluated.matchedDurableCount === undefined) {
        return;
      }
      const next: ForkCandidate = {
        acpSessionId: cand.acpSessionId,
        deltaStartIndex: evaluated.deltaStartIndex,
        matchedDurableCount: evaluated.matchedDurableCount,
        fromMemory: cand.fromMemory,
        updatedAt: cand.updatedAt,
        model: cand.model,
        reasoningEffort: cand.reasoningEffort,
      };
      if (!best) {
        best = next;
        return;
      }
      if (next.matchedDurableCount !== best.matchedDurableCount) {
        if (next.matchedDurableCount > best.matchedDurableCount) best = next;
        return;
      }
      if (next.fromMemory !== best.fromMemory) {
        if (next.fromMemory) best = next;
        return;
      }
      if (next.updatedAt > best.updatedAt) {
        best = next;
      }
    };

    // 1. Live in-memory sessions (skip in-flight sessions to avoid forking partial turns).
    for (const [key, sess] of this.#sessions.entries()) {
      if (key === targetMapKey) continue;
      if (sess.serverId !== server.id || sess.cwd !== cwd) continue;
      if (sess.activeTurn && !sess.activeTurn.terminated) continue;
      consider({
        acpSessionId: sess.acpSessionId,
        prefixSnapshot: sess.prefixSnapshot,
        lastAssistantHash: sess.lastAssistantHash,
        fromMemory: true,
        updatedAt: sess.updatedAt,
        model: sess.currentModel,
        reasoningEffort: sess.currentEffort,
      });
    }

    // 2. Persisted on-disk sessions (when `persistSessions` is enabled).
    if (server.persistSessions && this.#sessionStore) {
      for (const [key, rec] of this.#sessionStore.entries()) {
        if (key === targetMapKey) continue;
        if (rec.serverId !== server.id || rec.cwd !== cwd) continue;
        consider({
          acpSessionId: rec.acpSessionId,
          prefixSnapshot: rec.prefixSnapshot,
          lastAssistantHash: rec.lastAssistantHash,
          fromMemory: false,
          updatedAt: rec.updatedAt,
          model: rec.model,
          reasoningEffort: rec.reasoningEffort,
        });
      }
    }

    return best;
  }

  #formatSessionFailure(err: unknown, signal?: AbortSignal): Error {
    if (err instanceof LlmError) return err;
    if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
      return LlmError.fromFailure({
        code: "ABORTED",
        message: err instanceof Error ? err.message : "ACP session setup aborted",
      });
    }
    const formatted = formatAcpError(err, { stage: "session" });
    return LlmError.fromFailure({
      code: formatted.code,
      message: formatted.message,
      ...(formatted.retryAfterMs !== undefined ? { providerRetryAfterMs: formatted.retryAfterMs } : {}),
    });
  }

  #selectMcpSpec(
    server: NormalizedAcpServerConfig,
    client: AcpProcessClient,
    owner: BridgeOwnerHandle,
  ): AcpMcpServerSpec {
    if (server.mcpTransport === "http") {
      return owner.buildHttpSpec();
    }
    if (server.mcpTransport === "stdio-bridge") {
      return owner.buildStdioBridgeSpec(this.#bridgeBinPath);
    }
    // `auto`: prefer direct loopback HTTP when advertised; otherwise fall back to stdio bridge.
    if (client.capabilities.mcpHttp) {
      return owner.buildHttpSpec();
    }
    return owner.buildStdioBridgeSpec(this.#bridgeBinPath);
  }

  async #applySelection(
    server: NormalizedAcpServerConfig,
    state: ActiveSessionState,
    modelId: string,
    reasoningEffort: string | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    const models = await this.#catalog.getModels(server, { signal }).catch(() => [] as DiscoveredAcpModel[]);
    const modelEntry = models.find((m) => m.id === modelId);

    if (modelId && state.currentModel !== modelId) {
      try {
        if (modelEntry?.modelConfigId) {
          const updated = await state.lease.client.setConfigOption(
            { sessionId: state.acpSessionId, configId: modelEntry.modelConfigId, value: modelId },
            { signal },
          );
          this.#catalog.learnFromSession(server, {
            sessionId: state.acpSessionId,
            configOptions: updated.configOptions,
            raw: {},
          });
        } else {
          await state.lease.client.setModel({ sessionId: state.acpSessionId, modelId }, { signal });
        }
        state.currentModel = modelId;
      } catch (err) {
        this.#logger?.warn?.(
          `generic-acp(${server.id}): set model "${modelId}" failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (reasoningEffort !== state.currentEffort) {
      const mapped = this.#catalog.resolveEffortValue(server, modelId, reasoningEffort);
      let appliedViaConfig = false;
      if (mapped && modelEntry?.thoughtConfigId) {
        try {
          await state.lease.client.setConfigOption(
            { sessionId: state.acpSessionId, configId: mapped.configId, value: mapped.value },
            { signal },
          );
          state.currentEffort = reasoningEffort;
          appliedViaConfig = true;
        } catch (err) {
          this.#logger?.warn?.(
            `generic-acp(${server.id}): set ${mapped.configId}="${mapped.value}" failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      // Fallback for servers that only expose effort-suffixed model IDs without a dedicated thought config option.
      if (!appliedViaConfig && reasoningEffort && modelEntry?.variantModelIds) {
        const variantId = modelEntry.variantModelIds[reasoningEffort.trim().toLowerCase()];
        if (variantId) {
          try {
            if (modelEntry.modelConfigId) {
              await state.lease.client.setConfigOption(
                { sessionId: state.acpSessionId, configId: modelEntry.modelConfigId, value: variantId },
                { signal },
              );
            } else {
              await state.lease.client.setModel({ sessionId: state.acpSessionId, modelId: variantId }, { signal });
            }
            state.currentEffort = reasoningEffort;
          } catch (err) {
            this.#logger?.warn?.(
              `generic-acp(${server.id}): fallback variant model "${variantId}" failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }
    }
  }

  #persistSessionIfEnabled(
    server: NormalizedAcpServerConfig,
    mapKey: string,
    state: ActiveSessionState,
    isEphemeral: boolean,
  ): void {
    if (isEphemeral || !server.persistSessions || !this.#sessionStore) return;
    this.#sessionStore.set(mapKey, {
      acpSessionId: state.acpSessionId,
      serverId: server.id,
      cwd: state.cwd,
      ...(state.currentModel ? { model: state.currentModel } : {}),
      ...(state.currentEffort ? { reasoningEffort: state.currentEffort } : {}),
      ...(state.prefixSnapshot ? { prefixSnapshot: state.prefixSnapshot } : {}),
      ...(state.lastAssistantHash ? { lastAssistantHash: state.lastAssistantHash } : {}),
      updatedAt: Date.now(),
    });
  }

  #resolveInputModalities(server: NormalizedAcpServerConfig): readonly ("text" | "image")[] {
    const hostCanRead = this.#canReadImages ? this.#canReadImages() : this.#readImage !== undefined;
    if (!hostCanRead) return ["text"];
    const serverSupports = this.#catalog.supportsPromptImage(server.id);
    return serverSupports === false ? ["text"] : ["text", "image"];
  }

  #toModelInfo(provider: string, server: NormalizedAcpServerConfig, model: DiscoveredAcpModel): DshLlmModelInfo {
    return {
      provider,
      id: model.id,
      name: model.name,
      inputModalities: this.#resolveInputModalities(server),
      badge: { text: "ACP", tone: "info" },
    };
  }

  async releaseConversation(sessionKey: string): Promise<void> {
    const matchingProviders: string[] = [];
    for (const [mapKey, state] of this.#sessions.entries()) {
      if (state.sessionKey === sessionKey) {
        const idx = mapKey.indexOf(":");
        if (idx > 0) matchingProviders.push(mapKey.slice(0, idx));
      }
    }
    for (const provider of matchingProviders) {
      await this.closeSession(provider, sessionKey);
    }
  }

  async closeSession(provider: string, sessionKey: string): Promise<void> {
    const mapKey = `${provider}:${sessionKey}`;
    const state = this.#sessions.get(mapKey);
    if (!state) return;
    this.#sessions.delete(mapKey);
    if (state.activeTurn && !state.activeTurn.terminated) {
      await state.activeTurn.abort("Session closed").catch(() => {});
    }
    state.bridgeOwner.dispose();
    await state.lease.release().catch(() => {});
    await this.#pool.releaseSession(state.serverId, sessionKey).catch(() => {});
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    const keys = [...this.#sessions.keys()];
    for (const key of keys) {
      const state = this.#sessions.get(key);
      if (!state) continue;
      this.#sessions.delete(key);
      if (state.activeTurn && !state.activeTurn.terminated) {
        await state.activeTurn.abort("Adapter disposed").catch(() => {});
      }
      state.bridgeOwner.dispose();
      await state.lease.release().catch(() => {});
    }
  }
}
