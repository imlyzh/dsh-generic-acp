import type { AcpCatalogService } from "../catalog/catalog.js";
import { resolveBuiltinPresets, type ResolvedAcpServerPreset } from "../config/presets.js";
import type { AcpServerConfig, NormalizedAcpServerConfig } from "../config/schema.js";
import type { AcpConfigStore } from "../config/store.js";
import type { DshContext } from "../dsh-contracts.js";
import {
  parseProbeServerRequest,
  parseServerIdRequest,
  parseSetEnabledRequest,
  parseSetHiddenModelsRequest,
  parseUpsertServerRequest,
} from "./rpc-contract.js";

export const GENERIC_ACP_API_PATH = "/api/generic-acp";
const MAX_BODY_BYTES = 1024 * 1024;

export interface RemoteModelView {
  id: string;
  name: string;
  efforts: string[];
  visible: boolean;
}

export interface RemoteServerView {
  config: NormalizedAcpServerConfig;
  source: "file" | "inline";
  models: RemoteModelView[];
}

export interface GenericAcpStateResult {
  configFilePath: string;
  fileError?: string;
  presets: readonly ResolvedAcpServerPreset[];
  servers: RemoteServerView[];
}

export interface GenericAcpProbeResult {
  ok: boolean;
  durationMs: number;
  error?: string;
  capabilities?: { loadSession: boolean; resumeSession: boolean; mcpHttp: boolean };
  state: GenericAcpStateResult;
}

export interface GenericAcpRemoteOptions {
  store: AcpConfigStore;
  catalog: AcpCatalogService;
  getActiveServers: () => readonly NormalizedAcpServerConfig[];
  reload: () => { llmProviders: string[]; nativeProviders: string[]; error?: string };
  notifyModelsUpdated: (providerId: string) => void;
  recycleServer?: (serverId: string) => Promise<void>;
}

export interface ConnectionFetchRoute {
  path: string;
  methods: string[];
  requestBody: "buffered";
  fetch(request: Request): Promise<Response>;
}

