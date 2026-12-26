import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "../config/fs-utils.js";
import {
  AcpProcessClient,
  type AcpCapabilities,
  type AcpConfigOption,
  type AcpSessionCreated,
} from "../acp/client.js";
import { prepareCustomizationProfile } from "../acp/profiles.js";
import {
  DEFAULT_PROBE_TIMEOUT_MS,
  DEFAULT_PROBE_TTL_MS,
  type NormalizedAcpServerConfig,
} from "../config/schema.js";
import type { DshLogger, LlmReasoningEffortInfo } from "../dsh-contracts.js";

export interface DiscoveredAcpModel {
  id: string;
  name: string;
  contextWindow?: number;
  reasoningEfforts: LlmReasoningEffortInfo[];
  defaultEffort?: string;
  modelConfigId?: string;
  thoughtConfigId?: string;
  /** Raw effort-suffixed ACP model IDs folded into this base model (used as fallback if server lacks `thoughtConfigId`). */
  variantModelIds?: Record<string, string>;
}

export interface AcpCatalogServiceOptions {
  cacheFilePath?: string;
  probeTimeoutMs?: number;
  probeTtlMs?: number;
  logger?: DshLogger;
}

export interface TestServerResult {
  ok: boolean;
  capabilities?: AcpCapabilities;
  models: DiscoveredAcpModel[];
  error?: string;
  durationMs: number;
}

interface PersistedThoughtLevelEntry {
  thoughtConfigId?: string;
  defaultEffort?: string;
  efforts: LlmReasoningEffortInfo[];
}

interface PersistedModelRecord {
  id: string;
  name: string;
  contextWindow?: number;
  modelConfigId?: string;
  thoughtConfigId?: string;
  variantModelIds?: Record<string, string>;
}

interface ServerCatalogState {
  updatedAt: number;
  promptImage?: boolean;
  modelConfigId?: string;
  thoughtConfigId?: string;
  discoveredModels: PersistedModelRecord[];
  thoughtLevels: Record<string, PersistedThoughtLevelEntry>;
}

interface PersistedCacheDocument {
  version: 1;
  servers: Record<string, ServerCatalogState>;
}

const DEFAULT_THOUGHT_KEY = "*";

const EFFORT_ALIAS_PREFERENCES: Record<string, readonly string[]> = {
  minimal: ["minimal", "min", "low", "none", "off"],
  min: ["min", "minimal", "low", "none", "off"],
  off: ["off", "none", "disabled", "0", "minimal", "low"],
  none: ["none", "off", "disabled", "0"],
  low: ["low", "minimal", "min"],
  medium: ["medium", "med", "default", "normal", "balanced"],
  med: ["med", "medium", "default", "normal"],
  high: ["high", "max", "xhigh", "very_high"],
  xhigh: ["xhigh", "max", "very_high", "high"],
  max: ["max", "xhigh", "very_high", "high"],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" && reason ? reason : "Catalog probe aborted");
  err.name = "AbortError";
  return err;
}

const EFFORT_RANK: Record<string, number> = {
  off: 0,
  none: 1,
  minimal: 2,
  min: 2,
  low: 3,
  medium: 4,
  med: 4,
  high: 5,
  xhigh: 6,
  very_high: 6,
  max: 7,
  ultra: 8,
  persistent: 9,
};

const EFFORT_LABELS: Record<string, string> = {
  off: "Off",
  none: "None",
  minimal: "Minimal",
  min: "Minimal",
  low: "Low",
  medium: "Medium",
  med: "Medium",
  high: "High",
  xhigh: "XHigh",
  very_high: "Very High",
  max: "Max",
  ultra: "Ultra",
  persistent: "Persistent",
};

function isKnownEffortToken(token: string): boolean {
  return Object.prototype.hasOwnProperty.call(EFFORT_RANK, token.toLowerCase());
}

function sortEffortsAscending(efforts: readonly LlmReasoningEffortInfo[]): LlmReasoningEffortInfo[] {
  return [...efforts].sort((a, b) => {
    const ra = EFFORT_RANK[a.id.toLowerCase()] ?? 50;
    const rb = EFFORT_RANK[b.id.toLowerCase()] ?? 50;
    if (ra !== rb) return ra - rb;
    return a.id.localeCompare(b.id);
  });
}

