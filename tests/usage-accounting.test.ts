import { describe, expect, it } from "vitest";
import { TurnUsageTracker, totalPromptTokensOf } from "../src/llm/usage-accounting.js";

describe("TurnUsageTracker multi-step ACP usage reconciliation", () => {
  it("reconciles 11-step cumulative agy-style turn without inflating DSH context window", () => {
    // Mirrors real session-6031a428 Turn 2 (11 steps, ~78k real context, 873k cumulative sum).
    const tracker = new TurnUsageTracker(55_000);
    const stepUseds = [
      62_000, 64_500, 67_000, 69_200, 71_000,
      73_500, 76_000, 78_200, 79_800, 81_000,
    ];
    const stepEmissions = [];
    for (const used of stepUseds) {
      tracker.noteObservedUsed(used);
      const u = tracker.emitIntermediateStep();
      expect(u).toBeDefined();
      expect(totalPromptTokensOf(u!)).toBe(used);
      stepEmissions.push(u!);
    }
    // Final step 11 observes 82,400 live context while session/prompt returns 11-step cumulative sum.
    tracker.noteObservedUsed(82_400);
    const finalUsage = tracker.reconcileFinalStep({
      inputTokens: 39_820,
      cachedReadTokens: 819_709,
      outputTokens: 13_784,
      thoughtTokens: 4_891,
      totalTokens: 873_313,
    });
    expect(finalUsage).toBeDefined();
    const finalPrompt = totalPromptTokensOf(finalUsage!);
    // Must stay near real ~82.4k context occupancy, NEVER 873k!
    expect(finalPrompt).toBeGreaterThanOrEqual(41_200);
    expect(finalPrompt).toBeLessThanOrEqual(94_760);
    expect(finalUsage!.outputTokens).toBe(13_784);
    expect(finalUsage!.reasoningTokens).toBe(4_891);
    expect(finalUsage!.totalTokens).toBeLessThan(120_000);
  });

  it("anchors final step when codex-acp delays step-1 usage_update (pressure guard)", () => {
    // Mirrors live codex-acp 3-step trace: step 1 had no usage_update before tool park,
    // step 2 saw 11,371, final step saw 11,692, finalUsage summed all 3 steps (34,566).
    const tracker = new TurnUsageTracker(0);
    expect(tracker.emitIntermediateStep()).toBeUndefined();
    tracker.noteObservedUsed(11_371);
    const step2 = tracker.emitIntermediateStep();
    expect(step2).toBeDefined();
    expect(totalPromptTokensOf(step2!)).toBe(11_371);

    tracker.noteObservedUsed(11_692);
    const finalUsage = tracker.reconcileFinalStep({
      inputTokens: 11_674,
      cachedReadTokens: 22_668,
      outputTokens: 224,
      thoughtTokens: 81,
      totalTokens: 34_566,
    });
    expect(finalUsage).toBeDefined();
    expect(totalPromptTokensOf(finalUsage!)).toBe(11_692);
    expect(finalUsage!.outputTokens).toBe(224);
    expect(finalUsage!.totalTokens).toBe(11_692 + 224);
  });

  it("preserves exact single-step usage and fallback when no usage_update is emitted", () => {
    const single = new TurnUsageTracker(0);
    single.noteObservedUsed(3_051);
    const u1 = single.reconcileFinalStep({
      inputTokens: 2_920,
      outputTokens: 131,
      cachedReadTokens: 0,
      thoughtTokens: 95,
      totalTokens: 3_051,
    });
    expect(u1).toEqual({
      inputTokens: 2_920,
      outputTokens: 131,
      totalTokens: 3_051,
      reasoningTokens: 95,
    });

    const noUpdate = new TurnUsageTracker(0);
    noUpdate.emitIntermediateStep();
    const u2 = noUpdate.reconcileFinalStep({
      inputTokens: 500,
      outputTokens: 50,
      totalTokens: 550,
    });
    expect(u2).toEqual({
      inputTokens: 500,
      outputTokens: 50,
      totalTokens: 550,
    });
  });

  it("guards single-step DSH view when upstream executed hidden internal steps", () => {
    const tracker = new TurnUsageTracker(0);
    tracker.noteObservedUsed(10_000);
    const u = tracker.reconcileFinalStep({
      inputTokens: 15_000,
      cachedReadTokens: 35_000,
      outputTokens: 400,
      totalTokens: 50_400,
    });
    expect(totalPromptTokensOf(u!)).toBe(10_000);
    expect(u!.cacheReadTokens).toBe(7_000);
    expect(u!.inputTokens).toBe(3_000);
    expect(u!.outputTokens).toBe(400);
  });
});
