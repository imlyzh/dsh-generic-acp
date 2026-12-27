import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, posix, relative, sep, win32 } from "node:path";
import type { NormalizedAcpServerConfig } from "../config/schema.js";

export const NATIVE_MEDIA_READ_TOOLS: ReadonlySet<string> = new Set(["read_file", "view_file"]);
export const NATIVE_IMAGE_GEN_TOOL = "generate_image";
export const MEDIA_PATH_FIELDS = ["Path", "path", "file_path", "filePath", "AbsolutePath", "absolute_path"] as const;
const offloadedRelative = /^\.system_generated\/steps\/\d+\/media_\d+\.(?:png|jpe?g|webp|gif)$/i;
export const OFFLOADED_MEDIA_TAIL_RE = new RegExp(`(?:^|/)brain/([^/]+)/${offloadedRelative.source.slice(1)}`, "i");
export const SAFE_GENERATED_IMAGE_FILENAME_RE = /^[a-z0-9][a-z0-9._-]{0,127}\.(?:png|jpe?g|webp|gif)$/i;

const controls = /[\x00-\x1f\x7f-\x9f]/;
const drive = /^[a-z]:[\\/]/i;

export function hasUnsafePathSyntax(rawPath: string): boolean {
  if (!rawPath || controls.test(rawPath) || /^[\\/]{2}/.test(rawPath)) return true;
  const rest = rawPath.replace(drive, "");
  return rest.includes(":") || rest.split(/[\\/]/).some(part => part.endsWith(".") || part.endsWith(" "));
}

export function stripFileScheme(raw: string): string | undefined {
  if (!raw || controls.test(raw)) return undefined;
  if (!/^file:/i.test(raw)) return raw;
  // Decode before normalization so URL dot-segment removal cannot conceal traversal.
  const match = /^file:\/\/(?:localhost)?(\/[^?#\\]*)$/i.exec(raw);
  if (!match || /%2f|%5c/i.test(raw)) return undefined;
  try {
    const path = decodeURIComponent(match[1]!).replace(/^\/(?=[a-z]:\/)/i, "");
    return path.startsWith("//") || hasUnsafePathSyntax(path) ? undefined : path;
  } catch {
    return undefined;
  }
}

export const AGY_APP_DATA_DIR_NAME = "antigravity-cli";

export function readAgyDirOverrides(args: readonly string[]): {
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

export function resolveAgyBrainRoots(
  server: Pick<NormalizedAcpServerConfig, "args" | "env">,
  options: { homeDir?: string; platform?: NodeJS.Platform } = {},
): string[] {
  const windows = (options.platform ?? process.platform) === "win32";
  const path = windows ? win32 : posix;
  const { geminiDir, appDataDir } = readAgyDirOverrides(server.args);
  const home = options.homeDir ?? (windows ? server.env.USERPROFILE || server.env.HOME : server.env.HOME) ?? homedir();
  const base = geminiDir ?? ".gemini";
  const app = appDataDir ?? AGY_APP_DATA_DIR_NAME;
  if (hasUnsafePathSyntax(base) || hasUnsafePathSyntax(app) || /[\\/]/.test(app) || app.includes("..")) return [];
  if (path.isAbsolute(base)) return [path.join(base, app, "brain")];
  if (!path.isAbsolute(home) || hasUnsafePathSyntax(home)) return [];
  return [path.join(home, base, app, "brain")];
}

type SessionScope = { sessionId: string; allowedBrainRoots: readonly string[] };
type ToolCall = Record<string, unknown>;

function stableEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => stableEqual(item, b[idx]));
  }
  if (typeof a === "object") {
    const ka = Object.keys(a as Record<string, unknown>);
    const kb = Object.keys(b as Record<string, unknown>);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => Object.hasOwn(b as object, k) && stableEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
  }
  return false;
}

function toolInput(call: ToolCall): ToolCall | undefined {
  if (call.rawInput != null && call.args != null) {
    if (!stableEqual(call.rawInput, call.args)) return undefined;
  }
  const input = call.rawInput ?? call.args;
  return input && typeof input === "object" && !Array.isArray(input) ? input as ToolCall : undefined;
}

function sessionRoots(scope: SessionScope): string[] {
  const id = scope.sessionId;
  if (!id || /[\\/]/.test(id) || hasUnsafePathSyntax(id)) return [];
  return scope.allowedBrainRoots.filter(root => isAbsolute(root) && !hasUnsafePathSyntax(root));
}

