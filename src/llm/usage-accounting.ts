import type { AcpPromptResult } from "../acp/client.js";
import type { TokenUsage } from "../dsh-contracts.js";

const FINAL_STEP_PRESSURE_GUARD_RATIO = 1.15;
const FINAL_STEP_PRESSURE_FLOOR_RATIO = 0.5;
const COMPACTION_RESET_RATIO = 0.85;

function asNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  const truncated = Math.trunc(value);
  return Number.isSafeInteger(truncated) ? truncated : undefined;
}

export interface NormalizedUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens?: number;
  readonly totalTokens: number;
}

export function totalPromptTokensOf(usage: TokenUsage): number {
  return usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
}

export function normalizeAcpUsage(raw: AcpPromptResult["usage"] | undefined): NormalizedUsage | undefined {
  if (!raw) return undefined;
  const inputTokens = asNonNegativeInt(raw.inputTokens) ?? 0;
  const outputTokens = asNonNegativeInt(raw.outputTokens) ?? 0;
  const cacheReadTokens = asNonNegativeInt(raw.cachedReadTokens) ?? 0;
  const cacheWriteTokens = asNonNegativeInt(raw.cachedWriteTokens) ?? 0;
  const rawTotal = asNonNegativeInt(raw.totalTokens);
  if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0 && !rawTotal) {
    return undefined;
  }
  const rawThought = asNonNegativeInt(raw.thoughtTokens);
  const reasoningTokens = rawThought === undefined ? undefined : Math.min(rawThought, outputTokens);
  const sum = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
  const totalTokens = sum > 0 ? sum : (rawTotal ?? 0);
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    totalTokens,
  };
}

interface PromptBuckets {
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
}

export function scalePromptBuckets(
  input: number,
  cacheRead: number,
  cacheWrite: number,
  target: number,
): PromptBuckets {
  const safeTarget = Math.max(0, Math.trunc(target));
  const sum = input + cacheRead + cacheWrite;
  if (safeTarget === 0 || sum <= 0) {
    return { inputTokens: safeTarget, cacheReadTokens: 0, cacheWriteTokens: 0 };
  }
  const scaledCacheRead = Math.min(safeTarget, Math.round((cacheRead / sum) * safeTarget));
  const remainingAfterRead = safeTarget - scaledCacheRead;
  const scaledCacheWrite = Math.min(remainingAfterRead, Math.round((cacheWrite / sum) * safeTarget));
  const scaledInput = Math.max(0, safeTarget - scaledCacheRead - scaledCacheWrite);
  return {
    inputTokens: scaledInput,
    cacheReadTokens: scaledCacheRead,
    cacheWriteTokens: scaledCacheWrite,
  };
}

