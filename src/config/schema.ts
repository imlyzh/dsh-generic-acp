import z from "@deepseek-ai/schemastery";

export type MultiplexMode = "per-session";
export type McpTransportMode = "auto" | "http" | "stdio-bridge";
export type NativePermissionMode = "reject" | "auto";
export type CustomizationProfile = "none" | "agy-minimal" | "codex-isolated";

export interface StaticModelEntry {
  id: string;
  name?: string;
  contextWindow?: number;
  reasoningEfforts?: string[];
}

export interface AcpServerConfig {
  /** Unique identifier, also used as provider id (`acp.<id>` or exact id if prefixed). */
  id: string;
  /** Human-readable display label in DSH model selector. */
  label: string;
  /** Executable command to spawn the ACP v1 stdio server (e.g. `my-agent-acp`, `/usr/local/bin/my-agent`). */
  command: string;
  /** CLI arguments passed to the ACP server. */
  args: string[];
  /** Extra environment variables layered onto the spawned ACP subprocess. */
  env: Record<string, string>;
  /** Optional provider route id override; defaults to `acp.${id}`. */
  providerId?: string;
  /** Optional working directory override for catalog probing / shared process launch. */
  cwd?: string;
  /** Process isolation mode (always `per-session`; legacy `shared` values are normalized to `per-session`). */
  multiplex?: MultiplexMode | "shared";
  /** MCP bridge transport: `auto` prefers HTTP if advertised, `stdio-bridge` avoids secret persistence (recommended for agy). */
  mcpTransport: McpTransportMode;
  /** Expose this ACP server as a symmetric `ctx.llm` provider (can be used as Lead OR spawn Subagent). */
  exposeAsLlm: boolean;
  /** Expose this ACP server as a native one-shot `ctx.subagents` provider (`acp-${id}`). */
  exposeAsNativeSubagent: boolean;
  /** Permission policy when invoked through the native one-shot subagent bypass. */
  nativePermission: NativePermissionMode;
  /** Optional static fallback/seed models if dynamic ACP `configOptions` probing yields none. */
  models?: StaticModelEntry[];
  /**
   * Optional default context window (tokens) advertised to DSH for dynamically discovered models
   * that do not disclose one. Set slightly below the external ACP hard cap (e.g. 85-90%) so DSH
   * retains single compaction authority and triggers clean ACP session resets before upstream auto-compact.
   */
  defaultContextWindow?: number;
  /** Model IDs hidden from DSH model selectors for this ACP server (filtering). */
  hiddenModels?: string[];
  /** Optional CLI customization profile (`none` | `agy-minimal` | `codex-isolated`). Defaults to `none`. */
  customizationProfile?: CustomizationProfile;
  /** Inject concise `<dsh-tool-signatures>` parameter contracts in first-turn prompts (default true). */
  includeToolSignatures?: boolean;
  /** Optional extra policy instructions appended inside `<dsh-acp-policy>`. */
  policyPrompt?: string;
  /** Explicit allowlist of external native tool names permitted on the `ctx.llm` path (default empty = deny all). */
  allowedNativeTools?: string[];
  /** Abort a turn if the external ACP tries to call denied native tools this many times (default 3; 0 disables). */
  nativeRefusalLimit?: number;
  /** Strip DSH host credential environment variables before spawning the external ACP process (default true). */
  scrubHostSecrets?: boolean;
  /** Optional: sanitize MCP tool JSON Schemas (inline $ref, strip decorative keys, RE2-safe patterns). Default false. */
  sanitizeToolSchemas?: boolean;
  /** Enable path-guarded native image generation only under `agy-minimal`. Default false. */
  enableNativeImageGeneration?: boolean;
  /** Optional: persist ACP session mappings to disk for cross-restart resume/load. Default false. */
  persistSessions?: boolean;
  /** Disable this entry without deleting it from config. */
  enabled?: boolean;
  /** Per-turn prompt timeout in milliseconds (default 600_000). */
  promptTimeoutMs?: number;
  /** Graceful cancel timeout before SIGKILL fallback in milliseconds (default 10_000). */
  cancelGraceMs?: number;
  /** Idle process recycle timeout in milliseconds when server supports resume/load (default 300_000; 0 disables). */
  idleRecycleMs?: number;
}

