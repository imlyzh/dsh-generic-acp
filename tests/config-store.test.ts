import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AcpConfigError,
  DEFAULT_CANCEL_GRACE_MS,
  DEFAULT_IDLE_RECYCLE_MS,
  DEFAULT_PROMPT_TIMEOUT_MS,
  validateServerList,
} from "../src/config/schema.js";
import { AcpConfigStore, loadMergedServerConfigs } from "../src/config/store.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dsh-acp-store-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("validateServerList", () => {
  it("normalizes defaults and preserves acp.-prefixed provider ids", () => {
    const normalized = validateServerList([
      {
        id: "codex",
        label: "Codex ACP",
        command: "codex-acp",
      },
      {
        id: "acp.agy",
        label: "Antigravity ACP",
        command: "my-acp-agent",
        args: ["acp"],
        env: { FOO: "bar" },
        multiplex: "shared",
        mcpTransport: "stdio-bridge",
        exposeAsLlm: true,
        exposeAsNativeSubagent: true,
        nativePermission: "auto",
        models: [{ id: "gemini-pro", name: "Gemini Pro", contextWindow: 1_000_000, reasoningEfforts: ["low", "high"] }],
        idleRecycleMs: 0,
      },
    ]);

    expect(normalized).toHaveLength(2);
    expect(normalized[0]).toMatchObject({
      id: "codex",
      providerId: "acp.codex",
      args: [],
      env: {},
      multiplex: "per-session",
      mcpTransport: "auto",
      exposeAsLlm: true,
      exposeAsNativeSubagent: false,
      nativePermission: "reject",
      enabled: true,
      models: [],
      promptTimeoutMs: DEFAULT_PROMPT_TIMEOUT_MS,
      cancelGraceMs: DEFAULT_CANCEL_GRACE_MS,
      idleRecycleMs: DEFAULT_IDLE_RECYCLE_MS,
    });
    expect(normalized[1]).toMatchObject({
      id: "acp.agy",
      providerId: "acp.agy",
      multiplex: "per-session",
      mcpTransport: "stdio-bridge",
      exposeAsNativeSubagent: true,
      nativePermission: "auto",
      idleRecycleMs: 0,
    });
  });

  it("rejects non-array input, invalid fields, duplicate ids, and duplicate providerIds", () => {
    expect(() => validateServerList({ not: "array" })).toThrowError(AcpConfigError);

    expect(() =>
      validateServerList([
        { id: "bad id!", label: "", command: "", multiplex: "bogus", idleRecycleMs: -5 },
      ]),
    ).toThrowError(AcpConfigError);

    expect(() =>
      validateServerList([
        { id: "dup", label: "One", command: "cmd1" },
        { id: "dup", label: "Two", command: "cmd2" },
      ]),
    ).toThrowError(/duplicate server id/);

    expect(() =>
      validateServerList([
        { id: "a", label: "A", command: "cmd1", providerId: "acp.shared" },
        { id: "b", label: "B", command: "cmd2", providerId: "acp.shared" },
      ]),
    ).toThrowError(/duplicate LLM provider id/);
  });
});