function formatEffortLabel(id: string): string {
  const trimmed = id.trim();
  if (!trimmed) return trimmed;
  return EFFORT_LABELS[trimmed.toLowerCase()] ?? trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function stripTrailingEffortFromName(name: string, effort: string): string {
  const escaped = effort.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return name.replace(new RegExp(`\\s*[(\\[]${escaped}[)\\]]$`, "i"), "").trim() || name;
}

export interface ParsedEffortVariant {
  readonly baseId: string;
  readonly effort: string;
  readonly cleanName: string;
}

/**
 * Detect whether a raw ACP model id encodes a reasoning-effort variant, such as:
 * - `remote-magpie/codex/gpt-6.3-astra[high]` (bracketed suffix)
 * - `gemini-4-neon-high` / `claude-opus-5-5-low` (dashed/colon suffix when base id exists or display name carries `(High)`)
 */
export function parseEffortVariantModel(
  id: string,
  name: string,
  knownIds: ReadonlySet<string>,
): ParsedEffortVariant | undefined {
  const bracket = /^(.+)\[([a-zA-Z0-9_-]+)\]$/.exec(id);
  if (bracket) {
    const baseId = bracket[1]!.trim();
    const effort = bracket[2]!.trim().toLowerCase();
    if (baseId && isKnownEffortToken(effort)) {
      return { baseId, effort, cleanName: stripTrailingEffortFromName(name, effort) };
    }
  }

  const suffix = /^(.+?)[-:]([a-zA-Z0-9_]+)$/.exec(id);
  if (suffix) {
    const baseId = suffix[1]!.trim();
    const effort = suffix[2]!.trim().toLowerCase();
    if (baseId && isKnownEffortToken(effort)) {
      const nameHasEffortTag = new RegExp(`\\s*[(\\[]${effort}[)\\]]$`, "i").test(name);
      if (knownIds.has(baseId) || nameHasEffortTag) {
        return { baseId, effort, cleanName: stripTrailingEffortFromName(name, effort) };
      }
    }
  }
  return undefined;
}

/**
 * Collapse effort-suffixed model variants into their clean base models, returning:
 * - deduplicated base models (without effort suffixes in the selector)
 * - per-model sorted reasoning effort lists extracted from the folded variants
 */
export function collapseEffortVariantModels(rawModels: readonly PersistedModelRecord[]): {
  models: PersistedModelRecord[];
  perModelEfforts: Map<string, LlmReasoningEffortInfo[]>;
  aliasToBase: Map<string, { baseId: string; effort: string }>;
} {
  const knownIds = new Set(rawModels.map((m) => m.id));
  const baseById = new Map<string, PersistedModelRecord>();
  const effortsByBase = new Map<string, Map<string, LlmReasoningEffortInfo>>();
  const aliasToBase = new Map<string, { baseId: string; effort: string }>();

  // Pass 1: register non-variant base models first so their exact display names take precedence.
  for (const m of rawModels) {
    const parsed = parseEffortVariantModel(m.id, m.name, knownIds);
    if (!parsed) {
      baseById.set(m.id, {
        ...m,
        ...(m.variantModelIds ? { variantModelIds: { ...m.variantModelIds } } : {}),
      });
    }
  }

  // Pass 2: fold effort-suffixed variants into their base models and record per-model efforts.
  for (const m of rawModels) {
    const parsed = parseEffortVariantModel(m.id, m.name, knownIds);
    if (!parsed) continue;
    aliasToBase.set(m.id, { baseId: parsed.baseId, effort: parsed.effort });

    let base = baseById.get(parsed.baseId);
    if (!base) {
      base = {
        id: parsed.baseId,
        name: parsed.cleanName || parsed.baseId,
        ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
        ...(m.modelConfigId !== undefined ? { modelConfigId: m.modelConfigId } : {}),
        ...(m.thoughtConfigId !== undefined ? { thoughtConfigId: m.thoughtConfigId } : {}),
      };
      baseById.set(parsed.baseId, base);
    }
    base.variantModelIds = {
      ...(base.variantModelIds ?? {}),
      [parsed.effort]: m.id,
    };

    let effortMap = effortsByBase.get(parsed.baseId);
    if (!effortMap) {
      effortMap = new Map();
      effortsByBase.set(parsed.baseId, effortMap);
    }
    if (!effortMap.has(parsed.effort)) {
      effortMap.set(parsed.effort, {
        id: parsed.effort,
        name: formatEffortLabel(parsed.effort),
      });
    }
  }

  const perModelEfforts = new Map<string, LlmReasoningEffortInfo[]>();
  for (const [baseId, map] of effortsByBase.entries()) {
    perModelEfforts.set(baseId, sortEffortsAscending([...map.values()]));
  }

  return { models: [...baseById.values()], perModelEfforts, aliasToBase };
}

function findModelConfigOption(options: readonly AcpConfigOption[]): AcpConfigOption | undefined {
  return (
    options.find((opt) => opt.category?.toLowerCase() === "model") ??
    options.find((opt) => opt.id.toLowerCase() === "model") ??
    options.find((opt) => opt.id.toLowerCase().includes("model"))
  );
}

function findThoughtConfigOption(options: readonly AcpConfigOption[]): AcpConfigOption | undefined {
  const exactCategories = new Set(["thought_level", "reasoning_effort", "reasoning", "thinking_level"]);
  const exactIds = new Set([
    "thought_level",
    "reasoning_effort",
    "reasoning",
    "thinking_level",
    "thinking",
    "effort",
  ]);
  return (
    options.find((opt) => opt.category && exactCategories.has(opt.category.toLowerCase())) ??
    options.find((opt) => exactIds.has(opt.id.toLowerCase())) ??
    options.find((opt) => {
      const lower = opt.id.toLowerCase();
      return lower.includes("thought") || lower.includes("effort") || lower.includes("reason");
    })
  );
}

function normalizeEffortsList(raw: unknown): LlmReasoningEffortInfo[] {
  if (!Array.isArray(raw)) return [];
  const out: LlmReasoningEffortInfo[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item) || typeof item.id !== "string" || !item.id.trim()) continue;
    const id = item.id.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    const name =
      typeof item.name === "string" && item.name.trim() ? item.name.trim() : formatEffortLabel(id);
    const entry: LlmReasoningEffortInfo = { id, name };
    if (typeof item.description === "string" && item.description.trim()) {
      entry.description = item.description.trim();
    }
    out.push(entry);
  }
  return out;
}

