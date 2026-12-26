import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverLocalExecutable, resolveCommandForSpawn } from "../src/config/discovery.js";
import { BUILTIN_ACP_PRESETS, resolveBuiltinPresets } from "../src/config/presets.js";

function makeExe(filePath: string): void {
  if (process.platform === "win32") {
    writeFileSync(filePath, "@echo off\r\nexit /b 0\r\n", "utf8");
  } else {
    writeFileSync(filePath, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(filePath, 0o755);
  }
}

describe("Local native ACP agent discovery (PATH + user bin dirs, no npx)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("presets never default to npx", () => {
    for (const p of BUILTIN_ACP_PRESETS) {
      expect(p.template.command).not.toBe("npx");
    }
  });

  it("prefers PATH (`which` order), falls back to standard user bin dirs, and resolves presets cleanly", () => {
    const home = mkdtempSync(join(tmpdir(), "generic-acp-disc-"));
    tempDirs.push(home);

    const customPathDir = join(home, "custom-bin");
    const localBin = join(home, ".local", "bin");
    mkdirSync(customPathDir, { recursive: true });
    mkdirSync(localBin, { recursive: true });

    const ext = process.platform === "win32" ? ".cmd" : "";
    const codexInPath = join(customPathDir, `codex-acp${ext}`);
    const agyInUserBin = join(localBin, `agy${ext}`);
    const piInUserBin = join(localBin, `pi${ext}`);
    makeExe(codexInPath);
    makeExe(agyInUserBin);
    makeExe(piInUserBin);

    const opts = {
      env: process.platform === "win32"
        ? { Path: customPathDir, PATHEXT: ".EXE;.CMD;.BAT" }
        : { PATH: [customPathDir, "/usr/bin", "/bin"].join(delimiter) },
      homeDir: home,
    };

    expect(discoverLocalExecutable(["codex-acp"], opts)).toEqual({ path: codexInPath, source: "path" });
    expect(discoverLocalExecutable(["agy"], opts)).toEqual({ path: agyInUserBin, source: "user-bin" });
    expect(resolveCommandForSpawn("agy", opts)).toBe(agyInUserBin);

    const resolved = resolveBuiltinPresets(opts);
    const codex = resolved.find((p) => p.presetId === "codex")!;
    const pi = resolved.find((p) => p.presetId === "pi")!;
    const agy = resolved.find((p) => p.presetId === "antigravity")!;

    expect(codex.detected).toBe(true);
    expect(codex.detectedPath).toBe(codexInPath);
    expect(codex.resolvedTemplate.command).toBe(codexInPath);

    expect(agy.detected).toBe(true);
    expect(agy.detectedPath).toBe(agyInUserBin);
    expect(agy.resolvedTemplate.command).toBe(agyInUserBin);

    expect(pi.detected).toBe(false);
    expect(pi.companionDetectedPath).toBe(piInUserBin);
    expect(pi.resolvedTemplate.command).toBe("pi-acp");
  });
});
