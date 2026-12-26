import { readFileSync, statSync } from "node:fs";
import { ensureSecureDir, quoteCommandArg, writeFileAtomic } from "../config/fs-utils.js";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { NormalizedAcpServerConfig } from "../config/schema.js";

export const MANAGED_AGY_AGENT_NAME = "dsh-bridge";
export const MANAGED_AGY_HOOK_TIMEOUT_SEC = 15;
export const MANAGED_AGY_CLI_DIR_PREFIX = "dsh-generic-acp";
export const AGY_APP_DATA_DIR_NAME = "antigravity-cli";
export const AGY_STRIPPED_SETTINGS_KEYS = ["permissions", "toolPermission"] as const;
const MAX_AGY_SOURCE_SETTINGS_BYTES = 1_048_576;

const AGY_RESIDUAL_DENY_TOOLS = [
  "read_file",
  "view_file",
  "manage_task",
  "list_resources",
  "read_resource",
] as const;

const DSH_HOST_SECRET_PATTERNS: readonly RegExp[] = [
  /^DEEPSEEK_API_KEY$/i,
  /^DEEPSEEK_ACCOUNT_/i,
  /^DSH_.*(API_KEY|SECRET|TOKEN|PASSWORD|ACCOUNT_)/i,
  /^DSH_OPENCODE_GO_/i,
  /^MAGPIE_GATEWAY_KEY$/i,
];

const PROTECTED_BRIDGE_ENV_PREFIX = "DSH_GENERIC_ACP_MCP_";

/**
 * Scrub DSH-host credential environment variables before spawning a third-party ACP subprocess,
 * while always preserving explicit entries declared in `serverEnv` and our own MCP bridge env vars.
 */
export function scrubHostEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  explicitEnv: Record<string, string> = {},
  scrubEnabled = true,
): NodeJS.ProcessEnv {
  if (!scrubEnabled) {
    return { ...baseEnv, ...explicitEnv };
  }
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (key.startsWith(PROTECTED_BRIDGE_ENV_PREFIX)) {
      out[key] = value;
      continue;
    }
    if (DSH_HOST_SECRET_PATTERNS.some((re) => re.test(key))) {
      continue;
    }
    out[key] = value;
  }
  const win32 = process.platform === "win32";
  for (const [key, value] of Object.entries(explicitEnv)) {
    if (win32) {
      const lower = key.toLowerCase();
      for (const existingKey of Object.keys(out)) {
        if (existingKey.toLowerCase() === lower && existingKey !== key) {
          delete out[existingKey];
        }
      }
    }
    out[key] = value;
  }
  return out;
}

function writeIfChanged(filePath: string, content: string, mode = 0o600): void {
  try {
    const existing = readFileSync(filePath, "utf8");
    if (existing === content) return;
  } catch {
    // file does not exist yet
  }
  writeFileAtomic(filePath, content, { mode, tmpPrefix: ".generic-acp-prof" });
}

export interface PreparedCustomizationProfile {
  readonly extraArgs: string[];
  readonly extraEnv: Record<string, string>;
  readonly profileDir?: string;
  /** Path to the isolated CLI `settings.json` materialized for `--cli_dir_name` when active. */
  readonly isolatedSettingsPath?: string;
  /** Optional preferred session mode value (e.g. `read-only` for `codex-isolated`) if advertised by server. */
  readonly preferredMode?: string;
}

function hasCliFlag(args: readonly string[], names: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === "--") break;
    if (names.some((name) => arg === name || arg.startsWith(`${name}=`))) {
      return true;
    }
  }
  return false;
}

function isSafePathSegment(segment: string): boolean {
  return Boolean(segment) && segment !== "." && !segment.includes("..") && !/[/\\\0]/.test(segment);
}

function readAgyDirOverrides(args: readonly string[]): {
  geminiDir?: string;
  appDataDir?: string;
  cliDirName?: string;
} {
  const out: { geminiDir?: string; appDataDir?: string; cliDirName?: string } = {};
  const defs: Array<{ key: keyof typeof out; names: readonly string[] }> = [
    { key: "geminiDir", names: ["--gemini-dir", "--gemini_dir"] },
    { key: "appDataDir", names: ["--app-data-dir", "--app_data_dir"] },
    { key: "cliDirName", names: ["--cli_dir_name", "--cli-dir-name"] },
  ];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === "--") break;
    let consumedNext = false;
    for (const def of defs) {
      for (const name of def.names) {
        if (arg === name) {
          const next = args[i + 1]?.trim();
          if (next && !next.startsWith("-")) {
            out[def.key] = next;
            consumedNext = true;
          }
        } else if (arg.startsWith(`${name}=`)) {
          const val = arg.slice(name.length + 1).trim();
          if (val) out[def.key] = val;
        }
      }
    }
    if (consumedNext) i += 1;
  }
  return out;
}

