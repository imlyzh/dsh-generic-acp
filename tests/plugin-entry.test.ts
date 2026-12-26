import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import { LlmRuntime } from "@deepseek-ai/dsh-llm";
import { afterEach, describe, expect, it } from "vitest";
import { apply } from "../src/index.js";
import type { DshContext, DshLlmAdapter, SubagentProvider } from "../src/dsh-contracts.js";

const MOCK_SERVER = resolve(process.cwd(), "tests/mock-acp-server.mjs");

function createMockContext() {
  let registeredProviders: string[] = [];
  let registeredAdapter: DshLlmAdapter | undefined;
  let disposedAdapter = false;
  const subagentProviders = new Map<string, SubagentProvider>();
  const emitted: Array<{ event: string; args: unknown[] }> = [];
  const errors: string[] = [];

  const ctx: DshContext = {
    llm: {
      registerAdapter(providers, adapter) {
        registeredProviders = [...providers];
        registeredAdapter = adapter;
        const handle = (() => {
          disposedAdapter = true;
          registeredProviders = [];
        }) as (() => void) & { replace(next: string[]): void };
        handle.replace = (next: string[]) => {
          registeredProviders = [...next];
        };
        return handle;
      },
    },
    subagents: {
      registerProvider(provider) {
        subagentProviders.set(provider.name, provider);
        return () => {
          subagentProviders.delete(provider.name);
        };
      },
    },
    logger: {
      error(msg) {
        errors.push(msg);
      },
    },
    emit(event, ...args) {
      emitted.push({ event, args });
    },
  };

  return {
    ctx,
    getRegisteredProviders: () => registeredProviders,
    getRegisteredAdapter: () => registeredAdapter,
    isDisposedAdapter: () => disposedAdapter,
    subagentProviders,
    emitted,
    errors,
  };
}

describe("Cordis plugin entry apply()", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it("registers both ctx.llm and ctx.subagents providers and live-reloads routes via handle.replace()", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "generic-acp-entry-"));
    const configFile = join(tmp, "generic-acp.json");
    const cacheFile = join(tmp, "cache.json");

    const mock = createMockContext();
    const runtime = apply(mock.ctx, {
      configFilePath: configFile,
      cacheFilePath: cacheFile,
      servers: [
        {
          id: "codex",
          label: "Codex (ACP)",
          command: process.execPath,
          args: [MOCK_SERVER],
          env: {},
          exposeAsLlm: true,
          exposeAsNativeSubagent: true,
        },
      ],
    });
    cleanups.push(async () => {
      await runtime.dispose();
      rmSync(tmp, { recursive: true, force: true });
    });

    expect(mock.getRegisteredProviders()).toEqual(["acp.codex"]);
    expect(mock.subagentProviders.has("acp-codex")).toBe(true);

    // Add a second server on disk and reload live
    runtime.store.upsert({
      id: "agy",
      label: "Antigravity (ACP)",
      command: process.execPath,
      args: [MOCK_SERVER],
      env: {},
      multiplex: "shared",
      mcpTransport: "stdio-bridge",
      exposeAsLlm: true,
      exposeAsNativeSubagent: false,
    });
    const reloaded = runtime.reload();
    expect(reloaded.error).toBeUndefined();
    expect(mock.getRegisteredProviders()).toEqual(["acp.agy", "acp.codex"]);
    expect(mock.subagentProviders.has("acp-codex")).toBe(true);
    expect(mock.subagentProviders.has("acp-agy")).toBe(false);

    await runtime.dispose();
    expect(mock.isDisposedAdapter()).toBe(true);
    expect(mock.subagentProviders.size).toBe(0);
  });

  it("fails closed without crashing when on-disk config JSON is corrupted", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "generic-acp-corrupt-"));
    const configFile = join(tmp, "generic-acp.json");
    writeFileSync(configFile, "{ broken json", "utf8");

    const mock = createMockContext();
    const runtime = apply(mock.ctx, {
      configFilePath: configFile,
      cacheFilePath: join(tmp, "cache.json"),
    });
    cleanups.push(async () => {
      await runtime.dispose();
      rmSync(tmp, { recursive: true, force: true });
    });

    expect(mock.getRegisteredProviders()).toEqual([]);
    expect(mock.errors.length).toBeGreaterThan(0);
    expect(runtime.store.lockedError).toBeDefined();
  });

  it("passes live DSH 0.4.0-alpha.1 LlmRuntime registration, listModels, prepareCall, and stream", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "generic-acp-real-llm-"));
    const ctx = new Context();
    await ctx.plugin(LlmRuntime);
    await ctx.start?.();

    const runtime = apply(ctx as unknown as DshContext, {
      configFilePath: join(tmp, "generic-acp.json"),
      cacheFilePath: join(tmp, "cache.json"),
      servers: [
        {
          id: "real-rt",
          label: "Real Runtime ACP",
          command: process.execPath,
          args: [MOCK_SERVER],
          env: { MOCK_ACP_CAP_HTTP: "1" },
          multiplex: "per-session",
          mcpTransport: "auto",
          exposeAsLlm: true,
        },
      ],
    });
    cleanups.push(async () => {
      await runtime.dispose();
      await ctx.stop?.();
      rmSync(tmp, { recursive: true, force: true });
    });

    const llm = (ctx as unknown as { llm: LlmRuntime }).llm;
    expect(llm.listProviders()).toEqual([{ id: "acp.real-rt", name: "Real Runtime ACP" }]);
    const models = await llm.listModels("acp.real-rt");
    expect(models.length).toBeGreaterThan(0);

    const prepared = await llm.prepareCall({ provider: "acp.real-rt", model: models[0]!.id });
    const chunks = [];
    for await (const chunk of prepared.stream({
      ...prepared.config,
      messages: [{ role: "user", content: [{ type: "text", text: "Hello DSH 0.4.0" }] }],
    })) {
      chunks.push(chunk);
    }
    const text = chunks
      .filter((c) => c.type === "text-delta")
      .map((c) => (c as { text: string }).text)
      .join("");
    expect(text).toContain("Hello DSH 0.4.0");
    expect(chunks.at(-1)).toMatchObject({ type: "finish", reason: { kind: "stop" } });
  });
});
