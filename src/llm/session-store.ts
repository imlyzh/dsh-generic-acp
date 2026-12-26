import { existsSync, readFileSync } from "node:fs";
import { writeFileAtomic } from "../config/fs-utils.js";
import type { DshLogger } from "../dsh-contracts.js";
import type { SessionPrefixSnapshot } from "./session-reuse.js";

export interface PersistedAcpSessionRecord {
  readonly acpSessionId: string;
  readonly serverId: string;
  readonly cwd: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly prefixSnapshot?: SessionPrefixSnapshot;
  readonly lastAssistantHash?: string;
  readonly updatedAt: number;
}

interface SessionStoreDocument {
  version: 1;
  sessions: Record<string, PersistedAcpSessionRecord>;
}

export interface AcpSessionStoreOptions {
  readonly filePath: string;
  readonly maxEntries?: number;
  readonly logger?: DshLogger;
}

const DEFAULT_MAX_ENTRIES = 256;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Optional on-disk session mapping store (`~/.dsh/generic-acp-sessions.json`, 0o600 atomic write).
 * Enables opt-in cross-restart `session/resume` / `session/load` when an ACP server advertises support
 * and DSH prefix continuity still holds.
 */
export class AcpSessionStore {
  readonly filePath: string;
  readonly #maxEntries: number;
  readonly #logger?: DshLogger;
  readonly #entries = new Map<string, PersistedAcpSessionRecord>();

  constructor(options: AcpSessionStoreOptions) {
    this.filePath = options.filePath;
    this.#maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.#logger = options.logger;
    this.#loadFromDisk();
  }

  get(mapKey: string): PersistedAcpSessionRecord | undefined {
    return this.#entries.get(mapKey);
  }

  set(mapKey: string, record: PersistedAcpSessionRecord): void {
    this.#entries.set(mapKey, record);
    this.#evictOverflow();
    this.#persistToDisk();
  }

  delete(mapKey: string): boolean {
    const existed = this.#entries.delete(mapKey);
    if (existed) {
      this.#persistToDisk();
    }
    return existed;
  }

  deleteByServerId(serverId: string): number {
    let removed = 0;
    for (const [key, rec] of [...this.#entries.entries()]) {
      if (rec.serverId === serverId) {
        this.#entries.delete(key);
        removed += 1;
      }
    }
    if (removed > 0) {
      this.#persistToDisk();
    }
    return removed;
  }

  size(): number {
    return this.#entries.size;
  }

  entries(): Array<[string, PersistedAcpSessionRecord]> {
    return [...this.#entries.entries()];
  }

  #evictOverflow(): void {
    if (this.#entries.size <= this.#maxEntries) return;
    const sorted = [...this.#entries.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    const excess = this.#entries.size - this.#maxEntries;
    for (let i = 0; i < excess; i++) {
      const entry = sorted[i];
      if (entry) this.#entries.delete(entry[0]);
    }
  }

  #loadFromDisk(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.sessions)) {
        return;
      }
      for (const [key, val] of Object.entries(parsed.sessions)) {
        if (!isRecord(val)) continue;
        if (typeof val.acpSessionId !== "string" || !val.acpSessionId) continue;
        if (typeof val.serverId !== "string" || !val.serverId) continue;
        if (typeof val.cwd !== "string" || !val.cwd) continue;
        const updatedAt = typeof val.updatedAt === "number" && Number.isFinite(val.updatedAt) ? val.updatedAt : Date.now();
        this.#entries.set(key, {
          acpSessionId: val.acpSessionId,
          serverId: val.serverId,
          cwd: val.cwd,
          ...(typeof val.model === "string" ? { model: val.model } : {}),
          ...(typeof val.reasoningEffort === "string" ? { reasoningEffort: val.reasoningEffort } : {}),
          ...(isRecord(val.prefixSnapshot) ? { prefixSnapshot: val.prefixSnapshot as unknown as SessionPrefixSnapshot } : {}),
          ...(typeof val.lastAssistantHash === "string" ? { lastAssistantHash: val.lastAssistantHash } : {}),
          updatedAt,
        });
      }
    } catch (err) {
      this.#logger?.warn?.(
        `generic-acp: failed to read session store ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  #persistToDisk(): void {
    try {
      const sessions: Record<string, PersistedAcpSessionRecord> = {};
      for (const [key, val] of this.#entries.entries()) {
        sessions[key] = val;
      }
      const doc: SessionStoreDocument = { version: 1, sessions };
      writeFileAtomic(this.filePath, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
    } catch (err) {
      this.#logger?.warn?.(
        `generic-acp: failed to persist session store ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