function cloneEfforts(efforts: readonly LlmReasoningEffortInfo[]): LlmReasoningEffortInfo[] {
  return efforts.map((e) => ({
    id: e.id,
    name: e.name,
    ...(e.description !== undefined ? { description: e.description } : {}),
  }));
}

function extractFromSession(created: AcpSessionCreated): {
  models: PersistedModelRecord[];
  modelConfigId?: string;
  thoughtConfigId?: string;
  activeModelId?: string;
  thoughtEntry?: PersistedThoughtLevelEntry;
  perModelThoughts: Map<string, PersistedThoughtLevelEntry>;
} {
  const modelOpt = findModelConfigOption(created.configOptions);
  const thoughtOpt = findThoughtConfigOption(created.configOptions);
  const modelConfigId = modelOpt?.id;
  const thoughtConfigId = thoughtOpt?.id;

  const modelsById = new Map<string, PersistedModelRecord>();

  if (modelOpt?.options) {
    for (const opt of modelOpt.options) {
      const id = opt.value.trim();
      if (!id || modelsById.has(id)) continue;
      modelsById.set(id, {
        id,
        name: opt.name?.trim() || id,
        ...(modelConfigId !== undefined ? { modelConfigId } : {}),
        ...(thoughtConfigId !== undefined ? { thoughtConfigId } : {}),
      });
    }
  }

  if (created.models?.availableModels) {
    for (const m of created.models.availableModels) {
      const id = m.modelId.trim();
      if (!id) continue;
      const existing = modelsById.get(id);
      if (existing) {
        if (existing.name === existing.id && m.name?.trim()) {
          existing.name = m.name.trim();
        }
      } else {
        modelsById.set(id, {
          id,
          name: m.name?.trim() || id,
          ...(modelConfigId !== undefined ? { modelConfigId } : {}),
          ...(thoughtConfigId !== undefined ? { thoughtConfigId } : {}),
        });
      }
    }
  }

  const activeModelId = modelOpt?.currentValue?.trim() || created.models?.currentModelId?.trim();
  if (activeModelId && !modelsById.has(activeModelId)) {
    modelsById.set(activeModelId, {
      id: activeModelId,
      name: activeModelId,
      ...(modelConfigId !== undefined ? { modelConfigId } : {}),
      ...(thoughtConfigId !== undefined ? { thoughtConfigId } : {}),
    });
  }

  let thoughtEntry: PersistedThoughtLevelEntry | undefined;
  if (thoughtOpt) {
    const efforts: LlmReasoningEffortInfo[] = [];
    const seen = new Set<string>();
    for (const opt of thoughtOpt.options ?? []) {
      const id = opt.value.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      efforts.push({
        id,
        name: opt.name?.trim() || formatEffortLabel(id),
        ...(opt.description?.trim() ? { description: opt.description.trim() } : {}),
      });
    }
    const defaultEffort = thoughtOpt.currentValue?.trim() || undefined;
    if (efforts.length > 0 || defaultEffort !== undefined) {
      thoughtEntry = {
        ...(thoughtConfigId !== undefined ? { thoughtConfigId } : {}),
        ...(defaultEffort !== undefined ? { defaultEffort } : {}),
        efforts,
      };
    }
  }

  const collapsed = collapseEffortVariantModels([...modelsById.values()]);
  const activeAlias = activeModelId ? collapsed.aliasToBase.get(activeModelId) : undefined;
  const normalizedActiveModelId = activeAlias ? activeAlias.baseId : activeModelId;

  if (thoughtEntry) {
    thoughtEntry = {
      ...thoughtEntry,
      efforts: sortEffortsAscending(thoughtEntry.efforts),
      ...(thoughtEntry.defaultEffort === undefined && activeAlias ? { defaultEffort: activeAlias.effort } : {}),
    };
  }

  const perModelThoughts = new Map<string, PersistedThoughtLevelEntry>();
  for (const [baseId, variantEfforts] of collapsed.perModelEfforts.entries()) {
    const defaultForBase =
      normalizedActiveModelId === baseId
        ? (thoughtEntry?.defaultEffort ?? activeAlias?.effort)
        : undefined;
    perModelThoughts.set(baseId, {
      ...(thoughtConfigId !== undefined ? { thoughtConfigId } : {}),
      ...(defaultForBase !== undefined ? { defaultEffort: defaultForBase } : {}),
      efforts: variantEfforts,
    });
  }

  return {
    models: collapsed.models,
    modelConfigId,
    thoughtConfigId,
    activeModelId: normalizedActiveModelId,
    thoughtEntry,
    perModelThoughts,
  };
}

