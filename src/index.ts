import type z from "@deepseek-ai/schemastery";
import { AcpProcessPool } from "./acp/process-pool.js";
import { PerSessionMcpBridge } from "./bridge/mcp-server.js";
import { AcpCatalogService } from "./catalog/catalog.js";
import {
  PluginConfigSchema,
  type GenericAcpPluginConfig,
  type NormalizedAcpServerConfig,
} from "./config/schema.js";
import {
  AcpConfigStore,
  loadMergedServerConfigs,
  resolveDefaultCachePath,
  resolveDefaultConfigPath,
  resolveDefaultSessionStorePath,
} from "./config/store.js";
import type {
  AdapterRegistrationHandle,
  DshAttachmentService,
  DshContext,
  DshSubagentService,
} from "./dsh-contracts.js";
import { GenericAcpLlmAdapter } from "./llm/adapter.js";
import { AcpSessionStore } from "./llm/session-store.js";
import { mountGenericAcpRemote } from "./remote/service.js";
import { NativeAcpSubagentProvider } from "./subagent/native-provider.js";

export const name = "generic-acp";
export const inject = ["llm"] as const;
export const Config: z<GenericAcpPluginConfig> = PluginConfigSchema;

export * from "./config/schema.js";
export * from "./config/store.js";
export * from "./config/fs-utils.js";
export * from "./config/discovery.js";
export * from "./config/presets.js";
export * from "./remote/rpc-contract.js";
export * from "./remote/service.js";
export * from "./acp/jsonrpc.js";
export * from "./acp/client.js";
export * from "./acp/profiles.js";
export * from "./acp/process-pool.js";
export * from "./bridge/mcp-server.js";
export * from "./bridge/mcp-bridge-cli.js";
export * from "./bridge/schema-sanitizer.js";
export * from "./catalog/catalog.js";
export * from "./llm/transcript.js";
export * from "./llm/session-reuse.js";
export * from "./llm/session-store.js";
export * from "./llm/error-format.js";
export * from "./llm/turn-runner.js";
export * from "./llm/adapter.js";
export * from "./subagent/native-provider.js";

export interface GenericAcpRuntimeHandle {
  readonly store: AcpConfigStore;
  readonly pool: AcpProcessPool;
  readonly bridge: PerSessionMcpBridge;
  readonly catalog: AcpCatalogService;
  readonly adapter: GenericAcpLlmAdapter;
  reload(): { llmProviders: string[]; nativeProviders: string[]; error?: string };
  dispose(): Promise<void>;
}