export interface GenericAcpPluginConfig {
  /** Optional external JSON config file path (eta-style strict fail-closed store). Defaults to `~/.dsh/generic-acp.json`. */
  configFilePath?: string;
  /** Optional persistent thought-level / catalog cache path. Defaults to `~/.dsh/generic-acp-catalog-cache.json`. */
  cacheFilePath?: string;
  /** Optional persistent cross-restart session store path. Defaults to `~/.dsh/generic-acp-sessions.json`. */
  sessionStorePath?: string;
  /** Inline Cordis-configured ACP servers merged with configFilePath (inline entries cannot duplicate file ids). */
  servers?: Partial<AcpServerConfig>[];
  /** Default catalog probe timeout per RPC step in ms (default 20_000). */
  probeTimeoutMs?: number;
  /** Catalog probe cache TTL in ms (default 300_000). */
  probeTtlMs?: number;
}

export interface NormalizedAcpServerConfig extends AcpServerConfig {
  providerId: string;
  multiplex: MultiplexMode;
  enabled: boolean;
  promptTimeoutMs: number;
  cancelGraceMs: number;
  idleRecycleMs: number;
  models: StaticModelEntry[];
  hiddenModels: string[];
  customizationProfile: CustomizationProfile;
  includeToolSignatures: boolean;
  allowedNativeTools: string[];
  nativeRefusalLimit: number;
  scrubHostSecrets: boolean;
  sanitizeToolSchemas: boolean;
  enableNativeImageGeneration: boolean;
  persistSessions: boolean;
}

export const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export const DEFAULT_PROMPT_TIMEOUT_MS = 600_000;
export const DEFAULT_CANCEL_GRACE_MS = 10_000;
export const DEFAULT_IDLE_RECYCLE_MS = 300_000;
export const DEFAULT_PROBE_TIMEOUT_MS = 20_000;
export const DEFAULT_PROBE_TTL_MS = 300_000;
export const DEFAULT_NATIVE_REFUSAL_LIMIT = 3;

export class AcpConfigError extends Error {
  readonly code: string;
  readonly filePath?: string;
  readonly issues: readonly string[];

  constructor(message: string, code: string, issues: string[] = [], filePath?: string) {
    super(message);
    this.name = "AcpConfigError";
    this.code = code;
    this.issues = Object.freeze([...issues]);
    this.filePath = filePath;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validatePositiveInt(value: unknown, field: string, allowZero: boolean, issues: string[], prefix: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    issues.push(`${prefix}.${field} must be a finite integer`);
    return undefined;
  }
  if (allowZero ? value < 0 : value <= 0) {
    issues.push(`${prefix}.${field} must be ${allowZero ? ">= 0" : "> 0"}`);
    return undefined;
  }
  return value;
}

/**
 * Strictly validate and normalize one raw ACP server entry.
 * Collects every violation rather than silently skipping bad fields.
 */
export function validateServerEntry(raw: unknown, index: number, issues: string[]): NormalizedAcpServerConfig | undefined {
  const prefix = `servers[${index}]`;
  if (!isRecord(raw)) {
    issues.push(`${prefix} must be an object`);
    return undefined;
  }

  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id || !ID_PATTERN.test(id)) {
    issues.push(`${prefix}.id must match ${ID_PATTERN.source}`);
  }

  const label = typeof raw.label === "string" ? raw.label.trim() : "";
  if (!label) {
    issues.push(`${prefix}.label must be a non-empty string`);
  }

  const command = typeof raw.command === "string" ? raw.command.trim() : "";
  if (!command) {
    issues.push(`${prefix}.command must be a non-empty string`);
  }

  let args: string[] = [];
  if (raw.args !== undefined) {
    if (!Array.isArray(raw.args) || !raw.args.every((item) => typeof item === "string")) {
      issues.push(`${prefix}.args must be an array of strings`);
    } else {
      args = [...raw.args];
    }
  }

  const env: Record<string, string> = {};
  if (raw.env !== undefined) {
    if (!isRecord(raw.env)) {
      issues.push(`${prefix}.env must be a string-to-string object`);
    } else {
      for (const [k, v] of Object.entries(raw.env)) {
        if (typeof v !== "string") {
          issues.push(`${prefix}.env.${k} must be a string`);
        } else {
          env[k] = v;
        }
      }
    }
  }