function prefixDeltaEstimate(used: number, prevContextTokens: number): PromptBuckets {
  if (prevContextTokens > 0 && used >= Math.floor(prevContextTokens * COMPACTION_RESET_RATIO)) {
    const cacheReadTokens = Math.min(used, prevContextTokens);
    return {
      inputTokens: used - cacheReadTokens,
      cacheReadTokens,
      cacheWriteTokens: 0,
    };
  }
  return {
    inputTokens: used,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
}

function buildTokenUsage(parts: {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens?: number;
}): TokenUsage {
  const inputTokens = Math.max(0, Math.trunc(parts.inputTokens));
  const outputTokens = Math.max(0, Math.trunc(parts.outputTokens));
  const cacheReadTokens = Math.max(0, Math.trunc(parts.cacheReadTokens));
  const cacheWriteTokens = Math.max(0, Math.trunc(parts.cacheWriteTokens));
  const reasoningTokens =
    parts.reasoningTokens === undefined
      ? undefined
      : Math.min(Math.max(0, Math.trunc(parts.reasoningTokens)), outputTokens);
  const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}

/**
 * Reconciles per-step ACP `usage_update` observations with end-of-turn cumulative
 * `session/prompt` `result.usage`.
 *
 * In ACP v1, one DSH multi-step tool-calling turn executes inside a single
 * `session/prompt` RPC. Upstream agents (e.g. agy, codex-acp) emit current context
 * occupancy in per-step `usage_update.used`, while returning the multi-step cumulative
 * sum in the final `session/prompt` response. Passing that cumulative sum directly to
 * DSH's last-wins token meter inflates apparent context occupancy by Kx (K = steps),
 * causing false context-window exhaustion and premature compaction.
 */
export class TurnUsageTracker {
  #prevContextTokens: number;
  #latestObservedUsed?: number;
  #hasFreshObservation = false;
  #intermediateToolSteps = 0;
  #emittedUsageSteps = 0;
  #emittedInput = 0;
  #emittedCacheRead = 0;
  #emittedCacheWrite = 0;

  constructor(initialContextTokens = 0) {
    this.#prevContextTokens = asNonNegativeInt(initialContextTokens) ?? 0;
  }

  get lastContextTokens(): number {
    return this.#prevContextTokens;
  }

  noteObservedUsed(used: unknown): void {
    const valid = asNonNegativeInt(used);
    if (valid !== undefined && valid > 0) {
      this.#latestObservedUsed = valid;
      this.#hasFreshObservation = true;
    }
  }

  emitIntermediateStep(): TokenUsage | undefined {
    this.#intermediateToolSteps += 1;
    const used = this.#latestObservedUsed;
    if (used === undefined || used <= 0 || !this.#hasFreshObservation) {
      return undefined;
    }
    this.#hasFreshObservation = false;
    const buckets = prefixDeltaEstimate(used, this.#prevContextTokens);
    this.#emittedUsageSteps += 1;
    this.#emittedInput += buckets.inputTokens;
    this.#emittedCacheRead += buckets.cacheReadTokens;
    this.#emittedCacheWrite += buckets.cacheWriteTokens;
    this.#prevContextTokens = used;
    return buildTokenUsage({
      inputTokens: buckets.inputTokens,
      outputTokens: 0,
      cacheReadTokens: buckets.cacheReadTokens,
      cacheWriteTokens: buckets.cacheWriteTokens,
    });
  }

  reconcileFinalStep(rawUsage: AcpPromptResult["usage"] | undefined): TokenUsage | undefined {
    const full = normalizeAcpUsage(rawUsage);
    const observedUsed = this.#latestObservedUsed;

    if (!full) {
      if (observedUsed === undefined || observedUsed <= 0) return undefined;
      const buckets = prefixDeltaEstimate(observedUsed, this.#prevContextTokens);
      this.#prevContextTokens = observedUsed;
      return buildTokenUsage({
        inputTokens: buckets.inputTokens,
        outputTokens: 0,
        cacheReadTokens: buckets.cacheReadTokens,
        cacheWriteTokens: buckets.cacheWriteTokens,
      });
    }

    const fullPrompt = full.inputTokens + full.cacheReadTokens + full.cacheWriteTokens;

    // Single-step turn with no cumulative inflation: preserve exact upstream breakdown.
    if (this.#emittedUsageSteps === 0 && this.#intermediateToolSteps === 0) {
      if (
        observedUsed !== undefined &&
        observedUsed > 0 &&
        fullPrompt > Math.ceil(observedUsed * FINAL_STEP_PRESSURE_GUARD_RATIO)
      ) {
        const anchored = scalePromptBuckets(
          full.inputTokens,
          full.cacheReadTokens,
          full.cacheWriteTokens,
          observedUsed,
        );
        this.#prevContextTokens = observedUsed;
        return buildTokenUsage({
          ...anchored,
          outputTokens: full.outputTokens,
          ...(full.reasoningTokens !== undefined ? { reasoningTokens: full.reasoningTokens } : {}),
        });
      }
      if (fullPrompt > 0) {
        this.#prevContextTokens = fullPrompt;
      }
      return buildTokenUsage(full);
    }

    // Multi-step turn with no usage_update support at all: fall back to raw usage without guessing.
    if (observedUsed === undefined || observedUsed <= 0) {
      if (fullPrompt > 0) {
        this.#prevContextTokens = fullPrompt;
      }
      return buildTokenUsage(full);
    }

    // Multi-step turn with live usage_update observations: reconcile remainder against observedUsed.
    const emittedPrompt = this.#emittedInput + this.#emittedCacheRead + this.#emittedCacheWrite;
    const remPromptTotal = Math.max(0, fullPrompt - emittedPrompt);
    const rawRemInput = Math.max(0, full.inputTokens - this.#emittedInput);
    const rawRemCacheRead = Math.max(0, full.cacheReadTokens - this.#emittedCacheRead);
    const rawRemCacheWrite = Math.max(0, full.cacheWriteTokens - this.#emittedCacheWrite);
    let buckets = scalePromptBuckets(rawRemInput, rawRemCacheRead, rawRemCacheWrite, remPromptTotal);

    const guardCeiling = Math.ceil(observedUsed * FINAL_STEP_PRESSURE_GUARD_RATIO);
    const guardFloor = Math.floor(observedUsed * FINAL_STEP_PRESSURE_FLOOR_RATIO);
    if (remPromptTotal > guardCeiling || remPromptTotal < guardFloor) {
      buckets = scalePromptBuckets(
        full.inputTokens,
        full.cacheReadTokens,
        full.cacheWriteTokens,
        observedUsed,
      );
    }

    this.#prevContextTokens = observedUsed;
    return buildTokenUsage({
      inputTokens: buckets.inputTokens,
      outputTokens: full.outputTokens,
      cacheReadTokens: buckets.cacheReadTokens,
      cacheWriteTokens: buckets.cacheWriteTokens,
      ...(full.reasoningTokens !== undefined ? { reasoningTokens: full.reasoningTokens } : {}),
    });
  }
}
