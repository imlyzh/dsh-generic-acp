import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { AcpProcessPool } from "../src/acp/process-pool.js";
import {
  buildIsolatedAgySettingsText,
  MANAGED_AGY_AGENT_NAME,
  MANAGED_AGY_CLI_DIR_PREFIX,
  prepareCustomizationProfile,
  scrubHostEnvironment,
} from "../src/acp/profiles.js";
import { PerSessionMcpBridge } from "../src/bridge/mcp-server.js";
import { AcpCatalogService } from "../src/catalog/catalog.js";
import { validateServerList, type AcpServerConfig, type NormalizedAcpServerConfig } from "../src/config/schema.js";

function normalizeServerConfig(raw: Partial<AcpServerConfig>): NormalizedAcpServerConfig {
  return validateServerList([raw])[0]!;
}
import { GenericAcpLlmAdapter } from "../src/llm/adapter.js";
import { buildFullPrompt, buildToolSignaturesBlock } from "../src/llm/transcript.js";
import type { StreamChunk } from "../src/dsh-contracts.js";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const MOCK_SERVER = resolve(HERE, "mock-acp-server.mjs");

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function collectStream(stream: AsyncIterable<StreamChunk>): Promise<{ text: string; chunks: StreamChunk[] }> {
  let text = "";
  const chunks: StreamChunk[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
    if (chunk.type === "text-delta") text += chunk.text;
  }
  return { text, chunks };
}

