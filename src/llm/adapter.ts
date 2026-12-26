import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import type { AcpMcpServerSpec, AcpProcessClient } from "../acp/client.js";
import { AcpProcessPool, type PooledClientLease } from "../acp/process-pool.js";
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
import type { DshLogger, GenerateOptions, StreamChunk } from "../dsh-contracts.js";
import {
  buildDeltaPrompt,
  buildFullPrompt,
  extractTrailingToolBatch,
  formatToolResultPayload,
} from "./transcript.js";
import {
  capturePrefixSnapshot,
  decideSessionReuse,
  detectUpstreamCompactionCliff,
  type SessionPrefixSnapshot,
  type UpstreamCompactionAlert,
} from "./session-reuse.js";
import { AcpPromptTurn } from "./turn-runner.js";

interface ActiveSessionState {
  readonly serverId: string;
  readonly sessionKey: string;
  lease: PooledClientLease;
  acpSessionId: string;
  bridgeOwner: BridgeOwnerHandle;
  activeTurn?: AcpPromptTurn;
  prefixSnapshot?: SessionPrefixSnapshot;
  lastInputTokens?: number;
  currentModel?: string;
  currentEffort?: string;
  tailPromise: Promise<void>;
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
      .map((m) => this.#toModelInfo(provider, m));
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
    if (hit) {
      // Per DSH 0.4.0-alpha.1 spec, exact-route resolution omits `badge` and uses `context.contextWindow`.
      return {
        provider,
        id: hit.id,
        name: hit.name,
        inputModalities: ["text"],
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
      inputModalities: ["text"],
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
      let state = await this.#ensureSessionState(server, mapKey, sessionKey, options, gate, false);
      state.bridgeOwner.updateTools(options.tools ?? []);

      // 1. Check if this request is a tool-result continuation for an active parked turn.
      if (state.activeTurn && !state.activeTurn.terminated && !state.activeTurn.promptSettled) {
        const parkedIds = new Set(state.activeTurn.parkedCallIds);
        const batch = extractTrailingToolBatch(options.messages);
        const matched = batch.toolResults.filter((m) => m.toolCallId && parkedIds.has(m.toolCallId));
        if (parkedIds.size > 0 && matched.length === parkedIds.size) {
          const resolutions = matched.map((m, idx) => {
            const extra = idx === matched.length - 1 ? batch.trailingHostMessages : [];
            const payload = formatToolResultPayload(m, extra);
            return { callId: m.toolCallId!, content: payload.content, isError: payload.isError };
          });
          state.prefixSnapshot = capturePrefixSnapshot(options.messages);
          yield* this.#observeTurnStream(server, state, true, state.activeTurn.resumeAfterTools(resolutions, options.signal));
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
      if (state.prefixSnapshot) {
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
          state = await this.#ensureSessionState(server, mapKey, sessionKey, options, gate, true);
          state.bridgeOwner.updateTools(options.tools ?? []);
        }
      }

      // 3. Apply model & reasoningEffort selection if changed.
      await this.#applySelection(server, state, options.model, options.reasoningEffort, options.signal);

      // 4. Build full or incremental delta prompt.
      const promptBlocks =
        wasWarmReuse && deltaStartIndex !== undefined && deltaStartIndex < options.messages.length
          ? buildDeltaPrompt(options.messages.slice(deltaStartIndex))
          : buildFullPrompt({
              system: options.system,
              messages: options.messages,
              tools: options.tools,
              mcpServerName: state.bridgeOwner.serverName,
              includeToolSignatures: server.includeToolSignatures,
              policyPrompt: server.policyPrompt,
              allowedNativeTools: server.allowedNativeTools,
            });
      state.prefixSnapshot = capturePrefixSnapshot(options.messages);

      // 5. Run streaming ACP turn and watch usage waterline.
      const turn = new AcpPromptTurn({
        client: state.lease.client,
        sessionId: state.acpSessionId,
        bridgeOwner: state.bridgeOwner,
        promptTimeoutMs: server.promptTimeoutMs,
        cancelGraceMs: server.cancelGraceMs,
        allowedNativeTools: server.allowedNativeTools,
        nativeRefusalLimit: server.nativeRefusalLimit,
      });
      state.activeTurn = turn;
      yield* this.#observeTurnStream(server, state, wasWarmReuse, turn.start(promptBlocks, options.signal));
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
    state: ActiveSessionState,
    wasWarmReuse: boolean,
    stream: AsyncIterable<StreamChunk>,
  ): AsyncIterable<StreamChunk> {
    for await (const chunk of stream) {
      if (chunk.type === "usage") {
        const currentInput = chunk.usage.inputTokens;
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
  ): Promise<ActiveSessionState> {
    const current = this.#sessions.get(mapKey);
    if (!forceReset && current && !current.lease.client.closed) {
      return current;
    }

    // Only attempt session/resume or session/load when recovering a recycled process, NEVER on forceReset.
    const priorAcpSessionId = forceReset ? undefined : current?.acpSessionId;
    const priorSnapshot = forceReset ? undefined : current?.prefixSnapshot;
    if (current) {
      if (current.activeTurn && !current.activeTurn.terminated) {
        await current.activeTurn.abort("Resetting ACP session").catch(() => {});
      }
      current.bridgeOwner.dispose();
      await current.lease.release().catch(() => {});
      if (forceReset && server.multiplex === "per-session") {
        await this.#pool.releaseSession(server.id, sessionKey).catch(() => {});
      }
      this.#sessions.delete(mapKey);
    }

    const bridgeOwner = this.#bridge.createOwner({
      serverName: `dsh-tools-${server.id}`,
      tools: options.tools ?? [],
    });

    const secretEnv = server.multiplex === "per-session" ? bridgeOwner.buildEnvSecretVars() : undefined;
    const lease = await this.#pool.acquire(server, {
      sessionKey,
      cwd: server.cwd ?? this.#defaultCwd,
      env: secretEnv,
      signal: options.signal,
    });

    const mcpSpec = this.#selectMcpSpec(server, lease.client, bridgeOwner);
    const cwd = server.cwd ?? this.#defaultCwd;

    let created;
    let resumed = false;
    if (priorAcpSessionId && lease.client.capabilities.resumeSession) {
      try {
        created = await lease.client.resumeSession(
          { sessionId: priorAcpSessionId, cwd, mcpServers: [mcpSpec] },
          { signal: options.signal },
        );
        resumed = true;
      } catch {
        created = undefined;
      }
    } else if (priorAcpSessionId && lease.client.capabilities.loadSession) {
      try {
        created = await lease.client.loadSession(
          { sessionId: priorAcpSessionId, cwd, mcpServers: [mcpSpec] },
          { signal: options.signal },
        );
        resumed = true;
      } catch {
        created = undefined;
      }
    }

    if (!created) {
      created = await lease.client.newSession(
        { cwd, mcpServers: [mcpSpec] },
        { signal: options.signal },
      );
    }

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

    const state: ActiveSessionState = {
      serverId: server.id,
      sessionKey,
      lease,
      acpSessionId: created.sessionId,
      bridgeOwner,
      prefixSnapshot: resumed ? priorSnapshot : undefined,
      tailPromise: gate,
    };
    this.#sessions.set(mapKey, state);
    return state;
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
      // Note: in `per-session` mode, secrets ride in the subprocess env (never mcpServers.env).
      // In `shared` mode, each session has a distinct owner URL/token, so if HTTP is disabled
      // we pass bridge env vars scoped to this bridge invocation.
      if (server.multiplex === "shared") {
        const base = owner.buildStdioBridgeSpec(this.#bridgeBinPath);
        const vars = owner.buildEnvSecretVars();
        return {
          ...base,
          env: Object.entries(vars).map(([name, value]) => ({ name, value })),
        };
      }
      return owner.buildStdioBridgeSpec(this.#bridgeBinPath);
    }
    // `auto`: prefer direct loopback HTTP when advertised; otherwise fall back to stdio bridge.
    if (client.capabilities.mcpHttp) {
      return owner.buildHttpSpec();
    }
    if (server.multiplex === "shared") {
      const base = owner.buildStdioBridgeSpec(this.#bridgeBinPath);
      const vars = owner.buildEnvSecretVars();
      return {
        ...base,
        env: Object.entries(vars).map(([name, value]) => ({ name, value })),
      };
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

  #toModelInfo(provider: string, model: DiscoveredAcpModel): DshLlmModelInfo {
    return {
      provider,
      id: model.id,
      name: model.name,
      inputModalities: ["text"],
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