describe("AcpConfigStore", () => {
  it("returns empty non-existent snapshot when config file is missing", () => {
    const dir = makeTempDir();
    const store = new AcpConfigStore(join(dir, "missing.json"));
    const snap = store.load();
    expect(snap).toEqual({
      ok: true,
      filePath: join(dir, "missing.json"),
      exists: false,
      servers: [],
    });
    expect(store.lockedError).toBeUndefined();
  });

  it("persists valid configs atomically with 0o600 permissions and supports upsert/remove", () => {
    const dir = makeTempDir();
    const filePath = join(dir, "nested", "generic-acp.json");
    const store = new AcpConfigStore(filePath);

    const saved = store.save([
      { id: "codex", label: "Codex", command: "codex-acp", args: ["--stdio"] },
    ]);
    expect(saved).toHaveLength(1);
    if (process.platform !== "win32") {
      expect(statSync(filePath).mode & 0o777).toBe(0o600);
    }

    const loaded = store.load();
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.exists).toBe(true);
      expect(loaded.servers[0]?.id).toBe("codex");
    }

    const afterUpsert = store.upsert({ id: "agy", label: "Agy", command: "agy", args: ["acp"] });
    expect(afterUpsert.map((s) => s.id)).toEqual(["codex", "agy"]);

    const afterUpdate = store.upsert({ id: "codex", label: "Codex v2", command: "codex-acp" });
    expect(afterUpdate.find((s) => s.id === "codex")?.label).toBe("Codex v2");

    const afterRemove = store.remove("codex");
    expect(afterRemove.map((s) => s.id)).toEqual(["agy"]);
    if (process.platform !== "win32") {
      expect(statSync(filePath).mode & 0o777).toBe(0o600);
    }
  });

  it("locks writes and refuses to silently overwrite malformed JSON files", () => {
    const dir = makeTempDir();
    const filePath = join(dir, "broken.json");
    const brokenRaw = "{ not valid json !!!";
    writeFileSync(filePath, brokenRaw, "utf8");

    const store = new AcpConfigStore(filePath);
    const snap = store.load();
    expect(snap.ok).toBe(false);
    if (!snap.ok) {
      expect(snap.error.code).toBe("MALFORMED_JSON");
    }
    expect(store.lockedError?.code).toBe("MALFORMED_JSON");

    expect(() => store.save([{ id: "ok", label: "OK", command: "ok" }])).toThrowError(AcpConfigError);
    try {
      store.save([{ id: "ok", label: "OK", command: "ok" }]);
    } catch (err) {
      expect(err).toBeInstanceOf(AcpConfigError);
      expect((err as AcpConfigError).code).toBe("LOCKED_INVALID_FILE");
    }
    expect(() => store.upsert({ id: "ok", label: "OK", command: "ok" })).toThrowError(AcpConfigError);
    expect(() => store.remove("ok")).toThrowError(AcpConfigError);
    expect(readFileSync(filePath, "utf8")).toBe(brokenRaw);
  });

  it("fails closed on a single invalid entry and refuses silent overwrite", () => {
    const dir = makeTempDir();
    const filePath = join(dir, "partial-bad.json");
    const original = JSON.stringify(
      {
        version: 1,
        servers: [
          { id: "good", label: "Good", command: "good-acp" },
          { id: "bad", label: "Bad", command: "" },
        ],
      },
      null,
      2,
    );
    writeFileSync(filePath, original, "utf8");

    const store = new AcpConfigStore(filePath);
    const snap = store.load();
    expect(snap.ok).toBe(false);
    if (!snap.ok) {
      expect(snap.error.code).toBe("INVALID_CONFIG");
    }
    expect(() => store.save([{ id: "good", label: "Good", command: "good-acp" }])).toThrowError(
      /Refusing to overwrite invalid ACP config file/,
    );
    expect(readFileSync(filePath, "utf8")).toBe(original);
  });

  it("supports eta-compatible `agents` alias when reading", () => {
    const dir = makeTempDir();
    const filePath = join(dir, "eta-style.json");
    writeFileSync(
      filePath,
      JSON.stringify({
        agents: [{ id: "eta-agent", label: "Eta Agent", command: "eta-acp", args: ["--acp"] }],
      }),
      "utf8",
    );

    const store = new AcpConfigStore(filePath);
    const snap = store.load();
    expect(snap.ok).toBe(true);
    if (snap.ok) {
      expect(snap.servers).toHaveLength(1);
      expect(snap.servers[0]?.id).toBe("eta-agent");
      expect(snap.servers[0]?.providerId).toBe("acp.eta-agent");
    }
  });

  it("merges inline and file servers via loadMergedServerConfigs and fails closed on file errors", () => {
    const dir = makeTempDir();
    const filePath = join(dir, "merged.json");
    const store = new AcpConfigStore(filePath);
    store.save([{ id: "from-file", label: "File", command: "file-acp" }]);

    const merged = loadMergedServerConfigs(
      [{ id: "from-inline", label: "Inline", command: "inline-acp" }],
      store,
    );
    expect(merged.fileError).toBeUndefined();
    expect(merged.servers.map((s) => s.id)).toEqual(["from-file", "from-inline"]);

    expect(() =>
      loadMergedServerConfigs([{ id: "from-file", label: "Dup", command: "dup-acp" }], store),
    ).toThrowError(AcpConfigError);

    writeFileSync(filePath, "{bad", "utf8");
    const failed = loadMergedServerConfigs(
      [{ id: "from-inline", label: "Inline", command: "inline-acp" }],
      store,
    );
    expect(failed.servers).toEqual([]);
    expect(failed.fileError?.code).toBe("MALFORMED_JSON");
  });
});