describe("Customization profiles, secret scrubbing, and prompt policies (v0.3.0)", () => {
  it("scrubHostEnvironment strips DSH host secrets while keeping bridge secrets and explicit overrides", () => {
    const scrubbed = scrubHostEnvironment(
      {
        PATH: "/usr/bin:/bin",
        HOME: "/home/tester",
        DEEPSEEK_API_KEY: "dummy-deepseek-key-for-test",
        DSH_OPENAI_ACCOUNT_TOKEN: "tok-secret",
        MAGPIE_GATEWAY_KEY: "gw-secret",
        DSH_GENERIC_ACP_MCP_TOKEN: "bridge-tok",
        NORMAL_VAR: "keep-me",
      },
      {
        DEEPSEEK_API_KEY: "explicit-override",
        CUSTOM_FLAG: "1",
      },
    );

    expect(scrubbed.PATH).toBe("/usr/bin:/bin");
    expect(scrubbed.HOME).toBe("/home/tester");
    expect(scrubbed.NORMAL_VAR).toBe("keep-me");
    expect(scrubbed.DSH_GENERIC_ACP_MCP_TOKEN).toBe("bridge-tok");
    expect(scrubbed.DSH_OPENAI_ACCOUNT_TOKEN).toBeUndefined();
    expect(scrubbed.MAGPIE_GATEWAY_KEY).toBeUndefined();
    expect(scrubbed.DEEPSEEK_API_KEY).toBe("explicit-override");
    expect(scrubbed.CUSTOM_FLAG).toBe("1");
  });

  it("prepareCustomizationProfile generates agy-minimal managed agent + working PreToolUse deny hook", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "dsh-gacp-prof-"));
    tempDirs.push(baseDir);
    const fakeHome = await mkdtemp(join(tmpdir(), "dsh-gacp-home-"));
    tempDirs.push(fakeHome);
    const appDataDir = join(fakeHome, ".gemini", "antigravity-cli");
    mkdirSync(appDataDir, { recursive: true });
    writeFileSync(
      join(appDataDir, "settings.json"),
      JSON.stringify({
        permissions: { allow: ["mcp(dsh-tools/run_code)"], deny: ["bash"] },
        toolPermission: "always-proceed",
        trustedWorkspaces: ["/tmp/work"],
        customModels: [{ id: "m1" }],
      }),
      "utf8",
    );

    const server = normalizeServerConfig({
      id: "agy-test",
      label: "AGY Test",
      command: "agy",
      args: ["acp"],
      customizationProfile: "agy-minimal",
      allowedNativeTools: ["generate_image"],
    });

    const prepared = prepareCustomizationProfile(server, { profilesBaseDir: baseDir, homeDir: fakeHome });
    expect(prepared.profileDir).toBe(join(baseDir, "agy-test"));
    const expectedCliDir = `${MANAGED_AGY_CLI_DIR_PREFIX}-agy-test`;
    expect(prepared.extraArgs).toEqual([
      "--include-default-customizations=false",
      "--add-dir",
      join(baseDir, "agy-test"),
      "--agent",
      MANAGED_AGY_AGENT_NAME,
      "--cli_dir_name",
      expectedCliDir,
    ]);
    expect(prepared.isolatedSettingsPath).toBe(join(appDataDir, expectedCliDir, "settings.json"));
    const isolatedSettings = JSON.parse(readFileSync(prepared.isolatedSettingsPath!, "utf8")) as Record<string, unknown>;
    expect(isolatedSettings.permissions).toBeUndefined();
    expect(isolatedSettings.toolPermission).toBeUndefined();
    expect(isolatedSettings.trustedWorkspaces).toEqual(["/tmp/work"]);
    expect(isolatedSettings.customModels).toEqual([{ id: "m1" }]);
    expect(prepared.extraEnv.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe("100%");

    const agentMd = readFileSync(join(baseDir, "agy-test", ".agents", "agents", MANAGED_AGY_AGENT_NAME, "agent.md"), "utf8");
    expect(agentMd).toContain("excludeDefaultComponents: true");
    expect(agentMd).toContain("inheritCustomizations: false");
    expect(agentMd).toContain("inheritMcp: false");
    expect(agentMd).toContain("  - generate_image");

    const hooksJson = JSON.parse(readFileSync(join(baseDir, "agy-test", ".agents", "hooks.json"), "utf8")) as {
      hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string; timeout: number }> }> };
    };
    expect(hooksJson.hooks.PreToolUse).toHaveLength(1);
    expect(hooksJson.hooks.PreToolUse[0].matcher).toContain("read_file");
    expect(hooksJson.hooks.PreToolUse[0].matcher).not.toContain("generate_image");
    expect(hooksJson.hooks.PreToolUse[0].hooks[0].timeout).toBe(15);

    const hookScript = join(baseDir, "agy-test", ".agents", "pre-tool-deny.mjs");
    expect(existsSync(hookScript)).toBe(true);
    const out = execFileSync(process.execPath, [hookScript], { encoding: "utf8" });
    expect(JSON.parse(out)).toMatchObject({ decision: "deny" });

    // Respects explicit user flags without duplicating them
    const withExplicitAgent = normalizeServerConfig({
      id: "agy-custom",
      label: "AGY Custom",
      command: "agy",
      args: ["acp", "--agent", "mine", "--include-default-customizations=true", "--cli_dir_name", "user-dir"],
      customizationProfile: "agy-minimal",
    });
    const prepared2 = prepareCustomizationProfile(withExplicitAgent, { profilesBaseDir: baseDir, homeDir: fakeHome });
    expect(prepared2.extraArgs).toEqual([]);
    expect(prepared2.isolatedSettingsPath).toBeUndefined();

    // Fail-closed isolated settings helper on missing/corrupt source JSON and UTF-8 BOM handling
    expect(JSON.parse(buildIsolatedAgySettingsText(undefined))).toEqual({});
    expect(JSON.parse(buildIsolatedAgySettingsText("{not-json"))).toEqual({});
    expect(JSON.parse(buildIsolatedAgySettingsText("\uFEFF{\"permissions\":{},\"auth\":\"ok\"}"))).toEqual({ auth: "ok" });
  });

  it("prepareCustomizationProfile configures codex-isolated env and preferredMode without overriding server.env", () => {
    const server = normalizeServerConfig({
      id: "codex-test",
      label: "Codex Test",
      command: "codex-acp",
      customizationProfile: "codex-isolated",
    });
    const prepared = prepareCustomizationProfile(server);
    expect(prepared.extraArgs).toEqual([]);
    expect(prepared.extraEnv.CODEX_ACP_PROMPT_SUGGESTIONS).toBe("false");
    expect(prepared.preferredMode).toBe("read-only");

    const customEnv = normalizeServerConfig({
      id: "codex-override",
      label: "Codex Override",
      command: "codex-acp",
      env: { CODEX_ACP_PROMPT_SUGGESTIONS: "true" },
      customizationProfile: "codex-isolated",
    });
    const prepared2 = prepareCustomizationProfile(customEnv);
    expect(prepared2.extraEnv.CODEX_ACP_PROMPT_SUGGESTIONS).toBeUndefined();
  });

  it("builds concise <dsh-tool-signatures> and embeds policyPrompt + allowedNativeTools in <dsh-acp-policy>", () => {
    const tools = [
      {
        name: "run_code",
        description: "Execute code",
        parameters: {
          type: "object",
          properties: {
            code: { type: "string" },
            description: { type: "string" },
            sandbox_permissions: { type: "string", enum: ["workspace-write", "danger-full-access"] },
            timeoutMs: { type: "number" },
          },
          required: ["code", "description"],
        },
      },
    ];

    const sigs = buildToolSignaturesBlock(tools);
    expect(sigs).toContain("<dsh-tool-signatures>");
    expect(sigs).toContain("- run_code(code: string, description: string, sandbox_permissions?: \"workspace-write\"|\"danger-full-access\", timeoutMs?: number)");

    const full = buildFullPrompt({
      mcpServerName: "dsh-tools-test",
      tools,
      messages: [{ role: "user", content: "hello" }],
      includeToolSignatures: true,
      policyPrompt: "Always reply in concise Chinese.",
      allowedNativeTools: ["generate_image"],
    });
    expect(full[0].text).toContain("<dsh-tool-signatures>");
    expect(full[0].text).toContain("Always reply in concise Chinese.");
    expect(full[0].text).toContain("generate_image");

    const withoutSigs = buildFullPrompt({
      mcpServerName: "dsh-tools-test",
      tools,
      messages: [{ role: "user", content: "hello" }],
      includeToolSignatures: false,
    });
    expect(withoutSigs[0].text).not.toContain("<dsh-tool-signatures>");
  });

  it("validates new v0.3.0 schema fields and rejects out-of-range values", () => {
    const norm = normalizeServerConfig({
      id: "s1",
      label: "S1",
      command: "echo",
      allowedNativeTools: [" generate_image ", "generate_image", ""],
      nativeRefusalLimit: 0,
      policyPrompt: "  Stay focused  ",
      includeToolSignatures: false,
      scrubHostSecrets: false,
      customizationProfile: "codex-isolated",
    });
    expect(norm.allowedNativeTools).toEqual(["generate_image"]);
    expect(norm.nativeRefusalLimit).toBe(0);
    expect(norm.policyPrompt).toBe("Stay focused");
    expect(norm.includeToolSignatures).toBe(false);
    expect(norm.scrubHostSecrets).toBe(false);
    expect(norm.customizationProfile).toBe("codex-isolated");

    expect(() =>
      normalizeServerConfig({ id: "bad1", label: "B1", command: "echo", customizationProfile: "unknown" as never }),
    ).toThrow(/customizationProfile/);
    expect(() =>
      normalizeServerConfig({ id: "bad2", label: "B2", command: "echo", nativeRefusalLimit: -1 }),
    ).toThrow(/nativeRefusalLimit/);
  });

  it("enforces secret scrubbing, codex-isolated read-only mode, allowedNativeTools, and nativeRefusalLimit circuit breaker end-to-end", async () => {
    const prevDeepseekKey = process.env.DEEPSEEK_API_KEY;
    process.env.DEEPSEEK_API_KEY = "dummy-host-key-must-not-leak";
    const pool = new AcpProcessPool();
    const bridge = new PerSessionMcpBridge();
    const catalog = new AcpCatalogService({ probeTtlMs: 60_000 });
    const adapter = new GenericAcpLlmAdapter({ pool, bridge, catalog });

    try {
      const server = normalizeServerConfig({
        id: "e2e-policy",
        label: "E2E Policy",
        command: process.execPath,
        args: [MOCK_SERVER],
        env: { MOCK_ACP_EXPOSE_MODE: "1" },
        multiplex: "per-session",
        mcpTransport: "http",
        customizationProfile: "codex-isolated",
        scrubHostSecrets: true,
        allowedNativeTools: ["generate_image"],
        nativeRefusalLimit: 2,
        policyPrompt: "Strict bridge policy.",
      });
      adapter.setServers([server]);

      // 1. Verify host secret scrubbed, CODEX_ACP_PROMPT_SUGGESTIONS=false injected, mode switched to read-only, and allowlisted native tool permitted
      const res1 = await collectStream(
        adapter.stream({
          provider: server.providerId,
          model: "mock-pro",
          sessionId: "sess-ok",
          messages: [
            {
              role: "user",
              content: "ECHO_ENV:DEEPSEEK_API_KEY ECHO_ENV:CODEX_ACP_PROMPT_SUGGESTIONS ECHO_MODE REQUEST_PERM_N:generate_image:2",
            },
          ],
        }),
      );
      expect(res1.text).toContain("env:DEEPSEEK_API_KEY=UNSET");
      expect(res1.text).toContain("env:CODEX_ACP_PROMPT_SUGGESTIONS=false");
      expect(res1.text).toContain("mode=read-only");
      expect(res1.text).toContain("permN=allow-once,allow-once");

      // 2. Verify repeated unauthorized native tool calls trip ACP_NATIVE_TOOL_REFUSED circuit breaker
      const res2 = await collectStream(
        adapter.stream({
          provider: server.providerId,
          model: "mock-pro",
          sessionId: "sess-trip",
          messages: [
            {
              role: "user",
              content: "REQUEST_PERM_N:run_command:3",
            },
          ],
        }),
      );
      const finish = res2.chunks.find((c) => c.type === "finish");
      expect(finish).toBeDefined();
      expect(finish && finish.type === "finish" ? finish.reason.kind : "").toBe("error");
      if (finish && finish.type === "finish" && finish.reason.kind === "error") {
        expect(finish.reason.failure.code).toBe("ACP_NATIVE_TOOL_REFUSED");
        expect(finish.reason.failure.message).toContain("run_command");
      }
    } finally {
      if (prevDeepseekKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevDeepseekKey;
      await adapter.dispose();
      await pool.dispose();
      await bridge.stop();
    }
  });
});
