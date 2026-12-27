import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  hasUnsafePathSyntax, matchNativeImageGeneration, matchOffloadedMediaRead, resolveAgyBrainRoots, stripFileScheme,
} from "../src/acp/media-path-guard.js";
import { prepareCustomizationProfile } from "../src/acp/profiles.js";
import { validateServerList } from "../src/config/schema.js";

let home: string;
beforeEach(() => { home = realpathSync(mkdtempSync(join(tmpdir(), "media-guard-"))); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

function profile(enabled: boolean) {
  const server = validateServerList([{
    id: "media", label: "Media", command: "cli", customizationProfile: "agy-minimal",
  }])[0]!;
  const { profileDir } = prepareCustomizationProfile(server, {
    profilesBaseDir: home, homeDir: home, enableNativeImageGeneration: enabled,
  });
  const dir = join(profileDir!, ".agents");
  function decide(payload?: unknown) {
    const input = JSON.stringify(payload);
    return JSON.parse(execFileSync(process.execPath, [join(dir, "pre-tool-deny.mjs")], {
      input, encoding: "utf8", timeout: 5000,
    })).decision;
  }
  return { decide, dir };
}

const tail = ".system_generated/steps/1/media_0.png";
it("routes only candidate media reads for permission without requiring files on disk", () => {
  const { decide } = profile(false);
  const read = (path: string) => decide({ tool_name: "read_file", tool_input: { path } });
  expect(decide()).toBe("deny");
  expect(read("/work/file.png")).toBe("deny");
  expect(read("/brain/s/output.png")).toBe("deny");
  expect(decide({ tool_name: "generate_image" })).toBe("deny");
  expect(read(`/brain/s/${tail}`)).toBe("force_ask");
  expect(decide({ toolCall: { name: "view_file", args: { Path: `C:/brain/s/${tail}` } } })).toBe("force_ask");
});

it("declares and gates generation only when enabled", () => {
  const { decide, dir } = profile(true);
  expect(readFileSync(join(dir, "agents", "dsh-bridge", "agent.md"), "utf8")).toContain("  - generate_image");
  expect(JSON.parse(readFileSync(join(dir, "hooks.json"), "utf8")).hooks.PreToolUse[0].matcher).toContain("generate_image");
  expect(decide({ tool_name: "generate_image" })).toBe("force_ask");
  expect(decide({ tool_name: "view_file", tool_input: { AbsolutePath: "/brain/s/out.png" } })).toBe("force_ask");
  expect(decide({ tool_name: "read_file", tool_input: { path: "/brain/s/sub/out.png" } })).toBe("deny");
});

it("resolves platform-specific account roots and rejects ambiguous paths before normalization", () => {
  expect(resolveAgyBrainRoots({ args: ["--gemini-dir", "data", "--app-data-dir=app"], env: { HOME: home } }))
    .toEqual([join(home, "data", "app", "brain")]);
  expect(resolveAgyBrainRoots({ args: [], env: { USERPROFILE: "D:/users/a" } }, { platform: "win32" }))
    .toEqual(["D:\\users\\a\\.gemini\\antigravity-cli\\brain"]);
  expect(stripFileScheme("file:///C:/work/a.png")).toBe("C:/work/a.png");
  expect(stripFileScheme("file://localhost/work/a.png")).toBe("/work/a.png");
  for (const raw of ["file://C:/work", "file://host/a", "file:///a/%0a", "file:///a/%2e%2e/b", "a\n"]) {
    expect(stripFileScheme(raw)).toBeUndefined();
  }
  for (const bad of ["a/../b", "a:b", "x.png:stream", "a./b", "a /b", "a\n", "\\\\?\\C:\\a", "\\\\.\\pipe"]) {
    expect(hasUnsafePathSyntax(bad)).toBe(true);
  }
});

function file(name: string) {
  const path = join(home, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "image");
  return path;
}

function context() {
  return { sessionId: "s", allowedBrainRoots: [join(home, "brain")] };
}

it("allows only existing regular images in the exact session and enabled category", () => {
  const options = { ...context(), allowOffloadedMedia: true, allowGeneratedImage: false };
  const read = (Path: string) => matchOffloadedMediaRead({ title: "read_file", rawInput: { Path } }, options);
  for (const ext of ["png", "jpg", "jpeg", "WEBP", "gif"]) {
    const path = file(`brain/s/.system_generated/steps/4/media_1.${ext}`);
    expect(read(pathToFileURL(path).href)).toBe(path);
  }
  const valid = file(`brain/s/${tail}`);
  const generated = file("brain/s/output.png");
  for (const path of [generated, file(`brain/other/${tail}`), file(`other/brain/s/${tail}`),
    `${valid}:stream`, `${valid} `, `${valid}/../media_0.png`, join(home, "brain/s/missing.png"),
    file("brain/s/.system_generated/steps/1/media_2.txt")]) expect(read(path)).toBeUndefined();
  expect(read(file(`brain/s/.system_generated/steps/1/brain/other/${tail}`))).toBeUndefined();
  options.allowOffloadedMedia = false;
  options.allowGeneratedImage = true;
  expect(read(valid)).toBeUndefined();
  expect(matchOffloadedMediaRead({ toolName: "view_file", args: { file_path: generated } }, options)).toBe(generated);
  expect(read(file("brain/s/sub/image.png"))).toBeUndefined();
  expect(read(file("brain/s/a..b.jpg"))).toBeUndefined();
  expect(read(join(home, "brain/s/missing.png"))).toBeUndefined();
  expect(matchOffloadedMediaRead({ name: "write_file", args: { path: generated } }, options)).toBeUndefined();
  expect(matchOffloadedMediaRead({ name: "read_file", args: { path: generated, Path: valid } }, options)).toBeUndefined();
});

it("rejects a linked session directory even when the target contains a matching media tree", () => {
  file(`other/${tail}`);
  mkdirSync(join(home, "brain"));
  symlinkSync(join(home, "other"), join(home, "brain/s"), process.platform === "win32" ? "junction" : "dir");
  const path = join(home, "brain/s", tail);
  expect(matchOffloadedMediaRead({ name: "read_file", args: { path } }, {
    ...context(), allowOffloadedMedia: true, allowGeneratedImage: true,
  })).toBeUndefined();
});

it("checks the generation switch, name, prompt, ratio and all reference images", () => {
  const cwd = join(home, "work");
  const options = { ...context(), cwd, enabled: true };
  const first = file("work/ref.png");
  const second = file("brain/s/sub/ref.jpg");
  const outside = file("work-other/ref.png");
  const link = join(cwd, "linked");
  symlinkSync(dirname(outside), link, process.platform === "win32" ? "junction" : "dir");
  mkdirSync(join(cwd, "folder.png"));
  const generate = (extra: Record<string, unknown> = {}) => matchNativeImageGeneration({
    name: "generate_image", rawInput: { Prompt: "Draw", ImageName: "pic-1", ...extra },
  }, options);
  expect(generate({ ImagePaths: [pathToFileURL(first).href, second], AspectRatio: "16:9" }))
    .toEqual({ imageName: "pic-1", referencePaths: [first, second] });
  expect(generate()).toEqual({ imageName: "pic-1", referencePaths: [] });
  for (const invalid of [
    { Prompt: " " }, { Prompt: 4 }, { ImageName: "../a" }, { ImageName: "a".repeat(65) },
    { AspectRatio: "4:5" }, { AspectRatio: null }, { ImagePaths: first }, { ImagePaths: Array(4).fill(first) },
    { imagePaths: [outside] }, { ImagePaths: [first, outside] }, { ImagePaths: [join(link, "ref.png")] },
    { ImagePaths: [file("brain/other/image.png")] }, { ImagePaths: [file("work/readme.txt")] },
    { ImagePaths: [join(cwd, "missing.png")] }, { ImagePaths: [join(cwd, "folder.png")] },
  ]) expect(generate(invalid)).toBeUndefined();
  options.enabled = false;
  expect(generate()).toBeUndefined();
});

it("accepts identical dual rawInput+args payloads (real agy ACP shape) and rejects mismatched ones", () => {
  const media = file("brain/s/.system_generated/steps/2/media_0.png");
  const other = file("brain/s/.system_generated/steps/2/media_1.png");
  const opts = { ...context(), allowOffloadedMedia: true, allowGeneratedImage: false };
  expect(
    matchOffloadedMediaRead({ name: "read_file", args: { Path: media }, rawInput: { Path: media } }, opts),
  ).toBe(media);
  expect(
    matchOffloadedMediaRead({ name: "read_file", args: { Path: media }, rawInput: { Path: other } }, opts),
  ).toBeUndefined();
});