export function apply(ctx: DshContext, rawConfig: GenericAcpPluginConfig = {}): GenericAcpRuntimeHandle {
  const store = new AcpConfigStore(rawConfig.configFilePath ?? resolveDefaultConfigPath());
  const pool = new AcpProcessPool(ctx.logger);
  const bridge = new PerSessionMcpBridge();
  const catalog = new AcpCatalogService({
    cacheFilePath: rawConfig.cacheFilePath ?? resolveDefaultCachePath(),
    probeTimeoutMs: rawConfig.probeTimeoutMs,
    probeTtlMs: rawConfig.probeTtlMs,
    logger: ctx.logger,
  });
  const sessionStore = new AcpSessionStore({
    filePath: rawConfig.sessionStorePath ?? resolveDefaultSessionStorePath(),
    logger: ctx.logger,
  });

  let attachmentService: DshAttachmentService | undefined =
    typeof ctx.get === "function" ? ctx.get<DshAttachmentService>("attachments") : undefined;

  const adapter = new GenericAcpLlmAdapter({
    pool,
    bridge,
    catalog,
    sessionStore,
    canReadImages: () => attachmentService !== undefined,
    readImage: (ref, signal) => {
      if (!attachmentService) {
        throw new Error("DSH attachments service is unavailable");
      }
      return attachmentService.readImage(ref, signal);
    },
    logger: ctx.logger,
    onModelsUpdated: (providerId) => {
      ctx.emit?.("llm/models-updated", providerId);
    },
  });

  let llmHandle: AdapterRegistrationHandle | undefined;
  // Cordis 4.2 forbids reading uninjected service properties directly on `ctx`; use `ctx.get` / `ctx.inject`.
  let subagentService: DshSubagentService | undefined =
    typeof ctx.get === "function" ? ctx.get<DshSubagentService>("subagents") : ctx.subagents;
  let nativeDisposers: Array<() => void> = [];
  let activeServers: NormalizedAcpServerConfig[] = [];

  const syncNativeSubagents = (servers: readonly NormalizedAcpServerConfig[]): string[] => {
    for (const dispose of nativeDisposers) dispose();
    nativeDisposers = [];
    if (!subagentService) return [];
    const names: string[] = [];
    for (const server of servers) {
      if (!server.enabled || !server.exposeAsNativeSubagent) continue;
      const provider = new NativeAcpSubagentProvider(server);
      nativeDisposers.push(subagentService.registerProvider(provider));
      names.push(provider.name);
    }
    return names;
  };

  const reload = (): { llmProviders: string[]; nativeProviders: string[]; error?: string } => {
    let merged: { servers: NormalizedAcpServerConfig[]; fileError?: Error };
    try {
      merged = loadMergedServerConfigs(rawConfig.servers, store);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.logger?.error?.(`generic-acp: invalid configuration: ${message}`);
      return { llmProviders: [], nativeProviders: [], error: message };
    }

    if (merged.fileError) {
      ctx.logger?.error?.(`generic-acp: ${merged.fileError.message}`);
      return { llmProviders: [], nativeProviders: [], error: merged.fileError.message };
    }

    activeServers = merged.servers;
    const llmProviders = adapter.setServers(activeServers);
    if (ctx.llm) {
      if (!llmHandle && llmProviders.length > 0) {
        llmHandle = ctx.llm.registerAdapter(llmProviders, adapter);
      } else if (llmHandle) {
        llmHandle.replace(llmProviders);
      }
    }

    const nativeProviders = syncNativeSubagents(activeServers);

    // Kick off non-blocking background model & thought_level discovery (eta pattern).
    for (const server of activeServers) {
      if (server.enabled && server.exposeAsLlm) {
        catalog.triggerBackgroundProbe(server, (providerId) => {
          ctx.emit?.("llm/models-updated", providerId);
        });
      }
    }

    return { llmProviders, nativeProviders };
  };

  // Optional subagents service hook (tracks mount & unload lifecycle cleanly).
  if (typeof ctx.inject === "function") {
    ctx.inject(["attachments"], (attCtx) => {
      const svc = attCtx.get?.<DshAttachmentService>("attachments");
      attachmentService = svc;
      for (const s of activeServers) {
        if (s.enabled && s.exposeAsLlm) ctx.emit?.("llm/models-updated", s.providerId);
      }
      attCtx.effect?.(() => () => {
        if (attachmentService === svc) {
          attachmentService = undefined;
          for (const s of activeServers) {
            if (s.enabled && s.exposeAsLlm) ctx.emit?.("llm/models-updated", s.providerId);
          }
        }
      });
    });
    ctx.inject(["subagents"], (subCtx) => {
      const svc = subCtx.subagents ?? subCtx.get?.<DshSubagentService>("subagents");
      subagentService = svc;
      syncNativeSubagents(activeServers);
      subCtx.effect?.(() => () => {
        if (subagentService === svc) {
          subagentService = undefined;
          syncNativeSubagents([]);
        }
      });
    });
  }

  reload();

  // Register Typert Remote RPC (`remote:genericAcp`) directly on Host ctx via `ctx.reflect.provide`.
  mountGenericAcpRemote(ctx, {
    store,
    catalog,
    getActiveServers: () => activeServers,
    reload,
    notifyModelsUpdated: (providerId: string) => {
      ctx.emit?.("llm/models-updated", providerId);
    },
    recycleServer: async (serverId: string) => {
      await pool.recycleServer(serverId);
    },
  });

  // Suppress DSH auto-generated schema form so Settings & Plugins always use our unified custom UI
  // backed by the exact same `~/.dsh/generic-acp.json` source of truth as the model selector.
  if (typeof ctx.inject === "function") {
    ctx.inject(["settings"], (settingsCtx) => {
      const settings = settingsCtx.get?.<{ configure?: (opts: { auto: boolean }, fiber: unknown) => () => void }>("settings");
      const fiber = (ctx as unknown as { fiber?: unknown }).fiber;
      if (settings && typeof settings.configure === "function" && fiber !== undefined) {
        settingsCtx.effect?.(() => settings.configure!({ auto: false }, fiber));
      }
    });
  }

  const unsubSessionDisposed = ctx.on?.("session/disposed", (session: unknown) => {
    const id = session && typeof session === "object" && "id" in session ? String((session as { id: unknown }).id) : "";
    if (id) {
      void adapter.releaseConversation(id).catch((err: unknown) => {
        ctx.logger?.warn?.(`generic-acp: failed to release disposed session ${id}: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  });

  const dispose = async (): Promise<void> => {
    unsubSessionDisposed?.();
    for (const d of nativeDisposers) d();
    nativeDisposers = [];
    if (llmHandle) {
      llmHandle();
      llmHandle = undefined;
    }
    await adapter.dispose();
    await pool.dispose();
    await bridge.stop();
  };

  ctx.effect?.(() => () => {
    void dispose();
  });

  return { store, pool, bridge, catalog, adapter, reload, dispose };
}