/** Build sanitized isolated CLI settings JSON text (fail-closed to `{}` on unreadable/invalid source). */
export function buildIsolatedAgySettingsText(sourceText?: string): string {
  if (sourceText === undefined) return "{}\n";
  const normalized = sourceText.charCodeAt(0) === 0xfeff ? sourceText.slice(1) : sourceText;
  let parsed: unknown;
  try {
    parsed = JSON.parse(normalized);
  } catch {
    return "{}\n";
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return "{}\n";
  }
  const copy: Record<string, unknown> = { ...(parsed as Record<string, unknown>) };
  for (const key of AGY_STRIPPED_SETTINGS_KEYS) {
    delete copy[key];
  }
  return JSON.stringify(copy, null, 2) + "\n";
}

function readBoundedSettingsFile(filePath: string): string | undefined {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size > MAX_AGY_SOURCE_SETTINGS_BYTES) return undefined;
    const text = readFileSync(filePath, "utf8");
    return Buffer.byteLength(text, "utf8") <= MAX_AGY_SOURCE_SETTINGS_BYTES ? text : undefined;
  } catch {
    return undefined;
  }
}

export function resolveProfilesBaseDir(): string {
  const base = process.env.DSH_HOME?.trim() || join(homedir(), ".dsh");
  return join(base, "generic-acp-profiles");
}

function buildAgyAgentMarkdown(allowedNativeTools: readonly string[]): string {
  // Keep minimal `read_file` declared (strictly gated by PreToolUse hook unless allowlisted)
  // so agy keeps tool-calling plumbing active for session MCP bridges.
  const toolSet = new Set<string>(["read_file", ...allowedNativeTools.map((t) => t.trim()).filter(Boolean)]);
  const toolsBlock = ["tools:", ...[...toolSet].map((t) => `  - ${t}`)];
  return [
    "---",
    `name: ${MANAGED_AGY_AGENT_NAME}`,
    "description: Minimal DeepSeek Harness bridge agent with default prompts excluded and native tools gated",
    "mainAgent: true",
    "subagent: false",
    "excludeDefaultComponents: true",
    "inheritCustomizations: false",
    "inheritMcp: false",
    ...toolsBlock,
    "hooks:",
    "  - ../../hooks.json",
    "---",
    "",
  ].join("\n");
}

function buildAgyPreToolDenyScript(): string {
  return [
    "#!/usr/bin/env node",
    "process.stdout.write(JSON.stringify({",
    "  decision: \"deny\",",
    "  reason: \"Native CLI tool is disabled inside DeepSeek Harness. Use the DSH MCP bridge tools instead.\",",
    "}) + \"\\n\");",
  ].join("\n") + "\n";
}

/**
 * Materialize optional CLI customization profile files/args/env into the plugin cache directory
 * (zero writes to the user workspace or user CLI login directory).
 */
