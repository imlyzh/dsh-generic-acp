import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { AcpProcessClient } from "../src/acp/client.js";
import { AcpProcessPool } from "../src/acp/process-pool.js";
import { AcpCatalogService } from "../src/catalog/catalog.js";
import { validateServerList, type NormalizedAcpServerConfig } from "../src/config/schema.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER_PATH = resolve(__dirname, "mock-acp-server.mjs");

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dsh-acp-catalog-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeMockServer(
  overrides: Partial<NormalizedAcpServerConfig> = {},
): NormalizedAcpServerConfig {
  const [server] = validateServerList([
    {
      id: "mock",
      label: "Mock ACP",
      command: process.execPath,
      args: [MOCK_SERVER_PATH],
      ...overrides,
    },
  ]);
  if (!server) throw new Error("Failed to construct mock server config");
  return server;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("AcpCatalogService", () => {
  it("dynamically probes models, respects TTL cache, and re-probes on invalidate or forceProbe", async () => {
    const dir = makeTempDir();
    const probeLogPath = join(dir, "probes.log");
    const cacheFilePath = join(dir, "catalog-cache.json");
    const server = makeMockServer({
      env: { MOCK_ACP_PROBE_LOG: probeLogPath },
      models: [
        { id: "mock-pro", contextWindow: 256_000 },
        { id: "static-only", name: "Static Fallback", contextWindow: 64_000, reasoningEfforts: ["low", "high"] },
      ],
    });

    const catalog = new AcpCatalogService({
      cacheFilePath,
      probeTimeoutMs: 10_000,
      probeTtlMs: 60_000,
    });

    const first = await catalog.getModels(server);
    expect(first.map((m) => m.id)).toEqual(["mock-pro", "mock-fast", "static-only"]);

    const pro = first.find((m) => m.id === "mock-pro");
    expect(pro?.contextWindow).toBe(256_000);
    expect(pro?.modelConfigId).toBe("model");
    expect(pro?.thoughtConfigId).toBe("thought_level");
    expect(pro?.defaultEffort).toBe("medium");
    expect(pro?.reasoningEfforts.map((e) => e.id)).toEqual(["none", "low", "medium", "high", "xhigh"]);

    // Second call within TTL must hit cache without spawning mock server again.
    const second = await catalog.getModels(server);
    expect(second).toHaveLength(3);
    const probeLinesAfterSecond = readFileSync(probeLogPath, "utf8").trim().split("\n");
    expect(probeLinesAfterSecond).toHaveLength(1);

    // Invalidate triggers a fresh probe.
    catalog.invalidate(server.id);
    await catalog.getModels(server);
    expect(readFileSync(probeLogPath, "utf8").trim().split("\n")).toHaveLength(2);

    // forceProbe bypasses TTL.
    await catalog.getModels(server, { forceProbe: true });
    expect(readFileSync(probeLogPath, "utf8").trim().split("\n")).toHaveLength(3);
  });

  it("learns model-specific thoughtLevels via learnFromSession, persists 0o600 cache, and resolves efforts", async () => {
    const dir = makeTempDir();
    const cacheFilePath = join(dir, "thought-cache.json");
    const server = makeMockServer();

    const catalog = new AcpCatalogService({ cacheFilePath });
    await catalog.getModels(server);

    // Simulate runtime session switching to mock-fast and advertising off/low/medium.
    const client = await AcpProcessClient.launch({
      command: server.command,
      args: server.args,
      cwd: dir,
    });
    try {
      const created = await client.newSession({ cwd: dir, mcpServers: [] });
      const updated = await client.setConfigOption({
        sessionId: created.sessionId,
        configId: "model",
        value: "mock-fast",
      });

      const changedFirst = catalog.learnFromSession(server, {
        sessionId: created.sessionId,
        configOptions: updated.configOptions,
        models: { availableModels: created.models?.availableModels, currentModelId: "mock-fast" },
        raw: {},
      });
      expect(changedFirst).toBe(true);

      const changedSecond = catalog.learnFromSession(server, {
        sessionId: created.sessionId,
        configOptions: updated.configOptions,
        models: { availableModels: created.models?.availableModels, currentModelId: "mock-fast" },
        raw: {},
      });
      expect(changedSecond).toBe(false);
    } finally {
      await client.dispose();
    }

    if (process.platform !== "win32") {
      expect(statSync(cacheFilePath).mode & 0o777).toBe(0o600);
    }

    // Verify effort resolution mappings on mock-pro and mock-fast.
    expect(catalog.resolveEffortValue(server, "mock-pro", "minimal")).toEqual({
      configId: "thought_level",
      value: "low",
    });
    expect(catalog.resolveEffortValue(server, "mock-pro", "off")).toEqual({
      configId: "thought_level",
      value: "none",
    });
    expect(catalog.resolveEffortValue(server, "mock-pro", "default")).toEqual({
      configId: "thought_level",
      value: "medium",
    });
    expect(catalog.resolveEffortValue(server, "mock-fast", "off")).toEqual({
      configId: "thought_level",
      value: "off",
    });
    expect(catalog.resolveEffortValue(server, "mock-fast", "minimal")).toEqual({
      configId: "thought_level",
      value: "low",
    });
    expect(catalog.resolveEffortValue(server, "mock-pro", undefined)).toBeUndefined();

    // A fresh AcpCatalogService hydrates the persisted thoughtLevels cache.
    const rehydrated = new AcpCatalogService({ cacheFilePath });
    expect(rehydrated.resolveEffortValue(server, "mock-fast", "off")).toEqual({
      configId: "thought_level",
      value: "off",
    });
    expect(rehydrated.resolveEffortValue(server, "mock-pro", "off")).toEqual({
      configId: "thought_level",
      value: "none",
    });
  });

  it("diagnoses capabilities and errors with testServer()", async () => {
    const catalog = new AcpCatalogService();

    const fullCap = await catalog.testServer(
      makeMockServer({ id: "cap-full", env: { MOCK_ACP_CAP_HTTP: "1", MOCK_ACP_RESUME: "1" } }),
    );
    expect(fullCap.ok).toBe(true);
    expect(fullCap.capabilities).toMatchObject({
      mcpHttp: true,
      resumeSession: true,
      loadSession: true,
    });
    expect(fullCap.models.map((m) => m.id)).toEqual(["mock-pro", "mock-fast"]);
    expect(fullCap.durationMs).toBeGreaterThanOrEqual(0);

    const restrictedCap = await catalog.testServer(
      makeMockServer({ id: "cap-min", env: { MOCK_ACP_CAP_HTTP: "0", MOCK_ACP_RESUME: "0" } }),
    );
    expect(restrictedCap.ok).toBe(true);
    expect(restrictedCap.capabilities).toMatchObject({
      mcpHttp: false,
      resumeSession: false,
      loadSession: false,
    });

    const broken = await catalog.testServer(
      makeMockServer({ id: "broken", command: "/nonexistent/dsh-missing-acp-binary" }),
    );
    expect(broken.ok).toBe(false);
    expect(broken.error).toBeTruthy();
    expect(broken.models).toEqual([]);
  });

  it("invokes triggerBackgroundProbe callback when models are discovered", async () => {
    const catalog = new AcpCatalogService();
    const server = makeMockServer({ id: "bg-probe" });

    const updatedProviderId = await new Promise<string>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => rejectPromise(new Error("background probe timed out")), 10_000);
      catalog.triggerBackgroundProbe(server, (providerId) => {
        clearTimeout(timer);
        resolvePromise(providerId);
      });
    });
    expect(updatedProviderId).toBe("acp.bg-probe");
  });
});

