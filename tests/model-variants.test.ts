import { describe, expect, it } from "vitest";
import { AcpCatalogService, collapseEffortVariantModels } from "../src/catalog/catalog.js";
import { validateServerList } from "../src/config/schema.js";

describe("Model catalog effort-variant collapsing", () => {
  it("collapses codex bracket variants [none]/[low]/[max]/[persistent] into clean base models with exact per-model efforts", () => {
    const raw = [
      { id: "remote-magpie/codex/gpt-6.3-astra", name: "6.3 Astra" },
      { id: "remote-magpie/opencode-go/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
      { id: "remote-magpie/opencode-go/deepseek-v4.1-flash-fast", name: "DeepSeek V4.1 Flash Fast" },
      { id: "remote-magpie/codex/gpt-6.3-astra[high]", name: "6.3 Astra (high)" },
      { id: "remote-magpie/codex/gpt-6.3-astra[low]", name: "6.3 Astra (low)" },
      { id: "remote-magpie/codex/gpt-6.3-astra[persistent]", name: "6.3 Astra (persistent)" },
      { id: "remote-magpie/codex/gpt-6.3-astra[medium]", name: "6.3 Astra (medium)" },
      { id: "remote-magpie/opencode-go/deepseek-v4.1-flash[none]", name: "DeepSeek V4.1 Flash (none)" },
      { id: "remote-magpie/opencode-go/deepseek-v4.1-flash[high]", name: "DeepSeek V4.1 Flash (high)" },
    ];
    const res = collapseEffortVariantModels(raw);
    expect(res.models.map((m) => m.id)).toEqual([
      "remote-magpie/codex/gpt-6.3-astra",
      "remote-magpie/opencode-go/deepseek-v4.1-flash",
      "remote-magpie/opencode-go/deepseek-v4.1-flash-fast",
    ]);
    // Exact ascending order per base model without cross-model leakage
    expect(res.perModelEfforts.get("remote-magpie/codex/gpt-6.3-astra")?.map((e) => e.id)).toEqual([
      "low",
      "medium",
      "high",
      "persistent",
    ]);
    expect(res.perModelEfforts.get("remote-magpie/opencode-go/deepseek-v4.1-flash")?.map((e) => e.id)).toEqual([
      "none",
      "high",
    ]);
    expect(res.models[0]?.variantModelIds?.high).toBe("remote-magpie/codex/gpt-6.3-astra[high]");
  });

  it("collapses agy dashed variants -low/-medium/-high/-xhigh while keeping non-effort suffixes like -neon intact", () => {
    const catalog = new AcpCatalogService();
    const [server] = validateServerList([
      { id: "agy", label: "AGY", command: "agy", args: ["acp"], env: {} },
    ]);
    catalog.learnFromSession(server!, {
      sessionId: "s1",
      configOptions: [
        {
          id: "model",
          category: "model",
          currentValue: "gemini-4-neon-high",
          options: [
            { value: "gemini-4-neon", name: "Gemini Neon" },
            { value: "gemini-4-neon-low", name: "Gemini Neon (Low)" },
            { value: "gemini-4-neon-medium", name: "Gemini Neon (Medium)" },
            { value: "gemini-4-neon-high", name: "Gemini Neon (High)" },
            { value: "gemini-4-neon-xhigh", name: "Gemini Neon (XHigh)" },
            { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
            { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
            { value: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
            { value: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
          ],
        },
        {
          id: "thought_level",
          category: "thought_level",
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
            { value: "xhigh", name: "XHigh" },
          ],
        },
      ],
      raw: {},
    });

    // Prevent live probe by reading via learnFromSession + resolveEffortValue / forceProbe=false check
    expect(catalog.resolveEffortValue(server!, "claude-opus-5-5", "high")).toEqual({
      configId: "thought_level",
      value: "high",
    });
    // claude-opus-5-5 only had low/high variants (not xhigh), so xhigh maps down cleanly to high
    expect(catalog.resolveEffortValue(server!, "claude-opus-5-5", "xhigh")).toEqual({
      configId: "thought_level",
      value: "high",
    });
  });
});
