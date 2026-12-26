import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

export interface DiscoveredExecutable {
  readonly path: string;
  readonly source: "path" | "user-bin";
}

export interface DiscoveryOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly platform?: NodeJS.Platform;
}

const DEFAULT_WIN32_PATHEXT = [".exe", ".cmd", ".bat", ".com"];

export function getPathEnvKey(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== "win32") return "PATH";
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "path") return key;
  }
  return "Path";
}

export function getPathEnvValue(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== "win32") {
    return env.PATH ?? "";
  }
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === "path" && typeof value === "string") {
      return value;
    }
  }
  return "";
}

export function setPathEnvValue(
  env: NodeJS.ProcessEnv,
  value: string,
  platform: NodeJS.Platform = process.platform,
): void {
  const targetKey = getPathEnvKey(env, platform);
  if (platform === "win32") {
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === "path" && key !== targetKey) {
        delete env[key];
      }
    }
  }
  env[targetKey] = value;
}

function normalizeDirForCompare(dir: string, platform: NodeJS.Platform): string {
  const stripped = dir.replace(/^"(.*)"$/, "$1").trim().replace(/[\\/]+$/, "");
  return platform === "win32" ? stripped.toLowerCase() : stripped;
}

function splitPathEntries(rawPath: string, platform: NodeJS.Platform): string[] {
  const sep = platform === "win32" ? ";" : delimiter;
  return rawPath
    .split(sep)
    .map((s) => s.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (platform === "win32") return true;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function getWindowsExtensions(env: NodeJS.ProcessEnv): string[] {
  let raw = "";
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === "pathext" && typeof value === "string") {
      raw = value;
      break;
    }
  }
  if (!raw.trim()) return DEFAULT_WIN32_PATHEXT;
  const exts = raw
    .split(";")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.startsWith("."));
  return exts.length > 0 ? exts : DEFAULT_WIN32_PATHEXT;
}

function candidateFileNames(
  name: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string[] {
  if (platform !== "win32") return [name];
  const exts = getWindowsExtensions(env);
  const lower = name.toLowerCase();
  if (exts.some((ext) => lower.endsWith(ext))) {
    return [name];
  }
  return [...exts.map((ext) => `${name}${ext}`), name];
}

export function standardUserBinDirs(options: DiscoveryOptions = {}): string[] {
  const home = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;

  if (platform === "win32") {
    const appData = env.APPDATA || join(home, "AppData", "Roaming");
    const localAppData = env.LOCALAPPDATA || join(home, "AppData", "Local");
    return [
      join(home, ".local", "bin"),
      join(home, ".cargo", "bin"),
      join(home, ".volta", "bin"),
      join(home, ".bun", "bin"),
      join(home, "scoop", "shims"),
      join(localAppData, "pnpm"),
      join(appData, "npm"),
      join(localAppData, "Programs", "Antigravity", "bin"),
      join(home, ".pi", "agent", "bin"),
    ];
  }

  if (platform === "darwin") {
    return [
      join(home, ".local", "bin"),
      "/opt/homebrew/bin",
      "/opt/homebrew/sbin",
      "/usr/local/bin",
      join(home, ".cargo", "bin"),
      join(home, ".volta", "bin"),
      join(home, ".bun", "bin"),
      join(home, ".nix-profile", "bin"),
      "/run/current-system/sw/bin",
      "/nix/var/nix/profiles/default/bin",
      join(home, "Library", "pnpm"),
      join(home, ".local", "share", "pnpm"),
      join(home, ".npm-global", "bin"),
      join(home, ".pi", "agent", "bin"),
      join(home, ".antigravity", "bin"),
    ];
  }

  // Linux & other POSIX systems
  return [
    join(home, ".local", "bin"),
    "/usr/local/bin",
    "/home/linuxbrew/.linuxbrew/bin",
    join(home, ".cargo", "bin"),
    join(home, ".volta", "bin"),
    join(home, ".bun", "bin"),
    join(home, ".nix-profile", "bin"),
    "/run/current-system/sw/bin",
    "/nix/var/nix/profiles/default/bin",
    join(home, ".local", "share", "pnpm"),
    join(home, ".npm-global", "bin"),
    join(home, ".pi", "agent", "bin"),
    join(home, ".antigravity", "bin"),
  ];
}

export function buildEnrichedPath(options: DiscoveryOptions = {}): string {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const sep = platform === "win32" ? ";" : delimiter;
  const existing = splitPathEntries(getPathEnvValue(env, platform), platform);
  const seen = new Set<string>(existing.map((d) => normalizeDirForCompare(d, platform)));
  const merged = [...existing];
  for (const dir of standardUserBinDirs(options)) {
    const key = normalizeDirForCompare(dir, platform);
    if (!seen.has(key) && existsSync(dir)) {
      seen.add(key);
      merged.push(dir);
    }
  }
  return merged.join(sep);
}

/**
 * Discover a locally installed executable without assuming `npx`.
 * Checks: 1) current PATH (`which`/`where` order) -> 2) standard user/package-manager bin directories.
 */
export function discoverLocalExecutable(
  binaryNames: readonly string[],
  options: DiscoveryOptions = {},
): DiscoveredExecutable | undefined {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const pathDirs = splitPathEntries(getPathEnvValue(env, platform), platform);

  for (const dir of pathDirs) {
    for (const name of binaryNames) {
      for (const fname of candidateFileNames(name, platform, env)) {
        const full = join(dir, fname);
        if (isExecutableFile(full, platform)) {
          return { path: full, source: "path" };
        }
      }
    }
  }

  const seenPath = new Set(pathDirs.map((d) => normalizeDirForCompare(d, platform)));
  for (const dir of standardUserBinDirs(options)) {
    const key = normalizeDirForCompare(dir, platform);
    if (seenPath.has(key)) continue;
    for (const name of binaryNames) {
      for (const fname of candidateFileNames(name, platform, env)) {
        const full = join(dir, fname);
        if (isExecutableFile(full, platform)) {
          return { path: full, source: "user-bin" };
        }
      }
    }
  }

  return undefined;
}

/**
 * Resolve a bare command name to an absolute local binary path when spawning from GUI hosts
 * that start with a minimal PATH.
 */
export function resolveCommandForSpawn(command: string, options: DiscoveryOptions = {}): string {
  const trimmed = command.trim();
  if (!trimmed || isAbsolute(trimmed) || trimmed.includes("/") || trimmed.includes("\\")) {
    return trimmed;
  }
  const found = discoverLocalExecutable([trimmed], options);
  return found ? found.path : trimmed;
}
