import type { NormalizedAcpServerConfig } from "../config/schema.js";
import type { DshLogger } from "../dsh-contracts.js";
import { AcpProcessClient } from "./client.js";
import { prepareCustomizationProfile } from "./profiles.js";

export interface PooledClientLease {
  readonly client: AcpProcessClient;
  readonly mode: "shared" | "per-session";
  release(): Promise<void>;
}

export interface PoolAcquireOptions {
  sessionKey: string;
  cwd: string;
  env?: Record<string, string>;
  signal?: AbortSignal;
}

interface PoolEntry {
  readonly key: string;
  readonly serverId: string;
  readonly mode: "shared" | "per-session";
  readonly client: AcpProcessClient;
  readonly idleRecycleMs: number;
  activeLeases: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

interface InflightLaunch {
  readonly key: string;
  readonly serverId: string;
  readonly mode: "shared" | "per-session";
  readonly promise: Promise<PoolEntry>;
  waiters: number;
  abandoned: boolean;
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" && reason ? reason : "ACP pool acquire aborted");
  err.name = "AbortError";
  return err;
}

function sharedKey(serverId: string): string {
  return `shared:${serverId}`;
}

function perSessionKey(serverId: string, sessionKey: string): string {
  return `session:${serverId}:${sessionKey}`;
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(createAbortError(signal.reason));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(createAbortError(signal.reason));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export class AcpProcessPool {
  readonly #entries = new Map<string, PoolEntry>();
  readonly #inflight = new Map<string, InflightLaunch>();
  readonly #logger?: DshLogger;
  #disposed = false;

  constructor(logger?: DshLogger) {
    this.#logger = logger;
  }

  async acquire(
    server: NormalizedAcpServerConfig,
    options: PoolAcquireOptions,
  ): Promise<PooledClientLease> {
    if (this.#disposed) {
      throw new Error("AcpProcessPool has been disposed");
    }
    if (options.signal?.aborted) {
      throw createAbortError(options.signal.reason);
    }

    const mode = server.multiplex;
    const key = mode === "shared" ? sharedKey(server.id) : perSessionKey(server.id, options.sessionKey);

    const existing = this.#entries.get(key);
    if (existing) {
      if (!existing.client.closed) {
        return this.#createLease(existing);
      }
      this.#clearIdleTimer(existing);
      this.#entries.delete(key);
    }

    let inflight = this.#inflight.get(key);
    if (!inflight || inflight.abandoned) {
      inflight = this.#startLaunch(key, server, options, mode);
      this.#inflight.set(key, inflight);
    }

    inflight.waiters += 1;
    let entry: PoolEntry;
    try {
      entry = await raceWithAbort(inflight.promise, options.signal);
    } catch (err) {
      inflight.waiters = Math.max(0, inflight.waiters - 1);
      if (inflight.waiters === 0) {
        inflight.abandoned = true;
        if (this.#inflight.get(key) === inflight) {
          this.#inflight.delete(key);
        }
      }
      throw err;
    }

    inflight.waiters = Math.max(0, inflight.waiters - 1);

    if (this.#disposed || entry.client.closed) {
      throw new Error(`ACP process for "${server.id}" is unavailable`);
    }
    if (options.signal?.aborted) {
      if (entry.activeLeases === 0 && inflight.waiters === 0) {
        this.#scheduleIdleIfEligible(entry);
      }
      throw createAbortError(options.signal.reason);
    }

    return this.#createLease(entry);
  }

  async releaseSession(serverId: string, sessionKey: string): Promise<void> {
    const key = perSessionKey(serverId, sessionKey);
    const inflight = this.#inflight.get(key);
    if (inflight) {
      inflight.abandoned = true;
      this.#inflight.delete(key);
    }
    const entry = this.#entries.get(key);
    if (!entry) return;
    this.#clearIdleTimer(entry);
    this.#entries.delete(key);
    await entry.client.dispose();
  }

  async recycleServer(serverId: string): Promise<void> {
    for (const [key, inflight] of [...this.#inflight.entries()]) {
      if (inflight.serverId === serverId) {
        inflight.abandoned = true;
        this.#inflight.delete(key);
      }
    }
    const toDispose: PoolEntry[] = [];
    for (const [key, entry] of [...this.#entries.entries()]) {
      if (entry.serverId === serverId) {
        this.#clearIdleTimer(entry);
        this.#entries.delete(key);
        toDispose.push(entry);
      }
    }
    await Promise.allSettled(toDispose.map((entry) => entry.client.dispose()));
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const inflight of this.#inflight.values()) {
      inflight.abandoned = true;
    }
    this.#inflight.clear();

    const entries = [...this.#entries.values()];
    this.#entries.clear();
    for (const entry of entries) {
      this.#clearIdleTimer(entry);
    }
    await Promise.allSettled(entries.map((entry) => entry.client.dispose()));
  }

  #startLaunch(
    key: string,
    server: NormalizedAcpServerConfig,
    options: PoolAcquireOptions,
    mode: "shared" | "per-session",
  ): InflightLaunch {
    const prepared = prepareCustomizationProfile(server);
    const launchCwd = mode === "shared" ? (server.cwd ?? options.cwd) : (options.cwd || server.cwd || process.cwd());
    const launchEnv = { ...prepared.extraEnv, ...server.env, ...(options.env ?? {}) };
    const launchArgs = [...server.args, ...prepared.extraArgs];

    const inflight: InflightLaunch = {
      key,
      serverId: server.id,
      mode,
      waiters: 0,
      abandoned: false,
      promise: Promise.resolve() as unknown as Promise<PoolEntry>,
    };

    const launchPromise = AcpProcessClient.launch({
      command: server.command,
      args: launchArgs,
      env: launchEnv,
      cwd: launchCwd,
      cancelGraceMs: server.cancelGraceMs,
      scrubHostSecrets: server.scrubHostSecrets,
      handlers: {
        onExit: () => {
          const current = this.#entries.get(key);
          if (current && current.client.closed) {
            this.#clearIdleTimer(current);
            this.#entries.delete(key);
          }
        },
      },
    }).then(
      async (client) => {
        if (this.#inflight.get(key) === inflight) {
          this.#inflight.delete(key);
        }
        if (this.#disposed || inflight.abandoned || inflight.waiters === 0) {
          await client.dispose();
          throw new Error(`ACP launch for "${server.id}" was cancelled before activation`);
        }
        const entry: PoolEntry = {
          key,
          serverId: server.id,
          mode,
          client,
          idleRecycleMs: server.idleRecycleMs,
          activeLeases: 0,
        };
        this.#entries.set(key, entry);
        return entry;
      },
      (err) => {
        if (this.#inflight.get(key) === inflight) {
          this.#inflight.delete(key);
        }
        throw err;
      },
    );

    // Prevent unhandled rejection when all waiters abort before launch fails.
    launchPromise.catch(() => {});

    (inflight as { promise: Promise<PoolEntry> }).promise = launchPromise;
    return inflight;
  }

  #createLease(entry: PoolEntry): PooledClientLease {
    this.#clearIdleTimer(entry);
    entry.activeLeases += 1;
    let released = false;
    return {
      client: entry.client,
      mode: entry.mode,
      release: async () => {
        if (released) return;
        released = true;
        entry.activeLeases = Math.max(0, entry.activeLeases - 1);
        if (entry.activeLeases === 0) {
          this.#scheduleIdleIfEligible(entry);
        }
      },
    };
  }

  #clearIdleTimer(entry: PoolEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
  }

  #scheduleIdleIfEligible(entry: PoolEntry): void {
    if (this.#disposed) return;
    if (this.#entries.get(entry.key) !== entry) return;
    if (entry.client.closed) {
      this.#entries.delete(entry.key);
      return;
    }
    if (entry.idleRecycleMs <= 0) return;
    if (
      entry.mode === "shared" &&
      !entry.client.capabilities.resumeSession &&
      !entry.client.capabilities.loadSession
    ) {
      return;
    }

    this.#clearIdleTimer(entry);
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined;
      if (entry.activeLeases > 0) return;
      if (this.#entries.get(entry.key) !== entry) return;
      this.#entries.delete(entry.key);
      this.#logger?.debug?.(`Recycling idle ACP process for "${entry.serverId}" (${entry.mode})`);
      void entry.client.dispose();
    }, entry.idleRecycleMs);
    entry.idleTimer.unref?.();
  }
}