// Resolve the trusted root before appending the session ID. Resolving the session
// itself as the trust anchor would allow a linked session directory to escape.
function verifiedImage(
  raw: unknown,
  scope: SessionScope,
  accepts: (relativePath: string) => boolean,
  cwd?: string,
): string | undefined {
  const path = typeof raw === "string" && stripFileScheme(raw);
  if (!path || !isAbsolute(path) || hasUnsafePathSyntax(path) || !/\.(?:png|jpe?g|webp|gif)$/i.test(path)) {
    return undefined;
  }
  const roots = sessionRoots(scope).map(root => ({ root, session: scope.sessionId }));
  if (cwd && isAbsolute(cwd) && !hasUnsafePathSyntax(cwd)) roots.push({ root: cwd, session: "" });
  for (const { root, session } of roots) {
    try {
      const realRoot = realpathSync(root);
      if (session && !lstatSync(join(realRoot, session)).isDirectory()) continue;
      if (!lstatSync(path).isFile()) return undefined;
      const real = realpathSync(path);
      const expectedBase = join(realRoot, session);
      const rel = relative(expectedBase, real);
      if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
      if (!accepts(rel.split(sep).join("/"))) continue;
      const expected = join(expectedBase, rel);
      const match = process.platform === "win32"
        ? real.toLowerCase() === expected.toLowerCase()
        : real === expected;
      if (match) return real;
    } catch {
      // Missing, inaccessible or dangling paths are never eligible.
      continue;
    }
  }
  return undefined;
}

export function matchOffloadedMediaRead(
  toolCall: ToolCall | undefined,
  options: SessionScope & { allowOffloadedMedia: boolean; allowGeneratedImage: boolean },
): string | undefined {
  if (!toolCall) return undefined;
  const name = toolCall.name ?? toolCall.toolName ?? toolCall.title;
  if (typeof name !== "string" || !NATIVE_MEDIA_READ_TOOLS.has(name)) return undefined;
  if (typeof toolCall.kind === "string" && toolCall.kind !== "read" && toolCall.kind !== "other") return undefined;
  const input = toolInput(toolCall);
  if (!input) return undefined;
  const paths = MEDIA_PATH_FIELDS.filter(key => Object.hasOwn(input, key)).map(key => input[key]);
  if (paths.length !== 1) return undefined;
  const verified = verifiedImage(paths[0], options, rel => {
    if (options.allowOffloadedMedia === true && offloadedRelative.test(rel)) return true;
    return options.allowGeneratedImage === true && SAFE_GENERATED_IMAGE_FILENAME_RE.test(rel) && !rel.includes("..");
  });
  if (!verified) return undefined;
  if (Array.isArray(toolCall.locations) && toolCall.locations.length > 0) {
    for (const loc of toolCall.locations) {
      if (!loc || typeof loc !== "object" || typeof (loc as Record<string, unknown>).path !== "string") {
        return undefined;
      }
      const locVerified = verifiedImage((loc as Record<string, unknown>).path, options, rel => {
        if (options.allowOffloadedMedia === true && offloadedRelative.test(rel)) return true;
        return options.allowGeneratedImage === true && SAFE_GENERATED_IMAGE_FILENAME_RE.test(rel) && !rel.includes("..");
      });
      if (!locVerified) return undefined;
      const same = process.platform === "win32"
        ? locVerified.toLowerCase() === verified.toLowerCase()
        : locVerified === verified;
      if (!same) return undefined;
    }
  }
  return verified;
}

const ratios = new Set(["1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9"]);
const generationFields = new Set(["Prompt", "ImageName", "AspectRatio", "ImagePaths"]);

export function matchNativeImageGeneration(
  toolCall: ToolCall | undefined,
  options: SessionScope & { enabled: boolean; cwd?: string },
): { imageName: string; referencePaths: string[] } | undefined {
  if (options.enabled !== true || !toolCall) return undefined;
  if ((toolCall.name ?? toolCall.toolName ?? toolCall.title) !== NATIVE_IMAGE_GEN_TOOL) return undefined;
  const input = toolInput(toolCall);
  if (!input || Object.keys(input).some(key => !generationFields.has(key))) return undefined;
  const { Prompt, ImageName, AspectRatio, ImagePaths = [] } = input;
  if (typeof Prompt !== "string" || !Prompt.trim()) return undefined;
  if (
    typeof ImageName !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(ImageName) ||
    ImageName.includes("..") ||
    ImageName.endsWith(".")
  ) {
    return undefined;
  }
  if (AspectRatio !== undefined && (typeof AspectRatio !== "string" || !ratios.has(AspectRatio))) return undefined;
  if (!Array.isArray(ImagePaths) || ImagePaths.length > 3) return undefined;
  const referencePaths: string[] = [];
  for (const raw of ImagePaths) {
    const real = verifiedImage(raw, options, () => true, options.cwd);
    if (!real) return undefined;
    referencePaths.push(real);
  }
  return { imageName: ImageName, referencePaths };
}