interface ConnectionLike {
  fetch?: {
    register(route: ConnectionFetchRoute): () => void | Promise<void>;
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function errorResponse(status: number, code: string, message: string): Response {
  return jsonResponse({ ok: false, error: { code, message } }, status);
}

export class GenericAcpRemoteHandler {
  readonly #options: GenericAcpRemoteOptions;

  constructor(options: GenericAcpRemoteOptions) {
    this.#options = options;
  }

  async #buildState(): Promise<GenericAcpStateResult> {
    const fileSnap = this.#options.store.load();
    const fileIds = new Set(fileSnap.ok ? fileSnap.servers.map((s) => s.id) : []);
    const active = this.#options.getActiveServers();
    const byId = new Map<string, NormalizedAcpServerConfig>();
    for (const s of active) byId.set(s.id, s);
    if (fileSnap.ok) {
      for (const s of fileSnap.servers) {
        if (!byId.has(s.id)) byId.set(s.id, s);
      }
    }

    const servers: RemoteServerView[] = [];
    for (const config of byId.values()) {
      const discovered = await this.#options.catalog.getModels(config, { forceProbe: false }).catch(() => []);
      const hidden = new Set(config.hiddenModels);
      servers.push({
        config,
        source: fileIds.has(config.id) ? "file" : "inline",
        models: discovered.map((m) => ({
          id: m.id,
          name: m.name,
          efforts: m.reasoningEfforts.map((e) => e.id),
          visible: !hidden.has(m.id),
        })),
      });
    }

    return {
      configFilePath: this.#options.store.filePath,
      ...(fileSnap.ok ? {} : { fileError: fileSnap.error.message }),
      presets: resolveBuiltinPresets(),
      servers,
    };
  }

  async getState(): Promise<GenericAcpStateResult> {
    return this.#buildState();
  }

  async upsertServer(request: unknown): Promise<GenericAcpStateResult> {
    const { server } = parseUpsertServerRequest(request);
    this.#options.store.upsert(server as Partial<AcpServerConfig>);
    const reloaded = this.#options.reload();
    if (reloaded.error) {
      throw new Error(reloaded.error);
    }
    const id = typeof server.id === "string" ? server.id.trim() : "";
    if (id) {
      await this.#options.recycleServer?.(id).catch(() => {});
    }
    const matched = this.#options.getActiveServers().find((s) => s.id === id);
    if (matched) {
      this.#options.notifyModelsUpdated(matched.providerId);
    }
    return this.#buildState();
  }

  async deleteServer(request: unknown): Promise<GenericAcpStateResult> {
    const { id } = parseServerIdRequest(request);
    this.#options.store.remove(id);
    this.#options.catalog.invalidate(id);
    await this.#options.recycleServer?.(id).catch(() => {});
    this.#options.reload();
    return this.#buildState();
  }

  async setServerEnabled(request: unknown): Promise<GenericAcpStateResult> {
    const { id, enabled } = parseSetEnabledRequest(request);
    const snap = this.#options.store.load();
    if (!snap.ok) throw snap.error;
    const target = snap.servers.find((s) => s.id === id);
    if (!target) {
      throw new Error(`ACP server "${id}" is not stored in ${this.#options.store.filePath}`);
    }
    this.#options.store.upsert({ ...target, enabled });
    this.#options.reload();
    this.#options.notifyModelsUpdated(target.providerId);
    return this.#buildState();
  }

  async setHiddenModels(request: unknown): Promise<GenericAcpStateResult> {
    const { id, hiddenModels } = parseSetHiddenModelsRequest(request);
    const snap = this.#options.store.load();
    if (!snap.ok) throw snap.error;
    const target = snap.servers.find((s) => s.id === id);
    if (!target) {
      throw new Error(`ACP server "${id}" is not stored in ${this.#options.store.filePath}`);
    }
    this.#options.store.upsert({ ...target, hiddenModels });
    this.#options.reload();
    this.#options.notifyModelsUpdated(target.providerId);
    return this.#buildState();
  }

  async probeServer(request: unknown): Promise<GenericAcpProbeResult> {
    const { id, force } = parseProbeServerRequest(request);
    const target = this.#options.getActiveServers().find((s) => s.id === id);
    if (!target) {
      throw new Error(`Unknown ACP server "${id}"`);
    }
    if (force !== false) {
      this.#options.catalog.invalidate(id);
    }
    const res = await this.#options.catalog.testServer(target);
    this.#options.notifyModelsUpdated(target.providerId);
    return {
      ok: res.ok,
      durationMs: res.durationMs,
      ...(res.error ? { error: res.error } : {}),
      ...(res.capabilities
        ? {
            capabilities: {
              loadSession: res.capabilities.loadSession,
              resumeSession: res.capabilities.resumeSession,
              mcpHttp: res.capabilities.mcpHttp,
            },
          }
        : {}),
      state: await this.#buildState(),
    };
  }
}

export function createGenericAcpFetchRoute(handler: GenericAcpRemoteHandler): ConnectionFetchRoute {
  return {
    path: GENERIC_ACP_API_PATH,
    methods: ["GET", "POST"],
    requestBody: "buffered",
    async fetch(request: Request): Promise<Response> {
      try {
        if (request.method === "GET") {
          return jsonResponse({ ok: true, value: await handler.getState() });
        }
        if (request.method !== "POST") {
          return errorResponse(405, "method-not-allowed", "GET or POST required");
        }
        const rawText = await request.text();
        if (Buffer.byteLength(rawText, "utf8") > MAX_BODY_BYTES) {
          return errorResponse(413, "payload-too-large", "Request body exceeds 1 MiB");
        }
        let body: Record<string, unknown>;
        try {
          const parsed = JSON.parse(rawText);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return errorResponse(400, "invalid-input", "JSON object body required");
          }
          body = parsed as Record<string, unknown>;
        } catch {
          return errorResponse(400, "invalid-json", "Malformed JSON body");
        }

        const action = typeof body.action === "string" ? body.action : "";
        switch (action) {
          case "upsertServer":
            return jsonResponse({ ok: true, value: await handler.upsertServer(body) });
          case "deleteServer":
            return jsonResponse({ ok: true, value: await handler.deleteServer(body) });
          case "setServerEnabled":
            return jsonResponse({ ok: true, value: await handler.setServerEnabled(body) });
          case "setHiddenModels":
            return jsonResponse({ ok: true, value: await handler.setHiddenModels(body) });
          case "probeServer":
            return jsonResponse({ ok: true, value: await handler.probeServer(body) });
          default:
            return errorResponse(400, "unknown-action", `Unknown action "${action}"`);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return errorResponse(400, "request-failed", message);
      }
    },
  };
}

/**
 * Mount the authenticated `/api/generic-acp` HTTP route on DSH Host `ctx.connection.fetch`.
 */
export function mountGenericAcpRemote(
  ctx: DshContext,
  options: GenericAcpRemoteOptions,
): GenericAcpRemoteHandler {
  const handler = new GenericAcpRemoteHandler(options);
  const route = createGenericAcpFetchRoute(handler);

  if (typeof ctx.inject === "function") {
    ctx.inject(["connection"], (connCtx) => {
      const connection = connCtx.get?.<ConnectionLike>("connection");
      if (!connection?.fetch || typeof connection.fetch.register !== "function") {
        ctx.logger?.warn?.("generic-acp: ctx.connection.fetch is unavailable; Settings HTTP API not mounted");
        return;
      }
      connCtx.effect?.(() => {
        const disposeRoute = connection.fetch!.register(route);
        ctx.logger?.info?.(`generic-acp: mounted authenticated Settings API at ${GENERIC_ACP_API_PATH}`);
        return () => {
          void Promise.resolve(disposeRoute()).catch(() => {});
        };
      });
    });
  }

  return handler;
}

export { GenericAcpRemoteHandler as GenericAcpRemoteService };