  const multiplexRaw = raw.multiplex ?? "per-session";
  if (multiplexRaw !== "shared" && multiplexRaw !== "per-session") {
    issues.push(`${prefix}.multiplex must be "per-session"`);
  }

  const mcpTransportRaw = raw.mcpTransport ?? "auto";
  if (mcpTransportRaw !== "auto" && mcpTransportRaw !== "http" && mcpTransportRaw !== "stdio-bridge") {
    issues.push(`${prefix}.mcpTransport must be "auto", "http", or "stdio-bridge"`);
  }

  const exposeAsLlm = raw.exposeAsLlm ?? true;
  if (typeof exposeAsLlm !== "boolean") {
    issues.push(`${prefix}.exposeAsLlm must be a boolean`);
  }

  const exposeAsNativeSubagent = raw.exposeAsNativeSubagent ?? false;
  if (typeof exposeAsNativeSubagent !== "boolean") {
    issues.push(`${prefix}.exposeAsNativeSubagent must be a boolean`);
  }

  const nativePermissionRaw = raw.nativePermission ?? "reject";
  if (nativePermissionRaw !== "reject" && nativePermissionRaw !== "auto") {
    issues.push(`${prefix}.nativePermission must be "reject" or "auto"`);
  }

  const enabled = raw.enabled ?? true;
  if (typeof enabled !== "boolean") {
    issues.push(`${prefix}.enabled must be a boolean`);
  }

  let providerId = id ? (id.startsWith("acp.") ? id : `acp.${id}`) : "";
  if (raw.providerId !== undefined) {
    if (typeof raw.providerId !== "string" || !ID_PATTERN.test(raw.providerId.trim())) {
      issues.push(`${prefix}.providerId must match ${ID_PATTERN.source}`);
    } else {
      providerId = raw.providerId.trim();
    }
  }

  let cwd: string | undefined;
  if (raw.cwd !== undefined) {
    if (typeof raw.cwd !== "string" || !raw.cwd.trim()) {
      issues.push(`${prefix}.cwd must be a non-empty string when provided`);
    } else {
      cwd = raw.cwd.trim();
    }
  }

  const models: StaticModelEntry[] = [];
  if (raw.models !== undefined) {
    if (!Array.isArray(raw.models)) {
      issues.push(`${prefix}.models must be an array`);
    } else {
      const seenModels = new Set<string>();
      for (let i = 0; i < raw.models.length; i++) {
        const entry = raw.models[i];
        if (!isRecord(entry) || typeof entry.id !== "string" || !entry.id.trim()) {
          issues.push(`${prefix}.models[${i}].id must be a non-empty string`);
          continue;
        }
        const modelId = entry.id.trim();
        if (seenModels.has(modelId)) {
          issues.push(`${prefix}.models[${i}].id duplicate model "${modelId}"`);
          continue;
        }
        seenModels.add(modelId);
        const name = entry.name !== undefined ? String(entry.name) : undefined;
        const contextWindow = validatePositiveInt(entry.contextWindow, `models[${i}].contextWindow`, false, issues, prefix);
        let reasoningEfforts: string[] | undefined;
        if (entry.reasoningEfforts !== undefined) {
          if (!Array.isArray(entry.reasoningEfforts) || !entry.reasoningEfforts.every((e) => typeof e === "string" && e.trim().length > 0)) {
            issues.push(`${prefix}.models[${i}].reasoningEfforts must be a non-empty string array`);
          } else {
            reasoningEfforts = entry.reasoningEfforts.map((e) => e.trim());
          }
        }
        models.push({ id: modelId, name, contextWindow, reasoningEfforts });
      }
    }
  }

  const hiddenModels: string[] = [];
  if (raw.hiddenModels !== undefined) {
    if (!Array.isArray(raw.hiddenModels) || !raw.hiddenModels.every((item) => typeof item === "string")) {
      issues.push(`${prefix}.hiddenModels must be an array of strings`);
    } else {
      const seenHidden = new Set<string>();
      for (const item of raw.hiddenModels) {
        const trimmed = item.trim();
        if (trimmed && !seenHidden.has(trimmed)) {
          seenHidden.add(trimmed);
          hiddenModels.push(trimmed);
        }
      }
    }
  }

