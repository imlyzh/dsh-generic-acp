import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface AtomicWriteOptions {
  readonly mode?: number;
  readonly dirMode?: number;
  readonly tmpPrefix?: string;
  readonly platform?: NodeJS.Platform;
}

export function ensureSecureDir(
  dirPath: string,
  mode = 0o700,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === "win32") {
    mkdirSync(dirPath, { recursive: true });
    return;
  }
  mkdirSync(dirPath, { recursive: true, mode });
}

export function safeChmod(
  filePath: string,
  mode: number,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === "win32") return;
  try {
    chmodSync(filePath, mode);
  } catch {
    // Ignore on filesystems that do not support POSIX chmod.
  }
}

/**
 * Atomically write UTF-8 text to disk using a unique temp file in the same directory.
 * Handles POSIX 0o600/0o700 permissions and Windows rename-over-existing nuances.
 */
export function writeFileAtomic(
  filePath: string,
  content: string,
  options: AtomicWriteOptions = {},
): void {
  const mode = options.mode ?? 0o600;
  const dirMode = options.dirMode ?? 0o700;
  const prefix = options.tmpPrefix ?? ".generic-acp";
  const platform = options.platform ?? process.platform;
  const dir = dirname(filePath);
  ensureSecureDir(dir, dirMode, platform);

  const tmpPath = join(dir, `${prefix}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmpPath, content, platform === "win32" ? { encoding: "utf8" } : { encoding: "utf8", mode });
    safeChmod(tmpPath, mode, platform);
    try {
      renameSync(tmpPath, filePath);
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException | undefined)?.code;
      if (platform === "win32" && (code === "EPERM" || code === "EEXIST" || code === "EACCES")) {
        try {
          if (existsSync(filePath)) unlinkSync(filePath);
          renameSync(tmpPath, filePath);
        } catch {
          writeFileSync(filePath, content, { encoding: "utf8" });
          try {
            if (existsSync(tmpPath)) unlinkSync(tmpPath);
          } catch {
            // ignore temp cleanup error
          }
        }
      } else {
        throw renameErr;
      }
    }
    safeChmod(filePath, mode, platform);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

/**
 * Quote a single CLI argument for shell command strings (e.g. hooks.json) across POSIX and Windows.
 */
export function quoteCommandArg(arg: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    // Wrap in double quotes without JSON-doubling Windows path backslashes.
    // Escape embedded double quotes and double any trailing backslashes before closing quote.
    const escaped = arg.replace(/(\\+)"/g, "$1$1\\\"").replace(/(?<!\\)"/g, "\\\"").replace(/(\\+)$/, "$1$1");
    return `"${escaped}"`;
  }
  return `'${arg.replace(/'/g, "'\\''")}'`;
}