export function prepareCustomizationProfile(
  server: NormalizedAcpServerConfig,
  options: {
    profilesBaseDir?: string;
    homeDir?: string;
    nodeExecutable?: string;
    isElectron?: boolean;
    platform?: NodeJS.Platform;
  } = {},
): PreparedCustomizationProfile {
  if (server.customizationProfile === "none") {
    return { extraArgs: [], extraEnv: {} };
  }

  if (server.customizationProfile === "codex-isolated") {
    const extraEnv: Record<string, string> = {};
    if (server.env.CODEX_ACP_PROMPT_SUGGESTIONS === undefined) {
      // Disable wasted post-turn hidden suggestion LLM calls inside codex-acp.
      extraEnv.CODEX_ACP_PROMPT_SUGGESTIONS = "false";
    }
    return {
      extraArgs: [],
      extraEnv,
      preferredMode: "read-only",
    };
  }

  if (server.customizationProfile === "agy-minimal") {
    const safeId = server.id.replace(/[^a-zA-Z0-9._-]/g, "_");
    const baseDir = options.profilesBaseDir ?? resolveProfilesBaseDir();
    const profileDir = join(baseDir, safeId);
    const dotAgentsDir = join(profileDir, ".agents");
    const agentDir = join(dotAgentsDir, "agents", MANAGED_AGY_AGENT_NAME);
    ensureSecureDir(agentDir, 0o700);

    const allowedLower = new Set(server.allowedNativeTools.map((t) => t.toLowerCase()));
    const deniedResiduals = AGY_RESIDUAL_DENY_TOOLS.filter((t) => !allowedLower.has(t));

    const hookScriptPath = join(dotAgentsDir, "pre-tool-deny.mjs");
    writeIfChanged(hookScriptPath, buildAgyPreToolDenyScript(), 0o700);

    const platform = options.platform ?? process.platform;
    const nodeExec = options.nodeExecutable ?? process.execPath;
    const isElectron =
      options.isElectron ?? Boolean((process.versions as Record<string, string | undefined>).electron);
    const baseNodeCmd = `${quoteCommandArg(nodeExec, platform)} ${quoteCommandArg(hookScriptPath, platform)}`;
    const hookCommand = isElectron
      ? platform === "win32"
        ? `set ELECTRON_RUN_AS_NODE=1&& ${baseNodeCmd}`
        : `ELECTRON_RUN_AS_NODE=1 ${baseNodeCmd}`
      : baseNodeCmd;

    const hooksDoc = {
      hooks: {
        PreToolUse:
          deniedResiduals.length > 0
            ? [
                {
                  matcher: deniedResiduals.join("|"),
                  hooks: [
                    {
                      type: "command",
                      command: hookCommand,
                      timeout: MANAGED_AGY_HOOK_TIMEOUT_SEC,
                    },
                  ],
                },
              ]
            : [],
      },
    };
    writeIfChanged(join(dotAgentsDir, "hooks.json"), JSON.stringify(hooksDoc, null, 2) + "\n", 0o600);
    writeIfChanged(join(agentDir, "agent.md"), buildAgyAgentMarkdown(server.allowedNativeTools), 0o600);

    const extraArgs: string[] = [];
    if (!hasCliFlag(server.args, ["--include-default-customizations", "--include_default_customizations"])) {
      extraArgs.push("--include-default-customizations=false");
    }
    if (!hasCliFlag(server.args, ["--agent"])) {
      extraArgs.push("--add-dir", profileDir, "--agent", MANAGED_AGY_AGENT_NAME);
    }

    let isolatedSettingsPath: string | undefined;
    if (!hasCliFlag(server.args, ["--cli_dir_name", "--cli-dir-name"])) {
      const overrides = readAgyDirOverrides(server.args);
      const safeCliSegment = server.id.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^[._-]+/, "") || "agent";
      const managedCliDirName = `${MANAGED_AGY_CLI_DIR_PREFIX}-${safeCliSegment}`;
      const effectiveHome =
        options.homeDir ??
        (platform === "win32" ? server.env.USERPROFILE || server.env.HOME : server.env.HOME) ??
        homedir();
      const geminiDir = overrides.geminiDir
        ? isAbsolute(overrides.geminiDir)
          ? overrides.geminiDir
          : join(effectiveHome, overrides.geminiDir)
        : join(effectiveHome, ".gemini");
      const appDataDirName =
        overrides.appDataDir && isSafePathSegment(overrides.appDataDir)
          ? overrides.appDataDir
          : AGY_APP_DATA_DIR_NAME;
      const appDataDir = join(geminiDir, appDataDirName);
      const targetDir = join(appDataDir, managedCliDirName);
      ensureSecureDir(targetDir, 0o700);
      const sourceSettings = readBoundedSettingsFile(join(appDataDir, "settings.json"));
      isolatedSettingsPath = join(targetDir, "settings.json");
      writeIfChanged(isolatedSettingsPath, buildIsolatedAgySettingsText(sourceSettings), 0o600);
      extraArgs.push("--cli_dir_name", managedCliDirName);
    }

    const extraEnv: Record<string, string> = {};
    if (server.env.AGY_CLI_AUTO_COMPACT_OVERRIDE === undefined) {
      extraEnv.AGY_CLI_AUTO_COMPACT_OVERRIDE = "100%";
    }

    return { extraArgs, extraEnv, profileDir, isolatedSettingsPath };
  }

  return { extraArgs: [], extraEnv: {} };
}