  const customizationProfileRaw = raw.customizationProfile ?? "none";
  if (
    customizationProfileRaw !== "none" &&
    customizationProfileRaw !== "agy-minimal" &&
    customizationProfileRaw !== "codex-isolated"
  ) {
    issues.push(`${prefix}.customizationProfile must be "none", "agy-minimal", or "codex-isolated"`);
  }

  const includeToolSignatures = raw.includeToolSignatures ?? true;
  if (typeof includeToolSignatures !== "boolean") {
    issues.push(`${prefix}.includeToolSignatures must be a boolean`);
  }

  let policyPrompt: string | undefined;
  if (raw.policyPrompt !== undefined) {
    if (typeof raw.policyPrompt !== "string") {
      issues.push(`${prefix}.policyPrompt must be a string`);
    } else if (raw.policyPrompt.trim().length > 0) {
      policyPrompt = raw.policyPrompt.trim();
    }
  }

  const allowedNativeTools: string[] = [];
  if (raw.allowedNativeTools !== undefined) {
    if (!Array.isArray(raw.allowedNativeTools) || !raw.allowedNativeTools.every((item) => typeof item === "string")) {
      issues.push(`${prefix}.allowedNativeTools must be an array of strings`);
    } else {
      const seenAllowed = new Set<string>();
      for (const item of raw.allowedNativeTools) {
        const trimmed = item.trim();
        if (trimmed && !seenAllowed.has(trimmed.toLowerCase())) {
          seenAllowed.add(trimmed.toLowerCase());
          allowedNativeTools.push(trimmed);
        }
      }
    }
  }

  const nativeRefusalLimit =
    validatePositiveInt(raw.nativeRefusalLimit, "nativeRefusalLimit", true, issues, prefix) ??
    DEFAULT_NATIVE_REFUSAL_LIMIT;

  const scrubHostSecrets = raw.scrubHostSecrets ?? true;
  if (typeof scrubHostSecrets !== "boolean") {
    issues.push(`${prefix}.scrubHostSecrets must be a boolean`);
  }

  const sanitizeToolSchemas = raw.sanitizeToolSchemas ?? false;
  if (typeof sanitizeToolSchemas !== "boolean") {
    issues.push(`${prefix}.sanitizeToolSchemas must be a boolean`);
  }

  const { enableNativeImageGeneration = false } = raw;
  if (typeof enableNativeImageGeneration !== "boolean") {
    issues.push(`${prefix}.enableNativeImageGeneration must be a boolean`);
  }

  const persistSessions = raw.persistSessions ?? false;
  if (typeof persistSessions !== "boolean") {
    issues.push(`${prefix}.persistSessions must be a boolean`);
  }

  const defaultContextWindow = validatePositiveInt(raw.defaultContextWindow, "defaultContextWindow", false, issues, prefix);
  const promptTimeoutMs = validatePositiveInt(raw.promptTimeoutMs, "promptTimeoutMs", false, issues, prefix) ?? DEFAULT_PROMPT_TIMEOUT_MS;
  const cancelGraceMs = validatePositiveInt(raw.cancelGraceMs, "cancelGraceMs", false, issues, prefix) ?? DEFAULT_CANCEL_GRACE_MS;
  const idleRecycleMs = validatePositiveInt(raw.idleRecycleMs, "idleRecycleMs", true, issues, prefix) ?? DEFAULT_IDLE_RECYCLE_MS;

  if (issues.length > 0) return undefined;

  return {
    id,
    label,
    command,
    args,
    env,
    providerId,
    cwd,
    // Always isolate one subprocess per DSH session (legacy "shared" normalized to "per-session").
    multiplex: "per-session",
    mcpTransport: mcpTransportRaw as McpTransportMode,
    exposeAsLlm: exposeAsLlm as boolean,
    exposeAsNativeSubagent: exposeAsNativeSubagent as boolean,
    nativePermission: nativePermissionRaw as NativePermissionMode,
    enabled: enabled as boolean,
    models,
    hiddenModels,
    customizationProfile: customizationProfileRaw as CustomizationProfile,
    includeToolSignatures: includeToolSignatures as boolean,
    ...(policyPrompt !== undefined ? { policyPrompt } : {}),
    allowedNativeTools,
    nativeRefusalLimit,
    scrubHostSecrets: scrubHostSecrets as boolean,
    sanitizeToolSchemas: sanitizeToolSchemas as boolean,
    enableNativeImageGeneration: enableNativeImageGeneration as boolean,
    persistSessions: persistSessions as boolean,
    defaultContextWindow,
    promptTimeoutMs,
    cancelGraceMs,
    idleRecycleMs,
  };
}

