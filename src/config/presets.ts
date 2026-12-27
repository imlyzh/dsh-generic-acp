import { discoverLocalExecutable, type DiscoveryOptions } from "./discovery.js";
import type { AcpServerConfig } from "./schema.js";

export interface AcpServerPreset {
  readonly presetId: string;
  readonly title: string;
  readonly titleZh: string;
  readonly description: string;
  readonly descriptionZh: string;
  readonly homepage: string;
  readonly installHint: string;
  readonly installHintZh: string;
  readonly binaryCandidates: readonly string[];
  readonly companionBinaryCandidates?: readonly string[];
  readonly template: AcpServerConfig;
}

export interface ResolvedAcpServerPreset extends AcpServerPreset {
  readonly detected: boolean;
  readonly detectedPath?: string;
  readonly detectedSource?: "path" | "user-bin";
  readonly companionDetectedPath?: string;
  readonly resolvedTemplate: AcpServerConfig;
}

const PRESET_LIST: AcpServerPreset[] = [
  {
    presetId: "codex",
    title: "Codex (ACP)",
    titleZh: "Codex (ACP)",
    description: "Local Codex ACP binary (`codex-acp`) using your local Codex authentication and config.",
    descriptionZh: "自动查找本机 `codex-acp` 原生程序，复用本机 Codex 登录态与配置。",
    homepage: "https://github.com/zed-industries/codex-acp",
    installHint: "Install `codex-acp` locally (Homebrew, Cargo, GitHub Releases, or global npm/pnpm), or enter its binary path manually.",
    installHintZh: "未检测到本机 `codex-acp`，请先在本机安装（Homebrew / Cargo / GitHub Releases / 全局 npm）或在下方手动填写路径。",
    binaryCandidates: ["codex-acp"],
    companionBinaryCandidates: ["codex"],
    template: {
      id: "codex",
      label: "Codex (ACP)",
      command: "codex-acp",
      args: [],
      env: {},
      providerId: "acp.codex",
      multiplex: "per-session",
      mcpTransport: "auto",
      defaultContextWindow: 220000,
      exposeAsLlm: true,
      exposeAsNativeSubagent: false,
      nativePermission: "reject",
      hiddenModels: [],
      customizationProfile: "codex-isolated",
      includeToolSignatures: true,
      allowedNativeTools: [],
      nativeRefusalLimit: 3,
      scrubHostSecrets: true,
      enabled: true,
      promptTimeoutMs: 600000,
      cancelGraceMs: 10000,
      idleRecycleMs: 300000,
    },
  },
  {
    presetId: "pi",
    title: "Pi (ACP)",
    titleZh: "Pi (ACP)",
    description: "Local Pi Coding Agent ACP adapter (`pi-acp`) over stdio.",
    descriptionZh: "自动查找本机 `pi-acp` 适配器（若本机已装 `pi` CLI，安装 `pi-acp` 后即可直接拉起）。",
    homepage: "https://github.com/svkozak/pi-acp",
    installHint: "Install `pi-acp` globally (e.g. `npm i -g pi-acp` / `pnpm add -g pi-acp`) or specify its local binary path.",
    installHintZh: "未检测到本机 `pi-acp`，请先全局安装 `pi-acp`（如 `npm i -g pi-acp` / `pnpm add -g pi-acp`）或在下方手动填写路径。",
    binaryCandidates: ["pi-acp"],
    companionBinaryCandidates: ["pi"],
    template: {
      id: "pi",
      label: "Pi (ACP)",
      command: "pi-acp",
      args: [],
      env: {},
      providerId: "acp.pi",
      multiplex: "per-session",
      mcpTransport: "auto",
      defaultContextWindow: 200000,
      exposeAsLlm: true,
      exposeAsNativeSubagent: false,
      nativePermission: "reject",
      hiddenModels: [],
      customizationProfile: "none",
      includeToolSignatures: true,
      allowedNativeTools: [],
      nativeRefusalLimit: 3,
      scrubHostSecrets: true,
      enabled: true,
      promptTimeoutMs: 600000,
      cancelGraceMs: 10000,
      idleRecycleMs: 300000,
    },
  },
  {
    presetId: "antigravity",
    title: "Antigravity (ACP)",
    titleZh: "Antigravity (ACP)",
    description: "Local Antigravity CLI (`agy acp`) with per-session isolation and zero-secret-persistence stdio MCP bridge.",
    descriptionZh: "自动查找本机 Antigravity CLI（`agy`），按会话强隔离进程并启用零凭据落盘的 stdio MCP 桥。",
    homepage: "https://agentclientprotocol.com",
    installHint: "Install Antigravity CLI (`agy`) locally or enter its executable path.",
    installHintZh: "未检测到本机 `agy`，请先安装 Antigravity CLI 或在下方手动填写可执行文件路径。",
    binaryCandidates: ["agy"],
    template: {
      id: "agy",
      label: "Antigravity (ACP)",
      command: "agy",
      args: ["acp", "--disable-telemetry"],
      env: {
        AGY_CLI_AUTO_COMPACT_OVERRIDE: "100%",
      },
      providerId: "acp.agy",
      multiplex: "per-session",
      mcpTransport: "stdio-bridge",
      defaultContextWindow: 786432,
      sanitizeToolSchemas: true,
      enableNativeImageGeneration: false,
      exposeAsLlm: true,
      exposeAsNativeSubagent: false,
      nativePermission: "reject",
      hiddenModels: [],
      customizationProfile: "agy-minimal",
      includeToolSignatures: true,
      allowedNativeTools: [],
      nativeRefusalLimit: 3,
      scrubHostSecrets: true,
      enabled: true,
      promptTimeoutMs: 600000,
      cancelGraceMs: 10000,
      idleRecycleMs: 300000,
    },
  },
];

export const BUILTIN_ACP_PRESETS: readonly AcpServerPreset[] = Object.freeze(PRESET_LIST);

export function getBuiltinPreset(presetId: string): AcpServerPreset | undefined {
  return BUILTIN_ACP_PRESETS.find((p) => p.presetId === presetId);
}

/**
 * Resolve all built-in presets against locally installed executables on this machine.
 * Prefills `resolvedTemplate.command` with the discovered local binary path when found.
 */
export function resolveBuiltinPresets(options: DiscoveryOptions = {}): ResolvedAcpServerPreset[] {
  return BUILTIN_ACP_PRESETS.map((preset) => {
    const found = discoverLocalExecutable(preset.binaryCandidates, options);
    const companion = preset.companionBinaryCandidates
      ? discoverLocalExecutable(preset.companionBinaryCandidates, options)
      : undefined;
    const resolvedTemplate: AcpServerConfig = {
      ...preset.template,
      command: found ? found.path : preset.template.command,
      args: [...preset.template.args],
      env: { ...preset.template.env },
      hiddenModels: [...(preset.template.hiddenModels ?? [])],
      allowedNativeTools: [...(preset.template.allowedNativeTools ?? [])],
    };
    return {
      ...preset,
      detected: Boolean(found),
      ...(found ? { detectedPath: found.path, detectedSource: found.source } : {}),
      ...(companion ? { companionDetectedPath: companion.path } : {}),
      resolvedTemplate,
    };
  });
}
