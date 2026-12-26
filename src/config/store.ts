import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "./fs-utils.js";
import {
  AcpConfigError,
  type AcpServerConfig,
  type NormalizedAcpServerConfig,
  validateServerList,
} from "./schema.js";

export interface AcpConfigFileDocument {
  version?: number;
  servers: AcpServerConfig[];
}

export interface LoadConfigResult {
  ok: true;
  filePath: string;
  exists: boolean;
  servers: NormalizedAcpServerConfig[];
}

export interface LoadConfigFailure {
  ok: false;
  filePath: string;
  error: AcpConfigError;
}

export type ConfigSnapshot = LoadConfigResult | LoadConfigFailure;

export function resolveDefaultConfigPath(): string {
  const base = process.env.DSH_HOME?.trim() || join(homedir(), ".dsh");
  return join(base, "generic-acp.json");
}

export function resolveDefaultCachePath(): string {
  const base = process.env.DSH_HOME?.trim() || join(homedir(), ".dsh");
  return join(base, "generic-acp-catalog-cache.json");
}

export function resolveDefaultSessionStorePath(): string {
  const base = process.env.DSH_HOME?.trim() || join(homedir(), ".dsh");
  return join(base, "generic-acp-sessions.json");
}

/**
 * Fail-closed config store inspired by 0xfe-project/eta:
 * - Missing file => empty server list (not an error).
 * - Malformed JSON, duplicate ids, or ANY invalid entry => throws / locks writes
 *   so programmatic saves never silently overwrite hand-edited user files.
 * - Writes use 0o600 temp file + atomic renameSync.
 */
export class AcpConfigStore {
  readonly filePath: string;
  #lastFailure?: AcpConfigError;

  constructor(filePath: string = resolveDefaultConfigPath()) {
    this.filePath = filePath;
  }

  get lockedError(): AcpConfigError | undefined {
    return this.#lastFailure;
  }

  load(): ConfigSnapshot {
    if (!existsSync(this.filePath)) {
      this.#lastFailure = undefined;
      return { ok: true, filePath: this.filePath, exists: false, servers: [] };
    }

    let rawText: string;
    try {
      rawText = readFileSync(this.filePath, "utf8");
    } catch (err) {
      const error = new AcpConfigError(
        `Failed to read ACP config file (${this.filePath}): ${err instanceof Error ? err.message : String(err)}`,
        "READ_FAILED",
        [String(err)],
        this.filePath,
      );
      this.#lastFailure = error;
      return { ok: false, filePath: this.filePath, error };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      const error = new AcpConfigError(
        `Malformed JSON in ACP config file (${this.filePath}): ${err instanceof Error ? err.message : String(err)}`,
        "MALFORMED_JSON",
        [err instanceof Error ? err.message : String(err)],
        this.filePath,
      );
      this.#lastFailure = error;
      return { ok: false, filePath: this.filePath, error };
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      const error = new AcpConfigError(
        `ACP config file (${this.filePath}) root must be a JSON object with a "servers" array`,
        "INVALID_ROOT",
        ["root must be a JSON object"],
        this.filePath,
      );
      this.#lastFailure = error;
      return { ok: false, filePath: this.filePath, error };
    }

    const doc = parsed as Record<string, unknown>;
    // Accept either `servers` (native) or `agents` (eta-compatible alias) when reading.
    const list = doc.servers !== undefined ? doc.servers : doc.agents;
    try {
      const servers = validateServerList(list, this.filePath);
      this.#lastFailure = undefined;
      return { ok: true, filePath: this.filePath, exists: true, servers };
    } catch (err) {
      const error =
        err instanceof AcpConfigError
          ? err
          : new AcpConfigError(String(err), "INVALID_CONFIG", [String(err)], this.filePath);
      this.#lastFailure = error;
      return { ok: false, filePath: this.filePath, error };
    }
  }

  /**
   * Atomically persist a validated server list with mode 0o600.
   * Refuses to write if the existing on-disk file is currently corrupt/invalid.
   */
  save(servers: readonly Partial<AcpServerConfig>[]): NormalizedAcpServerConfig[] {
    // Re-check disk state first so we never clobber a broken hand-edited file.
    const current = this.load();
    if (!current.ok) {
      throw new AcpConfigError(
        `Refusing to overwrite invalid ACP config file (${this.filePath}). Fix or remove the file first. Cause: ${current.error.message}`,
        "LOCKED_INVALID_FILE",
        [...current.error.issues],
        this.filePath,
      );
    }

    const validated = validateServerList(servers, this.filePath);
    const payload = JSON.stringify({ version: 1, servers: validated }, null, 2) + "\n";
    writeFileAtomic(this.filePath, payload, { mode: 0o600, dirMode: 0o700, tmpPrefix: ".generic-acp" });
    this.#lastFailure = undefined;
    return validated;
  }

  upsert(server: Partial<AcpServerConfig>): NormalizedAcpServerConfig[] {
    const current = this.load();
    if (!current.ok) {
      throw new AcpConfigError(
        `Refusing to mutate invalid ACP config file (${this.filePath}): ${current.error.message}`,
        "LOCKED_INVALID_FILE",
        [...current.error.issues],
        this.filePath,
      );
    }
    const next = [...current.servers];
    const idx = next.findIndex((s) => s.id === server.id);
    if (idx >= 0) next[idx] = server as NormalizedAcpServerConfig;
    else next.push(server as NormalizedAcpServerConfig);
    return this.save(next);
  }

  remove(id: string): NormalizedAcpServerConfig[] {
    const current = this.load();
    if (!current.ok) {
      throw new AcpConfigError(
        `Refusing to mutate invalid ACP config file (${this.filePath}): ${current.error.message}`,
        "LOCKED_INVALID_FILE",
        [...current.error.issues],
        this.filePath,
      );
    }
    const next = current.servers.filter((s) => s.id !== id);
    return this.save(next);
  }
}

/**
 * Merge Cordis inline `servers` with on-disk `AcpConfigStore` entries.
 * Fails closed if the on-disk file is invalid or if ids/providerIds collide.
 */
export function loadMergedServerConfigs(
  inlineServers: readonly Partial<AcpServerConfig>[] | undefined,
  store: AcpConfigStore,
): { servers: NormalizedAcpServerConfig[]; fileError?: AcpConfigError } {
  const fileSnapshot = store.load();
  if (!fileSnapshot.ok) {
    // Keep inline servers unavailable? Fail closed on file error while reporting it clearly.
    return { servers: [], fileError: fileSnapshot.error };
  }
  const combined: Partial<AcpServerConfig>[] = [
    ...fileSnapshot.servers,
    ...(inlineServers ?? []),
  ];
  const validated = validateServerList(combined);
  return { servers: validated };
}
