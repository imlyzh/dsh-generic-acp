import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { validateServerList } from "../src/config/schema.js";
import { NativeAcpSubagentProvider } from "../src/subagent/native-provider.js";

const MOCK_SERVER = resolve(process.cwd(), "tests/mock-acp-server.mjs");

describe("NativeAcpSubagentProvider", () => {
  it("executes a one-shot native ACP task and returns completed output", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "generic-acp-native-"));
    try {
      const [server] = validateServerList([
        {
          id: "mock-native",
          label: "Mock Native",
          command: process.execPath,
          args: [MOCK_SERVER],
          env: {},
          exposeAsLlm: false,
          exposeAsNativeSubagent: true,
          nativePermission: "reject",
        },
      ]);
      const provider = new NativeAcpSubagentProvider(server!);
      expect(provider.name).toBe("acp-mock-native");

      const controller = new AbortController();
      const run = await provider.start({
        cwd: tmp,
        prompt: [{ type: "text", text: "Summarize NATIVE_OK" }],
        signal: controller.signal,
      });
      const result = await run.result;
      await run.dispose();

      expect(result.stopReason).toBe("completed");
      const text = result.output.map((b) => (b.type === "text" ? b.text : "")).join("");
      expect(text).toContain("NATIVE_OK");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("aborts cleanly when signal fires during a slow prompt", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "generic-acp-native-abort-"));
    try {
      const [server] = validateServerList([
        {
          id: "mock-slow",
          label: "Mock Slow",
          command: process.execPath,
          args: [MOCK_SERVER],
          env: { MOCK_ACP_DELAY_MS: "4000" },
          exposeAsLlm: false,
          exposeAsNativeSubagent: true,
          cancelGraceMs: 1500,
        },
      ]);
      const provider = new NativeAcpSubagentProvider(server!);
      const controller = new AbortController();
      const run = await provider.start({
        cwd: tmp,
        prompt: [{ type: "text", text: "SLOW_TASK" }],
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(), 120);
      const result = await run.result;
      await run.dispose();

      expect(result.stopReason).toBe("aborted");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
