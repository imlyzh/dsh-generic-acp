import { readFileSync, statSync } from "node:fs";
import {
  MEDIA_PATH_FIELDS, NATIVE_IMAGE_GEN_TOOL, NATIVE_MEDIA_READ_TOOLS,
  AGY_APP_DATA_DIR_NAME, OFFLOADED_MEDIA_TAIL_RE, SAFE_GENERATED_IMAGE_FILENAME_RE, readAgyDirOverrides,
} from "./media-path-guard.js";
import { ensureSecureDir, quoteCommandArg, writeFileAtomic } from "../config/fs-utils.js";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { NormalizedAcpServerConfig } from "../config/schema.js";

export const MANAGED_AGY_AGENT_NAME = "dsh-bridge";
export const MANAGED_AGY_HOOK_TIMEOUT_SEC = 15;
export const MANAGED_AGY_CLI_DIR_PREFIX = "dsh-generic-acp";
export { AGY_APP_DATA_DIR_NAME };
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
    "description: Minimal bridge agent with default prompts excluded and native tools gated",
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

function buildAgyPreToolDenyScript(enabled: boolean): string {
  // Only route candidates to ACP. The host verifies session state and real paths.
  return [
    "#!/usr/bin/env node",
    `const enabled = ${enabled};`,
    `const fields = ${JSON.stringify(MEDIA_PATH_FIELDS)};`,
    `const reads = ${JSON.stringify([...NATIVE_MEDIA_READ_TOOLS])};`,
    `const generate = ${JSON.stringify(NATIVE_IMAGE_GEN_TOOL)};`,
    `const media = ${OFFLOADED_MEDIA_TAIL_RE};`,
    `const image = ${SAFE_GENERATED_IMAGE_FILENAME_RE};`,
    "function candidate(payload) {",
    "  const name = payload.tool_name ?? payload.toolCall?.name;",
    "  if (name === generate) return enabled;",
    "  if (!reads.includes(name)) return false;",
    "  const args = payload.tool_input ?? payload.toolCall?.args ?? payload.args ?? payload.rawInput;",
    "  if (!args || typeof args !== \"object\" || Array.isArray(args)) return false;",
    "  const paths = fields.filter(key => Object.hasOwn(args, key)).map(key => args[key]);",
    "  if (paths.length !== 1 || typeof paths[0] !== \"string\") return false;",
    "  let path = paths[0];",
    "  if (/^file:/i.test(path)) {",
    "    if (!/^file:\\/\\/(?:localhost)?\\//i.test(path) || /[?#]|%2f|%5c/i.test(path)) return false;",
    "    path = decodeURIComponent(path.replace(/^file:\\/\\/(?:localhost)?/i, \"\"));",
    "  }",
    "  path = path.replaceAll(\"\\\\\", \"/\").replace(/^\\/?[a-z]:\\//i, \"/\");",
    "  if (/[\\x00-\\x1f\\x7f-\\x9f:]|^\\/\\/|[. ](?:\\/|$)/.test(path)) return false;",
    "  const convId = typeof payload.conversationId === \"string\" ? payload.conversationId.trim() : \"\";",
    "  const mediaHit = media.exec(path);",
    "  if (mediaHit) return !convId || mediaHit[1] === convId;",
    "  const tail = /(?:^|\\/)brain\\/([^/]+)\\/([^/]+)$/i.exec(path);",
    "  return enabled && !!tail && (!convId || tail[1] === convId) && image.test(tail[2]) && !tail[2].includes(\"..\");",
    "}",
    "",
    "let done = false;",
    "function finish(ask = false) {",
    "  if (done) return;",
    "  done = true;",
    "  clearTimeout(timer);",
    "  const out = ask",
    "    ? { decision: \"force_ask\" }",
    "    : { decision: \"deny\", reason: \"Native CLI tool is disabled inside DeepSeek Harness. Use the DSH MCP bridge tools instead.\" };",
    "  process.stdout.write(JSON.stringify(out) + \"\\n\");",
    "  process.stdin.destroy();",
    "}",
    "const timer = setTimeout(finish, 1500);",
    "let raw = \"\";",
    "process.stdin.setEncoding(\"utf8\");",
    "process.stdin.on(\"error\", () => finish());",
    "process.stdin.on(\"data\", chunk => {",
    "  raw += chunk;",
    "  if (raw.length > 4194304) finish();",
    "});",
    "process.stdin.on(\"end\", () => {",
    "  try { const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw; finish(candidate(JSON.parse(text))); } catch { finish(); }",
    "});",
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
    enableNativeImageGeneration?: boolean;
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
    const enabled = (options.enableNativeImageGeneration ??
      (server as { enableNativeImageGeneration?: boolean }).enableNativeImageGeneration) === true;
    const nativeTools = [...server.allowedNativeTools];
    const deniedResiduals: string[] = AGY_RESIDUAL_DENY_TOOLS.filter((t) => !allowedLower.has(t));
    if (enabled) {
      nativeTools.push(NATIVE_IMAGE_GEN_TOOL);
      deniedResiduals.push(NATIVE_IMAGE_GEN_TOOL);
    }

    const hookScriptPath = join(dotAgentsDir, "pre-tool-deny.mjs");
    writeIfChanged(hookScriptPath, buildAgyPreToolDenyScript(enabled), 0o700);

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
    writeIfChanged(join(agentDir, "agent.md"), buildAgyAgentMarkdown(nativeTools), 0o600);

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
