import { describe, expect, it } from "vitest";
import { PerSessionMcpBridge, type ParkedToolCall } from "../src/bridge/mcp-server.js";
import { planBridgeToolExposure } from "../src/bridge/tool-router.js";

const tool = (name: string, description = "Read data") => ({ name, description, parameters: {} });
const options = { serverName: "test" };

describe("bridge tool exposure", () => {
  it("preserves small catalogs including long descriptions", () => {
    const description = "sample".repeat(100);
    const plan = planBridgeToolExposure([tool("lookup", description)], options);
    expect(plan.exposedTools).toEqual([
      { name: "lookup", description, inputSchema: { type: "object", properties: {} } },
    ]);
  });

  it("routes unsafe full names and marks every exposed tool for eager loading", () => {
    const safe = "x".repeat(55);
    const unsafe = [safe + "x", "x".repeat(65), "look.up", "two words"];
    const plan = planBridgeToolExposure([safe, ...unsafe].map(name => tool(name)), {
      ...options, eagerAlwaysLoad: true,
    });
    expect(plan.exposedTools.map(t => t.name)).toEqual([safe, "dsh_call_tool"]);
    for (const item of plan.exposedTools) expect(item._meta).toEqual({ "antigravity/alwaysLoad": true });
    for (const name of unsafe) expect(plan.exposedTools.at(-1)?.description).toContain(name);
  });

  it("fits a large multilingual catalog into 44,000 bytes while preserving core tools", () => {
    const core = ["run_code", "read", "edit", "apply_patch", "write", "bash", "glob", "grep", "read_image", "web_search", "web_fetch"];
    const tools = Array.from({ length: 180 }, (_, i) => tool(`service_${i}`, "查询".repeat(250)));
    expect(Buffer.byteLength(JSON.stringify(tools))).toBeGreaterThan(50_000);
    const plan = planBridgeToolExposure([...tools, ...core.map(name => tool(name))], options);
    expect(Buffer.byteLength(JSON.stringify({ tools: plan.exposedTools }))).toBeLessThanOrEqual(44_000);
    expect(plan.exposedTools.map(t => t.name)).toEqual(expect.arrayContaining([...core, "dsh_call_tool"]));
    expect(plan.exposedTools.find(t => t.name.startsWith("service_"))?.description.length).toBeLessThanOrEqual(160);
  });

  it("parks the real HTTP target and rejects stale or malformed calls before parking", async () => {
    const bridge = new PerSessionMcpBridge();
    await bridge.start();
    try {
      const owner = bridge.createOwner({ tools: [tool("data.read")], enableToolRouter: true });
      const parked: ParkedToolCall[] = [];
      owner.onToolCallParked(call => {
        parked.push(call);
        call.resolve({ content: "done" });
      });
      async function rpc(method: string, params = {}) {
        const response = await fetch(owner.url, {
          method: "POST",
          headers: { Authorization: `Bearer ${owner.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
        return (await response.json()).result;
      }
      const call = (args: unknown) => rpc("tools/call", { name: "dsh_call_tool", arguments: args });
      expect((await rpc("tools/list")).tools).toMatchObject([{ name: "dsh_call_tool" }]);
      for (const args of [{ id: 7 }, '{"id":7}']) {
        expect(await call({ name: "data.read", arguments: args })).toMatchObject({ isError: false });
        expect(parked.at(-1)).toMatchObject({ name: "data.read", rawArguments: '{"id":7}', argumentsObj: { id: 7 } });
      }
      expect(await call({ name: "data.read", arguments: "[]" })).toMatchObject({ isError: true });
      owner.updateTools([tool("next.read")]);
      expect(await call({ name: "data.read" })).toMatchObject({ isError: true });
      expect(parked).toHaveLength(2);
      expect(owner.httpRequestCount()).toBe(5);
    } finally {
      await bridge.stop();
    }
  });

  it("stops after description compression when the custom budget allows it", () => {
    const plan = planBridgeToolExposure([tool("lookup", "x".repeat(1000))], { ...options, maxPayloadBytes: 300 });
    expect(plan.exposedTools.map(t => t.name)).toEqual(["lookup"]);
    expect(plan.exposedTools[0]?.description).toHaveLength(160);
  });

  it("keeps legacy listings unchanged when routing is disabled", async () => {
    const bridge = new PerSessionMcpBridge();
    await bridge.start();
    try {
      const owner = bridge.createOwner({ tools: [tool("data.read")], eagerAlwaysLoad: true, maxToolsPayloadBytes: 1 });
      const response = await fetch(owner.url, {
        method: "POST",
        headers: { Authorization: `Bearer ${owner.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect((await response.json()).result.tools).toEqual([
        { name: "data.read", description: "Read data", inputSchema: { type: "object", properties: {} } },
      ]);
      expect(owner.httpRequestCount()).toBe(1);
    } finally {
      await bridge.stop();
    }
  });
});
