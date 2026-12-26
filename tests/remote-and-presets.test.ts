import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import { afterEach, describe, expect, it } from "vitest";
import { AcpProcessPool } from "../src/acp/process-pool.js";
import { PerSessionMcpBridge } from "../src/bridge/mcp-server.js";
import { AcpCatalogService } from "../src/catalog/catalog.js";
import { BUILTIN_ACP_PRESETS } from "../src/config/presets.js";
import { validateServerList, type NormalizedAcpServerConfig } from "../src/config/schema.js";
import { AcpConfigStore } from "../src/config/store.js";
import { GenericAcpLlmAdapter } from "../src/llm/adapter.js";
import { createGenericAcpFetchRoute, GenericAcpRemoteHandler, mountGenericAcpRemote } from "../src/remote/service.js";

const MOCK_SERVER = resolve(process.cwd(), "tests/mock-acp-server.mjs");

describe("Builtin presets, model/agent filtering, and GenericAcpRemoteService", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("ships portable public presets for Codex, Pi, and Antigravity with zero personal paths", () => {
    const ids = BUILTIN_ACP_PRESETS.map((p) => p.presetId);
    expect(ids).toEqual(["codex", "pi", "antigravity"]);
    const validated = validateServerList(BUILTIN_ACP_PRESETS.map((p) => p.template));
    expect(validated).toHaveLength(3);
    for (const s of validated) {
      expect(s.command).not.toMatch(/^\/Users\//);
      expect(JSON.stringify(s)).not.toContain("/Users/");
    }
  });

  it("filters hiddenModels in listModels() while exposing full toggle state and live mutations via GenericAcpRemoteService", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "generic-acp-remote-"));
    const store = new AcpConfigStore(join(tmp, "generic-acp.json"));
    const pool = new AcpProcessPool();
    const bridge = new PerSessionMcpBridge();
    const catalog = new AcpCatalogService({ cacheFilePath: join(tmp, "cache.json"), probeTimeoutMs: 10_000 });
    const adapter = new GenericAcpLlmAdapter({ pool, bridge, catalog, defaultCwd: tmp });
    const notified: string[] = [];
    let activeServers: NormalizedAcpServerConfig[] = [];

    const reload = () => {
      const snap = store.load();
      if (!snap.ok) return { llmProviders: [], nativeProviders: [], error: snap.error.message };
      activeServers = snap.servers;
      const llmProviders = adapter.setServers(activeServers);
      return { llmProviders, nativeProviders: [] };
    };

    const ctx = new Context();
    const svc = mountGenericAcpRemote(ctx as never, {
      store,
      catalog,
      getActiveServers: () => activeServers,
      reload,
      notifyModelsUpdated: (providerId) => notified.push(providerId),
    });
    expect(svc).toBeInstanceOf(GenericAcpRemoteHandler);
    const route = createGenericAcpFetchRoute(svc);
    const getRes = await route.fetch(new Request("http://127.0.0.1/api/generic-acp", { method: "GET" }));
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as { ok: boolean; value: { presets: unknown[] } };
    expect(getJson.ok).toBe(true);
    expect(getJson.value.presets).toHaveLength(3);
    cleanups.push(async () => {
      await adapter.dispose();
      await pool.dispose();
      await bridge.stop();
      rmSync(tmp, { recursive: true, force: true });
    });

    // 1. Add custom ACP server through RPC
    const s1 = await svc.upsertServer({
      server: {
        id: "mock-ui",
        label: "Mock UI Agent",
        command: process.execPath,
        args: [MOCK_SERVER],
        env: {},
        exposeAsLlm: true,
        enabled: true,
      },
    });
    expect(s1.servers).toHaveLength(1);
    expect(s1.presets).toHaveLength(3);

    // 2. Probe models via RPC
    const probe = await svc.probeServer({ id: "mock-ui", force: true });
    expect(probe.ok).toBe(true);
    const probedModels = probe.state.servers[0]!.models;
    expect(probedModels.map((m) => m.id)).toEqual(["mock-pro", "mock-fast"]);
    expect((await adapter.listModels("acp.mock-ui")).map((m) => m.id)).toEqual(["mock-pro", "mock-fast"]);

    // 3. Hide `mock-fast` via RPC -> adapter.listModels hides it, while Settings UI state still shows it unchecked
    const s2 = await svc.setHiddenModels({ id: "mock-ui", hiddenModels: ["mock-fast"] });
    expect((await adapter.listModels("acp.mock-ui")).map((m) => m.id)).toEqual(["mock-pro"]);
    const uiFast = s2.servers[0]!.models.find((m) => m.id === "mock-fast");
    expect(uiFast?.visible).toBe(false);
    expect(notified).toContain("acp.mock-ui");

    // 4. Disable the whole agent via RPC -> adapter stops exposing its models
    const s3 = await svc.setServerEnabled({ id: "mock-ui", enabled: false });
    expect(s3.servers[0]!.config.enabled).toBe(false);
    expect(await adapter.listModels("acp.mock-ui")).toEqual([]);

    // 5. Delete agent via RPC
    const s4 = await svc.deleteServer({ id: "mock-ui" });
    expect(s4.servers).toHaveLength(0);
  });
});