describe("AcpProcessClient & AcpProcessPool integration with mock-acp-server", () => {
  it("handles stdout noise, streaming chunks, default permission deny, and cancelAndWait", async () => {
    const dir = makeTempDir();
    const client = await AcpProcessClient.launch({
      command: process.execPath,
      args: [MOCK_SERVER_PATH],
      env: { MOCK_ACP_NOISE: "1" },
      cwd: dir,
    });

    try {
      const created = await client.newSession({ cwd: dir, mcpServers: [] });
      const updates: Array<Record<string, unknown>> = [];
      const unsub = client.addSessionUpdateListener(created.sessionId, (u) => updates.push(u));

      // Default permission handler denies safely with cancelled.
      const permRes = await client.prompt({
        sessionId: created.sessionId,
        prompt: [{ type: "text", text: "REQUEST_PERMISSION hello" }],
      });
      expect(permRes.stopReason).toBe("end_turn");
      const textOut = updates
        .filter((u) => u.sessionUpdate === "agent_message_chunk")
        .map((u) => (u.content as { text?: string })?.text ?? "")
        .join("");
      expect(textOut).toContain("permission=cancelled");
      expect(updates.some((u) => u.sessionUpdate === "agent_thought_chunk")).toBe(true);

      // Cancel a slow prompt cleanly.
      const slowPromise = client.prompt({
        sessionId: created.sessionId,
        prompt: [{ type: "text", text: "CANCEL_ME long task" }],
      });
      await new Promise((r) => setTimeout(r, 80));
      await client.cancelAndWait(created.sessionId, slowPromise, 3_000);
      const slowResult = await slowPromise;
      expect(slowResult.stopReason).toBe("cancelled");
      expect(client.closed).toBe(false);

      unsub();
    } finally {
      await client.dispose();
    }
  });

  it("deduplicates concurrent launches for the same sessionKey without single-waiter abort killing peers, and isolates distinct sessions", async () => {
    const dir = makeTempDir();
    const pool = new AcpProcessPool();

    try {
      const slowServer = makeMockServer({
        id: "dedup-srv",
        multiplex: "per-session",
        env: { MOCK_ACP_INIT_DELAY_MS: "150" },
      });

      const ac1 = new AbortController();
      const p1 = pool.acquire(slowServer, { sessionKey: "same-sess", cwd: dir, signal: ac1.signal });
      const p2 = pool.acquire(slowServer, { sessionKey: "same-sess", cwd: dir });
      const p3 = pool.acquire(slowServer, { sessionKey: "same-sess", cwd: dir });

      // Abort caller 1 while in-flight launch for the same session is still pending.
      setTimeout(() => ac1.abort(new Error("caller1 aborted")), 30);
      await expect(p1).rejects.toThrow(/caller1 aborted/);

      // Callers 2 and 3 still share the exact same launched subprocess for that session.
      const [lease2, lease3] = await Promise.all([p2, p3]);
      expect(lease2.mode).toBe("per-session");
      expect(lease2.client).toBe(lease3.client);
      expect(lease2.client.pid).toBe(lease3.client.pid);
      await lease2.release();
      await lease3.release();

      // Per-session mode reuses same sessionKey and isolates distinct sessionKeys.
      const perSessionServer = makeMockServer({
        id: "ps-srv",
        multiplex: "per-session",
      });
      const a1 = await pool.acquire(perSessionServer, { sessionKey: "alpha", cwd: dir });
      const pidAlpha = a1.client.pid;
      await a1.release();

      const a2 = await pool.acquire(perSessionServer, { sessionKey: "alpha", cwd: dir });
      expect(a2.client.pid).toBe(pidAlpha);
      await a2.release();

      const b1 = await pool.acquire(perSessionServer, { sessionKey: "beta", cwd: dir });
      expect(b1.client.pid).not.toBe(pidAlpha);
      await b1.release();

      await pool.releaseSession("ps-srv", "alpha");
      expect(a2.client.closed).toBe(true);
      expect(b1.client.closed).toBe(false);
    } finally {
      await pool.dispose();
    }
  });
});