/**
 * Validate a whole list of server configs atomically (fail-closed on any bad entry or duplicate id/providerId).
 */
export function validateServerList(rawList: unknown, filePath?: string): NormalizedAcpServerConfig[] {
  if (!Array.isArray(rawList)) {
    throw new AcpConfigError("ACP server configuration must contain a `servers` array", "INVALID_SCHEMA", ["servers must be an array"], filePath);
  }
  const issues: string[] = [];
  const result: NormalizedAcpServerConfig[] = [];
  const seenIds = new Set<string>();
  const seenProviders = new Set<string>();

  for (let i = 0; i < rawList.length; i++) {
    const entryIssues: string[] = [];
    const normalized = validateServerEntry(rawList[i], i, entryIssues);
    if (entryIssues.length > 0 || !normalized) {
      issues.push(...entryIssues);
      continue;
    }
    if (seenIds.has(normalized.id)) {
      issues.push(`servers[${i}].id duplicate server id "${normalized.id}"`);
      continue;
    }
    seenIds.add(normalized.id);
    if (normalized.exposeAsLlm && seenProviders.has(normalized.providerId)) {
      issues.push(`servers[${i}].providerId duplicate LLM provider id "${normalized.providerId}"`);
      continue;
    }
    if (normalized.exposeAsLlm) seenProviders.add(normalized.providerId);
    result.push(normalized);
  }

  if (issues.length > 0) {
    throw new AcpConfigError(
      `Invalid ACP configuration${filePath ? ` (${filePath})` : ""}: ${issues.join("; ")}`,
      "INVALID_CONFIG",
      issues,
      filePath,
    );
  }
  return result;
}

export const ServerConfigSchema: z<Partial<AcpServerConfig>> = z.object({
  id: z.string().required(),
  label: z.string().required(),
  command: z.string().required(),
  args: z.array(z.string()).default([]),
  env: z.dict(z.string()).default({}),
  providerId: z.string(),
  cwd: z.string(),
  multiplex: z.union(["shared", "per-session"]).default("per-session"),
  mcpTransport: z.union(["auto", "http", "stdio-bridge"]).default("auto"),
  exposeAsLlm: z.boolean().default(true),
  exposeAsNativeSubagent: z.boolean().default(false),
  nativePermission: z.union(["reject", "auto"]).default("reject"),
  enabled: z.boolean().default(true),
  hiddenModels: z.array(z.string()).default([]),
  customizationProfile: z.union(["none", "agy-minimal", "codex-isolated"]).default("none"),
  includeToolSignatures: z.boolean().default(true),
  policyPrompt: z.string(),
  allowedNativeTools: z.array(z.string()).default([]),
  nativeRefusalLimit: z.number().default(DEFAULT_NATIVE_REFUSAL_LIMIT),
  scrubHostSecrets: z.boolean().default(true),
  sanitizeToolSchemas: z.boolean().default(false),
  enableNativeImageGeneration: z.boolean().default(false),
  persistSessions: z.boolean().default(false),
  defaultContextWindow: z.number(),
  promptTimeoutMs: z.number().default(DEFAULT_PROMPT_TIMEOUT_MS),
  cancelGraceMs: z.number().default(DEFAULT_CANCEL_GRACE_MS),
  idleRecycleMs: z.number().default(DEFAULT_IDLE_RECYCLE_MS),
});

export const PluginConfigSchema: z<GenericAcpPluginConfig> = z.object({
  configFilePath: z.string(),
  cacheFilePath: z.string(),
  sessionStorePath: z.string(),
  servers: z.array(ServerConfigSchema).default([]),
  probeTimeoutMs: z.number().default(DEFAULT_PROBE_TIMEOUT_MS),
  probeTtlMs: z.number().default(DEFAULT_PROBE_TTL_MS),
});
