import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, posix, win32 } from "node:path";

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
  const sep = platform === "win32" ? ";" : ":";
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
  const joinPath = platform === "win32" ? win32.join : posix.join;

  if (platform === "win32") {
    const appData = env.APPDATA || joinPath(home, "AppData", "Roaming");
    const localAppData = env.LOCALAPPDATA || joinPath(home, "AppData", "Local");
    return [
      joinPath(home, ".local", "bin"),
      joinPath(home, ".cargo", "bin"),
      joinPath(home, ".volta", "bin"),
      joinPath(home, ".bun", "bin"),
      joinPath(home, "scoop", "shims"),
      joinPath(localAppData, "pnpm"),
      joinPath(appData, "npm"),
      joinPath(localAppData, "Programs", "Antigravity", "bin"),
      joinPath(home, ".pi", "agent", "bin"),
    ];
  }

  if (platform === "darwin") {
    return [
      joinPath(home, ".local", "bin"),
      "/opt/homebrew/bin",
      "/opt/homebrew/sbin",
      "/usr/local/bin",
      joinPath(home, ".cargo", "bin"),
      joinPath(home, ".volta", "bin"),
      joinPath(home, ".bun", "bin"),
      joinPath(home, ".nix-profile", "bin"),
      "/run/current-system/sw/bin",
      "/nix/var/nix/profiles/default/bin",
      joinPath(home, "Library", "pnpm"),
      joinPath(home, ".local", "share", "pnpm"),
      joinPath(home, ".npm-global", "bin"),
      joinPath(home, ".pi", "agent", "bin"),
      joinPath(home, ".antigravity", "bin"),
    ];
  }

  // Linux & other POSIX systems
  return [
    joinPath(home, ".local", "bin"),
    "/usr/local/bin",
    "/home/linuxbrew/.linuxbrew/bin",
    joinPath(home, ".cargo", "bin"),
    joinPath(home, ".volta", "bin"),
    joinPath(home, ".bun", "bin"),
    joinPath(home, ".nix-profile", "bin"),
    "/run/current-system/sw/bin",
    "/nix/var/nix/profiles/default/bin",
    joinPath(home, ".local", "share", "pnpm"),
    joinPath(home, ".npm-global", "bin"),
    joinPath(home, ".pi", "agent", "bin"),
    joinPath(home, ".antigravity", "bin"),
  ];
}

export function buildEnrichedPath(options: DiscoveryOptions = {}): string {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const sep = platform === "win32" ? ";" : ":";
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