export class AcpCatalogService {
  readonly #cacheFilePath?: string;
  readonly #probeTimeoutMs: number;
  readonly #probeTtlMs: number;
  readonly #logger?: DshLogger;
  readonly #serverStates = new Map<string, ServerCatalogState>();
  readonly #probedAt = new Map<string, number>();
  readonly #inflightProbes = new Map<string, Promise<DiscoveredAcpModel[]>>();

  constructor(options: AcpCatalogServiceOptions = {}) {
    this.#cacheFilePath = options.cacheFilePath;
    this.#probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.#probeTtlMs = options.probeTtlMs ?? DEFAULT_PROBE_TTL_MS;
    this.#logger = options.logger;
    this.#loadCacheFromDisk();
  }

  async getModels(
    server: NormalizedAcpServerConfig,
    options?: { forceProbe?: boolean; signal?: AbortSignal },
  ): Promise<DiscoveredAcpModel[]> {
    if (options?.signal?.aborted) {
      throw createAbortError(options.signal.reason);
    }

    const lastProbed = this.#probedAt.get(server.id);
    const isFresh =
      !options?.forceProbe &&
      lastProbed !== undefined &&
      Date.now() - lastProbed < this.#probeTtlMs;

    if (isFresh) {
      return this.#buildMergedModels(server);
    }

    if (!options?.forceProbe) {
      const inflight = this.#inflightProbes.get(server.id);
      if (inflight) {
        return inflight;
      }
    }

    const probePromise = (async (): Promise<DiscoveredAcpModel[]> => {
      try {
        const { capabilities, created } = await this.#probeServerOnce(server, options?.signal);
        this.#applySessionData(server, created, capabilities);
        this.#probedAt.set(server.id, Date.now());
        this.#persistCacheToDisk();
        return this.#buildMergedModels(server);
      } catch (err) {
        if (options?.signal?.aborted) {
          throw createAbortError(options.signal.reason);
        }
        this.#logger?.warn?.(
          `ACP catalog probe failed for "${server.id}": ${err instanceof Error ? err.message : String(err)}`,
        );
        return this.#buildMergedModels(server);
      }
    })();

