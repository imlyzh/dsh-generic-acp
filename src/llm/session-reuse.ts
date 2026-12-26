import { createHash } from "node:crypto";
import type { RequestMessage } from "../dsh-contracts.js";

const COMPACTION_SOURCE_KINDS = new Set([
  "compact-checkpoint",
  "spine-checkpoint",
  "spine-fold",
]);

const RETIRABLE_USER_FORMS = new Set(["notice", "snapshot"]);

/** Marker inserted by `@deepseek-ai/dsh-compaction-tool-result-pruner`. */
export const DSH_TOOL_RESULT_PRUNE_MARKER = "\n\n[... tool result middle pruned ...]\n\n";

export function messageSourceKind(message: RequestMessage): string | undefined {
  const kind = message.source?.kind;
  return typeof kind === "string" ? kind : undefined;
}

export function messageSourceForm(message: RequestMessage): string | undefined {
  const form = (message.source as { form?: unknown } | undefined)?.form;
  return typeof form === "string" ? form : undefined;
}

export function isCompactionCheckpointMessage(message: RequestMessage): boolean {
  const kind = messageSourceKind(message);
  return kind !== undefined && COMPACTION_SOURCE_KINDS.has(kind);
}

/**
 * Transient host/plugin context messages that may be retired or replaced in-place
 * without invalidating the ACP session prefix (mirrors DSH `ContextForm` semantics).
 */
export function isRetirableTransientMessage(message: RequestMessage): boolean {
  if (isCompactionCheckpointMessage(message)) return false;
  if (message.role === "developer") return true;
  if (message.role !== "user") return false;
  const form = messageSourceForm(message);
  return form !== undefined && RETIRABLE_USER_FORMS.has(form);
}

function stableSerialize(value: unknown): string {
  return JSON.stringify(value, (_k, item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(item as Record<string, unknown>).sort()) {
      sorted[key] = (item as Record<string, unknown>)[key];
    }
    return sorted;
  });
}

function hashMessage(message: RequestMessage): string {
  const payload =
    message.role === "tool"
      ? {
          role: message.role,
          toolCallId: message.toolCallId ?? "",
          toolName: message.toolName ?? "",
          isError: message.isError === true,
          content: message.content,
        }
      : {
          role: message.role,
          sourceKind: messageSourceKind(message) ?? "",
          content: message.content,
        };
  return createHash("sha256").update(stableSerialize(payload)).digest("hex").slice(0, 16);
}

export interface TrackedMessageFingerprint {
  readonly role: RequestMessage["role"];
  readonly id: string;
  readonly hash: string;
  readonly isCheckpoint: boolean;
  readonly originalIndex: number;
}

export interface SessionPrefixSnapshot {
  /** Non-system, non-transient durable messages already delivered to this ACP session. */
  readonly durable: readonly TrackedMessageFingerprint[];
  /** Raw message count at the time of snapshot (used when prefix matches cleanly). */
  readonly rawCount: number;
  /** Hashes of compaction checkpoints already present when this ACP session was seeded. */
  readonly checkpointHashes: readonly string[];
}

export function extractDurableMessages(messages: readonly RequestMessage[]): TrackedMessageFingerprint[] {
  const out: TrackedMessageFingerprint[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg) continue;
    // Leading/dynamic system messages and retirable transient notices do not break warm session reuse.
    if (msg.role === "system") continue;
    if (isRetirableTransientMessage(msg)) continue;
    out.push({
      role: msg.role,
      id: typeof msg.id === "string" ? msg.id : "",
      hash: hashMessage(msg),
      isCheckpoint: isCompactionCheckpointMessage(msg),
      originalIndex: i,
    });
  }
  return out;
}

export function capturePrefixSnapshot(messages: readonly RequestMessage[]): SessionPrefixSnapshot {
  const durable = extractDurableMessages(messages);
  const checkpointHashes = durable.filter((d) => d.isCheckpoint).map((d) => d.hash);
  return {
    durable,
    rawCount: messages.length,
    checkpointHashes,
  };
}

