import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveSpawnInvocation } from "../src/acp/client.js";
import {
  buildEnrichedPath,
  discoverLocalExecutable,
  getPathEnvKey,
  getPathEnvValue,
  setPathEnvValue,
  standardUserBinDirs,
} from "../src/config/discovery.js";
import { quoteCommandArg, writeFileAtomic } from "../src/config/fs-utils.js";

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Cross-platform compatibility (macOS / Linux / Windows)", () => {
  it("handles Windows Path casing without creating duplicate PATH/Path keys", () => {
    const env: NodeJS.ProcessEnv = { Path: "C:\\Windows\\System32", PATHEXT: ".COM;.EXE;.BAT;.CMD" };
    expect(getPathEnvKey(env, "win32")).toBe("Path");
    expect(getPathEnvValue(env, "win32")).toBe("C:\\Windows\\System32");

    setPathEnvValue(env, "C:\\Windows\\System32;C:\\Tools", "win32");
    expect(env.Path).toBe("C:\\Windows\\System32;C:\\Tools");
    expect(env.PATH).toBeUndefined();
  });

  it("returns platform-appropriate user bin directories for win32, darwin, and linux", () => {
    const winDirs = standardUserBinDirs({
      platform: "win32",
      homeDir: "C:\\Users\\dev",
      env: { APPDATA: "C:\\Users\\dev\\AppData\\Roaming", LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local" },
    });
    expect(winDirs.some((d) => d.includes("npm"))).toBe(true);
    expect(winDirs.some((d) => d.includes("pnpm"))).toBe(true);
    expect(winDirs.some((d) => d.includes("scoop"))).toBe(true);
    expect(winDirs.some((d) => d.includes("/opt/homebrew"))).toBe(false);

    const linuxDirs = standardUserBinDirs({ platform: "linux", homeDir: "/home/dev", env: {} });
    expect(linuxDirs).toContain("/home/dev/.local/bin");
    expect(linuxDirs).toContain("/home/linuxbrew/.linuxbrew/bin");
    expect(linuxDirs).not.toContain("/opt/homebrew/bin");

    const macDirs = standardUserBinDirs({ platform: "darwin", homeDir: "/Users/dev", env: {} });
    expect(macDirs).toContain("/opt/homebrew/bin");
    expect(macDirs).toContain("/Users/dev/Library/pnpm");
  });

  it("discovers Windows .cmd shims using Path + PATHEXT even with quoted PATH entries", async () => {
    const root = await mkdtemp(join(tmpdir(), "gacp-win-disc-"));
    tempDirs.push(root);
    const npmBin = join(root, "npm bin");
    mkdirSync(npmBin, { recursive: true });
    const shim = join(npmBin, "my-agent-acp.cmd");
    writeFileSync(shim, "@echo off\r\n", "utf8");

    const found = discoverLocalExecutable(["my-agent-acp"], {
      platform: "win32",
      homeDir: root,
      env: { Path: `"${npmBin}"`, PATHEXT: ".EXE;.CMD;.BAT" },
    });
    expect(found).toEqual({ path: shim, source: "path" });

    const enriched = buildEnrichedPath({
      platform: "win32",
      homeDir: root,
      env: { Path: `${npmBin}` },
    });
    expect(enriched.split(";")[0]).toBe(npmBin);
  });

  it("wraps .cmd and .bat shims via cmd.exe on win32 while spawning binaries directly elsewhere", () => {
    const cmdInv = resolveSpawnInvocation(
      "C:\\Users\\dev\\AppData\\Roaming\\npm\\agent-acp.cmd",
      ["--flag", "hello world"],
      "win32",
      { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    );
    expect(cmdInv.command).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(cmdInv.windowsVerbatimArguments).toBe(true);
    expect(cmdInv.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(cmdInv.args[3]).toContain("agent-acp.cmd");
    expect(cmdInv.args[3]).toContain('"hello world"');

    const exeInv = resolveSpawnInvocation("C:\\Tools\\agent.exe", ["acp"], "win32", {});
    expect(exeInv.command).toBe("C:\\Tools\\agent.exe");
    expect(exeInv.windowsVerbatimArguments).toBe(false);

    const posixInv = resolveSpawnInvocation("/usr/local/bin/agent", ["acp"], "linux", {});
    expect(posixInv.command).toBe("/usr/local/bin/agent");
    expect(posixInv.args).toEqual(["acp"]);
    expect(posixInv.windowsVerbatimArguments).toBe(false);
  });

  it("quotes command paths cleanly on Windows (single backslashes) and POSIX", () => {
    const winQuoted = quoteCommandArg("C:\\Program Files\\nodejs\\node.exe", "win32");
    expect(winQuoted).toBe('"C:\\Program Files\\nodejs\\node.exe"');
    expect(winQuoted).not.toContain("\\\\");

    const posixQuoted = quoteCommandArg("/tmp/it's a path/hook.mjs", "linux");
    expect(posixQuoted).toBe("'/tmp/it'\\''s a path/hook.mjs'");
  });

  it("writeFileAtomic creates parent directories and atomically overwrites existing files", async () => {
    const root = await mkdtemp(join(tmpdir(), "gacp-atomic-"));
    tempDirs.push(root);
    const target = join(root, "nested", "dir", "config.json");
    writeFileAtomic(target, "{\"v\":1}\n");
    expect(readFileSync(target, "utf8")).toBe("{\"v\":1}\n");
    writeFileAtomic(target, "{\"v\":2}\n");
    expect(readFileSync(target, "utf8")).toBe("{\"v\":2}\n");
  });
});