    this.#inflightProbes.set(server.id, probePromise);
    try {
      return await probePromise;
    } finally {
      if (this.#inflightProbes.get(server.id) === probePromise) {
        this.#inflightProbes.delete(server.id);
      }
    }
  }

  triggerBackgroundProbe(
    server: NormalizedAcpServerConfig,
    onUpdated?: (providerId: string) => void,
  ): void {
    const lastProbed = this.#probedAt.get(server.id);
    if (lastProbed !== undefined && Date.now() - lastProbed < this.#probeTtlMs) {
      return;
    }
    if (this.#inflightProbes.has(server.id)) {
      return;
    }

    const beforeFingerprint = JSON.stringify(this.#buildMergedModels(server));
    void this.getModels(server)
      .then((afterModels) => {
        const afterFingerprint = JSON.stringify(afterModels);
        if (afterFingerprint !== beforeFingerprint) {
          try {
            onUpdated?.(server.providerId);
          } catch {
            // ignore callback errors
          }
        }
      })
      .catch((err) => {
        this.#logger?.warn?.(
          `Background ACP probe failed for "${server.id}": ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  }

  async testServer(
    server: NormalizedAcpServerConfig,
    signal?: AbortSignal,
  ): Promise<TestServerResult> {
    const startedAt = Date.now();
    try {
      const { capabilities, created } = await this.#probeServerOnce(server, signal);
      this.#applySessionData(server, created, capabilities);
      this.#probedAt.set(server.id, Date.now());
      this.#persistCacheToDisk();
      const models = this.#buildMergedModels(server);
      return {
        ok: true,
        capabilities,
        models,
        durationMs: Date.now() - startedAt,
      };
    } catch (err) {
      return {
        ok: false,
        models: this.#buildMergedModels(server),
        error: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - startedAt,
      };
    }
  }

  learnFromSession(server: NormalizedAcpServerConfig, created: AcpSessionCreated): boolean {
    const fingerprintState = (state: ServerCatalogState | undefined): string => {
      if (!state) return "null";
      return JSON.stringify({
        modelConfigId: state.modelConfigId,
        thoughtConfigId: state.thoughtConfigId,
        discoveredModels: state.discoveredModels,
        thoughtLevels: state.thoughtLevels,
      });
    };
    const beforeModels = JSON.stringify(this.#buildMergedModels(server));
    const beforeState = fingerprintState(this.#serverStates.get(server.id));

    this.#applySessionData(server, created);

    const afterModels = JSON.stringify(this.#buildMergedModels(server));
    const afterState = fingerprintState(this.#serverStates.get(server.id));

    const changed = beforeModels !== afterModels || beforeState !== afterState;
    if (changed) {
      this.#persistCacheToDisk();
    }
    return changed;
  }

  resolveEffortValue(
    server: NormalizedAcpServerConfig,
    modelId: string,
    requested?: string,
  ): { configId: string; value: string } | undefined {
    if (requested === undefined) return undefined;
    const normalizedReq = requested.trim().toLowerCase();
    if (!normalizedReq) return undefined;

    const merged = this.#buildMergedModels(server);
    const model = merged.find((m) => m.id === modelId);
    const state = this.#serverStates.get(server.id);

    const modelThought = state?.thoughtLevels[modelId];
    const fallbackThought = state?.thoughtLevels[DEFAULT_THOUGHT_KEY];

    const efforts =
      model && model.reasoningEfforts.length > 0
        ? model.reasoningEfforts
        : modelThought && modelThought.efforts.length > 0
          ? modelThought.efforts
          : fallbackThought?.efforts ?? [];

    const configId =
      model?.thoughtConfigId ??
      modelThought?.thoughtConfigId ??
      fallbackThought?.thoughtConfigId ??
      state?.thoughtConfigId ??
      (efforts.length > 0 ? "thought_level" : undefined);

    if (!configId || efforts.length === 0) {
      return undefined;
    }

    const defaultEffort =
      model?.defaultEffort ?? modelThought?.defaultEffort ?? fallbackThought?.defaultEffort;

    const byLower = new Map<string, string>();
    for (const effort of efforts) {
      byLower.set(effort.id.toLowerCase(), effort.id);
    }

    if (normalizedReq === "default") {
      if (defaultEffort) {
        const matchedDefault = byLower.get(defaultEffort.toLowerCase());
        if (matchedDefault) return { configId, value: matchedDefault };
        return { configId, value: defaultEffort };
      }
      for (const candidate of ["default", "medium", "normal", "auto"]) {
        const hit = byLower.get(candidate);
        if (hit) return { configId, value: hit };
      }
      return undefined;
    }

    const direct = byLower.get(normalizedReq);
    if (direct) {
      return { configId, value: direct };
    }

    const preferences = EFFORT_ALIAS_PREFERENCES[normalizedReq];
    if (preferences) {
      for (const candidate of preferences) {
        const hit = byLower.get(candidate);
        if (hit) return { configId, value: hit };
      }
    }

    return undefined;
  }

  invalidate(serverId?: string): void {
    if (serverId !== undefined) {
      this.#probedAt.delete(serverId);
    } else {
      this.#probedAt.clear();
    }
  }

  supportsPromptImage(serverId: string): boolean | undefined {
    return this.#serverStates.get(serverId)?.promptImage;
  }

  recordCapabilities(serverId: string, capabilities: AcpCapabilities): void {
    const existing = this.#serverStates.get(serverId);
    if (existing) {
      if (existing.promptImage === capabilities.promptImage) return;
      this.#serverStates.set(serverId, { ...existing, promptImage: capabilities.promptImage, updatedAt: Date.now() });
    } else {
      this.#serverStates.set(serverId, {
        updatedAt: Date.now(),
        promptImage: capabilities.promptImage,
        discoveredModels: [],
        thoughtLevels: {},
      });
    }
    this.#persistCacheToDisk();
  }

  async #probeServerOnce(
    server: NormalizedAcpServerConfig,
    signal?: AbortSignal,
  ): Promise<{ capabilities: AcpCapabilities; created: AcpSessionCreated }> {
    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }

    const probeDir = await mkdtemp(join(tmpdir(), "dsh-acp-probe-"));
    let client: AcpProcessClient | undefined;
    const onAbort = (): void => {
      void client?.dispose();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const prepared = prepareCustomizationProfile(server);
      client = await AcpProcessClient.launch({
        command: server.command,
        args: [...server.args, ...prepared.extraArgs],
        env: { ...prepared.extraEnv, ...server.env },
        cwd: probeDir,
        initTimeoutMs: this.#probeTimeoutMs,
        cancelGraceMs: server.cancelGraceMs,
        scrubHostSecrets: server.scrubHostSecrets,
      });

      if (signal?.aborted) {
        throw createAbortError(signal.reason);
      }

      const created = await client.newSession(
        { cwd: probeDir, mcpServers: [] },
        { signal, timeoutMs: this.#probeTimeoutMs },
      );

      return {
        capabilities: client.capabilities,
        created,
      };
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (client) {
        await client.dispose().catch(() => {});
      }
      await rm(probeDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  #applySessionData(
    server: NormalizedAcpServerConfig,
    created: AcpSessionCreated,
    capabilities?: AcpCapabilities,
  ): void {
    const extracted = extractFromSession(created);
    const existing = this.#serverStates.get(server.id);

    const modelsMap = new Map<string, PersistedModelRecord>();
    if (existing) {
      for (const m of existing.discoveredModels) {
        modelsMap.set(m.id, { ...m });
      }
    }
    for (const m of extracted.models) {
      const prev = modelsMap.get(m.id);
      modelsMap.set(m.id, {
        id: m.id,
        name: m.name || prev?.name || m.id,
        ...(m.contextWindow !== undefined
          ? { contextWindow: m.contextWindow }
          : prev?.contextWindow !== undefined
            ? { contextWindow: prev.contextWindow }
            : {}),
        ...(m.modelConfigId !== undefined
          ? { modelConfigId: m.modelConfigId }
          : prev?.modelConfigId !== undefined
            ? { modelConfigId: prev.modelConfigId }
            : {}),
        ...(m.thoughtConfigId !== undefined
          ? { thoughtConfigId: m.thoughtConfigId }
          : prev?.thoughtConfigId !== undefined
            ? { thoughtConfigId: prev.thoughtConfigId }
            : {}),
        ...((m.variantModelIds || prev?.variantModelIds)
          ? { variantModelIds: { ...(prev?.variantModelIds ?? {}), ...(m.variantModelIds ?? {}) } }
          : {}),
      });
    }

    const thoughtLevels: Record<string, PersistedThoughtLevelEntry> = {};
    if (existing) {
      for (const [k, v] of Object.entries(existing.thoughtLevels)) {
        thoughtLevels[k] = {
          ...(v.thoughtConfigId !== undefined ? { thoughtConfigId: v.thoughtConfigId } : {}),
          ...(v.defaultEffort !== undefined ? { defaultEffort: v.defaultEffort } : {}),
          efforts: cloneEfforts(v.efforts),
        };
      }
    }

    // Fold any legacy effort-suffixed entries that may still exist in memory/disk cache.
    const collapsedAll = collapseEffortVariantModels([...modelsMap.values()]);
    modelsMap.clear();
    for (const m of collapsedAll.models) {
      modelsMap.set(m.id, m);
    }

    // Apply per-model efforts learned from folded variants (exact per-model capabilities).
    for (const [baseId, entry] of extracted.perModelThoughts.entries()) {
      const prev = thoughtLevels[baseId];
      thoughtLevels[baseId] = {
        ...(entry.thoughtConfigId !== undefined
          ? { thoughtConfigId: entry.thoughtConfigId }
          : prev?.thoughtConfigId !== undefined
            ? { thoughtConfigId: prev.thoughtConfigId }
            : {}),
        ...(entry.defaultEffort !== undefined
          ? { defaultEffort: entry.defaultEffort }
          : prev?.defaultEffort !== undefined
            ? { defaultEffort: prev.defaultEffort }
            : {}),
        efforts: cloneEfforts(entry.efforts),
      };
    }

    if (extracted.thoughtEntry) {
      const copied: PersistedThoughtLevelEntry = {
        ...(extracted.thoughtEntry.thoughtConfigId !== undefined
          ? { thoughtConfigId: extracted.thoughtEntry.thoughtConfigId }
          : {}),
        ...(extracted.thoughtEntry.defaultEffort !== undefined
          ? { defaultEffort: extracted.thoughtEntry.defaultEffort }
          : {}),
        efforts: cloneEfforts(extracted.thoughtEntry.efforts),
      };
      if (extracted.activeModelId) {
        thoughtLevels[extracted.activeModelId] = copied;
      }
      if (!thoughtLevels[DEFAULT_THOUGHT_KEY] || !extracted.activeModelId) {
        thoughtLevels[DEFAULT_THOUGHT_KEY] = {
          ...(copied.thoughtConfigId !== undefined ? { thoughtConfigId: copied.thoughtConfigId } : {}),
          ...(copied.defaultEffort !== undefined ? { defaultEffort: copied.defaultEffort } : {}),
          efforts: cloneEfforts(copied.efforts),
        };
      }
    }

    const nextState: ServerCatalogState = {
      updatedAt: Date.now(),
      ...(capabilities !== undefined
        ? { promptImage: capabilities.promptImage }
        : existing?.promptImage !== undefined
          ? { promptImage: existing.promptImage }
          : {}),
      ...(extracted.modelConfigId !== undefined
        ? { modelConfigId: extracted.modelConfigId }
        : existing?.modelConfigId !== undefined
          ? { modelConfigId: existing.modelConfigId }
          : {}),
      ...(extracted.thoughtConfigId !== undefined
        ? { thoughtConfigId: extracted.thoughtConfigId }
        : existing?.thoughtConfigId !== undefined
          ? { thoughtConfigId: existing.thoughtConfigId }
          : {}),
      discoveredModels: [...modelsMap.values()],
      thoughtLevels,
    };

    this.#serverStates.set(server.id, nextState);
  }

  #buildMergedModels(server: NormalizedAcpServerConfig): DiscoveredAcpModel[] {
    const state = this.#serverStates.get(server.id);
    const staticById = new Map(server.models.map((m) => [m.id, m] as const));
    const merged = new Map<string, DiscoveredAcpModel>();

    const resolveThoughtForModel = (
      modelId: string,
      staticEfforts?: readonly string[],
      modelThoughtConfigId?: string,
    ): {
      reasoningEfforts: LlmReasoningEffortInfo[];
      defaultEffort?: string;
      thoughtConfigId?: string;
    } => {
      const specific = state?.thoughtLevels[modelId];
      if (specific && specific.efforts.length > 0) {
        return {
          reasoningEfforts: cloneEfforts(specific.efforts),
          defaultEffort: specific.defaultEffort,
          thoughtConfigId: specific.thoughtConfigId ?? modelThoughtConfigId ?? state?.thoughtConfigId,
        };
      }

      if (staticEfforts && staticEfforts.length > 0) {
        return {
          reasoningEfforts: staticEfforts.map((id) => ({ id, name: formatEffortLabel(id) })),
          defaultEffort: specific?.defaultEffort ?? state?.thoughtLevels[DEFAULT_THOUGHT_KEY]?.defaultEffort,
          thoughtConfigId: modelThoughtConfigId ?? state?.thoughtConfigId,
        };
      }

      const fallback = state?.thoughtLevels[DEFAULT_THOUGHT_KEY];
      if (fallback && fallback.efforts.length > 0) {
        return {
          reasoningEfforts: cloneEfforts(fallback.efforts),
          defaultEffort: fallback.defaultEffort,
          thoughtConfigId: fallback.thoughtConfigId ?? modelThoughtConfigId ?? state?.thoughtConfigId,
        };
      }

      return {
        reasoningEfforts: [],
        defaultEffort: specific?.defaultEffort,
        thoughtConfigId: modelThoughtConfigId ?? state?.thoughtConfigId,
      };
    };

    for (const discovered of state?.discoveredModels ?? []) {
      const staticEntry = staticById.get(discovered.id);
      const thought = resolveThoughtForModel(
        discovered.id,
        staticEntry?.reasoningEfforts,
        discovered.thoughtConfigId,
      );
      const contextWindow = discovered.contextWindow ?? staticEntry?.contextWindow;
      const modelConfigId = discovered.modelConfigId ?? state?.modelConfigId;
      merged.set(discovered.id, {
        id: discovered.id,
        name: staticEntry?.name?.trim() || discovered.name || discovered.id,
        ...(discovered.variantModelIds ? { variantModelIds: { ...discovered.variantModelIds } } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        reasoningEfforts: thought.reasoningEfforts,
        ...(thought.defaultEffort !== undefined ? { defaultEffort: thought.defaultEffort } : {}),
        ...(modelConfigId !== undefined ? { modelConfigId } : {}),
        ...(thought.thoughtConfigId !== undefined ? { thoughtConfigId: thought.thoughtConfigId } : {}),
      });
    }

    for (const staticEntry of server.models) {
      if (merged.has(staticEntry.id)) continue;
      const thought = resolveThoughtForModel(staticEntry.id, staticEntry.reasoningEfforts, undefined);
      const modelConfigId = state?.modelConfigId;
      merged.set(staticEntry.id, {
        id: staticEntry.id,
        name: staticEntry.name?.trim() || staticEntry.id,
        ...(staticEntry.contextWindow !== undefined ? { contextWindow: staticEntry.contextWindow } : {}),
        reasoningEfforts: thought.reasoningEfforts,
        ...(thought.defaultEffort !== undefined ? { defaultEffort: thought.defaultEffort } : {}),
        ...(modelConfigId !== undefined ? { modelConfigId } : {}),
        ...(thought.thoughtConfigId !== undefined ? { thoughtConfigId: thought.thoughtConfigId } : {}),
      });
    }

    return [...merged.values()];
  }

  #loadCacheFromDisk(): void {
    if (!this.#cacheFilePath || !existsSync(this.#cacheFilePath)) return;
    try {
      const raw = readFileSync(this.#cacheFilePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || !isRecord(parsed.servers)) return;

      for (const [serverId, rawState] of Object.entries(parsed.servers)) {
        if (!isRecord(rawState)) continue;
        const discoveredModels: PersistedModelRecord[] = [];
        if (Array.isArray(rawState.discoveredModels)) {
          for (const item of rawState.discoveredModels) {
            if (!isRecord(item) || typeof item.id !== "string" || !item.id.trim()) continue;
            const entry: PersistedModelRecord = {
              id: item.id.trim(),
              name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : item.id.trim(),
            };
            if (typeof item.contextWindow === "number" && Number.isFinite(item.contextWindow)) {
              entry.contextWindow = item.contextWindow;
            }
            if (typeof item.modelConfigId === "string" && item.modelConfigId) {
              entry.modelConfigId = item.modelConfigId;
            }
            if (typeof item.thoughtConfigId === "string" && item.thoughtConfigId) {
              entry.thoughtConfigId = item.thoughtConfigId;
            }
            discoveredModels.push(entry);
          }
        }

        const thoughtLevels: Record<string, PersistedThoughtLevelEntry> = {};
        if (isRecord(rawState.thoughtLevels)) {
          for (const [modelKey, rawThought] of Object.entries(rawState.thoughtLevels)) {
            if (!isRecord(rawThought)) continue;
            const efforts = normalizeEffortsList(rawThought.efforts);
            const defaultEffort =
              typeof rawThought.defaultEffort === "string" && rawThought.defaultEffort
                ? rawThought.defaultEffort
                : undefined;
            const thoughtConfigId =
              typeof rawThought.thoughtConfigId === "string" && rawThought.thoughtConfigId
                ? rawThought.thoughtConfigId
                : undefined;
            if (efforts.length > 0 || defaultEffort !== undefined) {
              thoughtLevels[modelKey] = {
                ...(thoughtConfigId !== undefined ? { thoughtConfigId } : {}),
                ...(defaultEffort !== undefined ? { defaultEffort } : {}),
                efforts,
              };
            }
          }
        }

        const state: ServerCatalogState = {
          updatedAt:
            typeof rawState.updatedAt === "number" && Number.isFinite(rawState.updatedAt)
              ? rawState.updatedAt
              : 0,
          ...(typeof rawState.modelConfigId === "string" && rawState.modelConfigId
            ? { modelConfigId: rawState.modelConfigId }
            : {}),
          ...(typeof rawState.thoughtConfigId === "string" && rawState.thoughtConfigId
            ? { thoughtConfigId: rawState.thoughtConfigId }
            : {}),
          discoveredModels,
          thoughtLevels,
        };
        this.#serverStates.set(serverId, state);
      }
    } catch (err) {
      this.#logger?.warn?.(
        `Failed to load ACP catalog cache (${this.#cacheFilePath}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  #persistCacheToDisk(): void {
    if (!this.#cacheFilePath) return;
    const doc: PersistedCacheDocument = {
      version: 1,
      servers: Object.fromEntries(this.#serverStates.entries()),
    };
    try {
      writeFileAtomic(this.#cacheFilePath, JSON.stringify(doc, null, 2) + "\n", {
        mode: 0o600,
        dirMode: 0o700,
        tmpPrefix: ".generic-acp-catalog",
      });
    } catch (err) {
      this.#logger?.warn?.(
        `Failed to persist ACP catalog cache (${this.#cacheFilePath}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