export type SessionReuseDecision =
  | { readonly kind: "reuse"; readonly deltaStartIndex: number }
  | {
      readonly kind: "reset-fresh";
      readonly trigger: "compaction-checkpoint" | "prefix-pruned-or-rewritten" | "history-shortened";
      readonly reason: string;
    };

/**
 * Decide whether an existing ACP session can be warmly reused with incremental delta messages,
 * or must be torn down and recreated (`reset-fresh`) to preserve DSH single compaction authority.
 */
export function decideSessionReuse(
  previous: SessionPrefixSnapshot,
  nextMessages: readonly RequestMessage[],
): SessionReuseDecision {
  const nextDurable = extractDurableMessages(nextMessages);

  // 1. Detect newly introduced DSH compaction checkpoint (compact-checkpoint / spine-checkpoint / spine-fold).
  const prevCheckpoints = new Set(previous.checkpointHashes);
  const nextCheckpoints = nextDurable.filter((d) => d.isCheckpoint);
  const hasNewCheckpoint = nextCheckpoints.some((c) => !prevCheckpoints.has(c.hash));
  if (hasNewCheckpoint) {
    return {
      kind: "reset-fresh",
      trigger: "compaction-checkpoint",
      reason: "DSH compaction checkpoint detected; resetting ACP session to prevent double compaction",
    };
  }

  // 2. Detect history truncation / rewind.
  if (nextDurable.length < previous.durable.length) {
    return {
      kind: "reset-fresh",
      trigger: "history-shortened",
      reason: `DSH durable history shortened (${previous.durable.length} -> ${nextDurable.length}); resetting ACP session`,
    };
  }

  // 3. Verify every previously delivered durable message still matches in order and content
  //    (catches in-place tool-result pruning and message edits/rewinds).
  for (let i = 0; i < previous.durable.length; i++) {
    const prev = previous.durable[i]!;
    const cur = nextDurable[i]!;
    if (prev.role !== cur.role || prev.hash !== cur.hash) {
      return {
        kind: "reset-fresh",
        trigger: "prefix-pruned-or-rewritten",
        reason: `DSH durable prefix diverged at index ${i} (e.g. tool-result pruning or rewrite); resetting ACP session`,
      };
    }
  }

  // 4. Compute exact index in `nextMessages` where unseen delta messages begin.
  const lastMatchedDurable = previous.durable.length > 0 ? nextDurable[previous.durable.length - 1] : undefined;
  const deltaStartIndex = lastMatchedDurable ? lastMatchedDurable.originalIndex + 1 : 0;
  return { kind: "reuse", deltaStartIndex };
}

export interface UpstreamCompactionAlert {
  readonly providerId: string;
  readonly acpSessionId: string;
  readonly previousInputTokens: number;
  readonly currentInputTokens: number;
}

const MIN_WATERLINE_FOR_CLIFF_CHECK = 16_000;
const CLIFF_DROP_RATIO = 0.65;

/**
 * Detect a sudden inputTokens cliff drop on a warmly reused ACP session (indicating
 * that the external ACP server silently triggered its own auto-compaction).
 */
export function detectUpstreamCompactionCliff(
  previousInputTokens: number | undefined,
  currentInputTokens: number | undefined,
  options?: { minWaterline?: number; dropRatio?: number },
): boolean {
  if (previousInputTokens === undefined || currentInputTokens === undefined) return false;
  const minWaterline = options?.minWaterline ?? MIN_WATERLINE_FOR_CLIFF_CHECK;
  const dropRatio = options?.dropRatio ?? CLIFF_DROP_RATIO;
  if (previousInputTokens < minWaterline) return false;
  return currentInputTokens > 0 && currentInputTokens < previousInputTokens * dropRatio;
}
