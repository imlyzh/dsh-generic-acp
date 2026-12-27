import { JSONRPC_INVALID_PARAMS } from "../acp/jsonrpc.js";

export type AcpErrorStage = "prompt" | "session";

export interface FormattedAcpError {
  readonly code: "QUOTA" | "TIMEOUT" | "TRANSPORT" | "ACP_PROMPT_ERROR" | "ACP_SESSION_ERROR";
  readonly category: "quota" | "timeout" | "transport" | "other";
  readonly isRateLimit: boolean;
  readonly message: string;
  readonly retryAfterMs?: number;
  readonly resetsAt?: string;
  readonly rawSummary: string;
}

export interface FormatAcpErrorOptions {
  readonly stage?: AcpErrorStage;
  readonly nowMs?: number;
  readonly timeZone?: string;
}

const MAX_RAW_SUMMARY_CHARS = 240;
const MAX_TRAVERSE_DEPTH = 6;

const RATE_LIMIT_STRONG_RE =
  /\b(?:resource_exhausted|rate[\s_-]?limit(?:ed|ing)?|too[\s_-]?many[\s_-]?requests|insufficient[\s_-]?quota|quota[\s_-]?(?:exceeded|exhausted|limit|reached|depleted)|usage[\s_-]?(?:limit|cap)|rate[\s_-]?exceeded|throttl(?:ed|ing)|http\s*429|status(?:\s*code)?\s*[:=]?\s*429)\b/i;
const CONTEXT_LENGTH_RE =
  /\b(?:context(?:\s+length|\s+window)?|input\s+tokens?|max[_\s]?tokens|prompt\s+too\s+long|too\s+many\s+tokens|maximum\s+context)\b/i;
const RATE_LIMIT_CREDIT_RE =
  /(?:\b(?:credit|credits|balance|quota|allowance|capacity|usage\s+limit|token\s+quota)\b[^\n.]{0,40}\b(?:exhausted|exceeded|depleted|insufficient|reached|out|zero|empty)\b|\b(?:exhausted|exceeded|depleted|insufficient|out\s+of)\b[^\n.]{0,40}\b(?:credit|credits|balance|quota|allowance|capacity|usage\s+limit|token\s+quota)\b)/i;
const STATUS_429_RE = /(?:^|\b(?:http(?:\/\d(?:\.\d)?)?|status(?: code)?|code|error)\s*[:=]?\s*)429\b/i;

const RETRY_AFTER_KEYS = new Set([
  "retryafter",
  "retryafterseconds",
  "retryaftersec",
  "retrydelay",
  "retrydelayseconds",
  "retryin",
  "retryinseconds",
  "waitseconds",
]);

const RETRY_AFTER_MS_KEYS = new Set([
  "retryafterms",
  "retrydelayms",
  "retryinms",
  "waitms",
]);

const RESET_AT_KEYS = new Set([
  "resetsat",
  "resetat",
  "resettime",
  "resetstimestamp",
  "resettimestamp",
  "quotaresettime",
  "quotaresettimestamp",
  "quotaresetsat",
  "nextreset",
  "nextresetat",
  "retryat",
  "availableat",
  "xratelimitreset",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Redact credentials, Bearer tokens, API keys, and auth query/header secrets from error text.
 */
export function redactSensitiveErrorText(input: string): string {
  return input
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]")
    .replace(/\b(sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,})\b/g, "[REDACTED_KEY]")
    .replace(/\b(AIza[0-9A-Za-z_-]{20,})\b/g, "[REDACTED_KEY]")
    .replace(/\b((?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,})\b/g, "[REDACTED_TOKEN]")
    .replace(/\b(xox[baprs]-[A-Za-z0-9-]{12,})\b/g, "[REDACTED_TOKEN]")
    .replace(/\b(AKIA[0-9A-Z]{16})\b/g, "[REDACTED_KEY]")
    .replace(
      /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|authorization|secret|password|passwd|cookie|session[_-]?token)\b(["']?\s*[:=]\s*)(["']?)([^\s"',;&}]{6,})\3/gi,
      "$1$2$3[REDACTED]$3",
    );
}

function compactSummary(text: string): string {
  const cleaned = redactSensitiveErrorText(text).replace(/\s+/g, " ").trim();
  if (cleaned.length <= MAX_RAW_SUMMARY_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_RAW_SUMMARY_CHARS - 1)}…`;
}

function parseDurationStringMs(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  // Plain number string (e.g. "45" or "120.5") -> seconds
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const sec = Number(trimmed);
    return Number.isFinite(sec) && sec >= 0 ? Math.round(sec * 1000) : undefined;
  }
  // Compound duration like "2h 15m 30s", "1d 4h", "45s", "3 minutes", "2小时15分"
  const tokenRe =
    /(\d+(?:\.\d+)?)\s*(milliseconds?|msecs?|ms|days?|d|天|hours?|hrs?|hr|h|小时|时|minutes?|mins?|min|m|分钟|分|seconds?|secs?|sec|s|秒)/gi;
  let totalMs = 0;
  let matched = false;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(trimmed)) !== null) {
    const value = Number(m[1]);
    if (!Number.isFinite(value) || value < 0) continue;
    const unit = m[2]!.toLowerCase();
    matched = true;
    if (unit === "ms" || unit.startsWith("msec") || unit.startsWith("millisecond")) {
      totalMs += value;
    } else if (unit === "d" || unit.startsWith("day") || unit === "天") {
      totalMs += value * 86_400_000;
    } else if (unit === "h" || unit.startsWith("hr") || unit.startsWith("hour") || unit === "小时" || unit === "时") {
      totalMs += value * 3_600_000;
    } else if (unit === "m" || unit.startsWith("min") || unit === "分钟" || unit === "分") {
      totalMs += value * 60_000;
    } else {
      totalMs += value * 1000;
    }
  }
  return matched && Number.isFinite(totalMs) && totalMs > 0 ? Math.round(totalMs) : undefined;
}

function parseTimestampMs(value: unknown, nowMs: number): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    // Epoch milliseconds (13 digits, >= 2001-09-09)
    if (value >= 1_000_000_000_000 && value <= 9_999_999_999_999) {
      return Math.round(value);
    }
    // Epoch seconds (10 digits, >= 2001-09-09)
    if (value >= 1_000_000_000 && value <= 9_999_999_999) {
      return Math.round(value * 1000);
    }
    return undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (/^\d{10,13}$/.test(trimmed)) {
      return parseTimestampMs(Number(trimmed), nowMs);
    }
    // Require ISO-8601 date-time or HTTP-date structure to avoid misparsing arbitrary numbers.
    const looksLikeIso = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/i.test(trimmed);
    const looksLikeHttpDate = /^[A-Za-z]{3},\s+\d{2}\s+[A-Za-z]{3}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT$/i.test(trimmed);
    if (looksLikeIso || looksLikeHttpDate) {
      const parsed = Date.parse(trimmed);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

interface ExtractedSignals {
  codes: string[];
  retryAfterMs?: number;
  resetAtMs?: number;
  extraTexts: string[];
}

function inspectStructuredData(
  value: unknown,
  nowMs: number,
  out: ExtractedSignals,
  depth = 0,
  seen = new Set<unknown>(),
): void {
  if (depth > MAX_TRAVERSE_DEPTH || value === null || value === undefined) return;
  if (typeof value === "string") {
    out.extraTexts.push(value);
    return;
  }
  if (typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  // Error.message and Error.cause are normally non-enumerable.
  if (value instanceof Error) {
    out.extraTexts.push(value.message);
    if (value.name === "TimeoutError") out.codes.push(value.name);
    inspectStructuredData(value.cause, nowMs, out, depth + 1, seen);
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      inspectStructuredData(item, nowMs, out, depth + 1, seen);
    }
    return;
  }

  for (const [rawKey, v] of Object.entries(value as Record<string, unknown>)) {
    const key = normalizeKey(rawKey);

    // Status / error code signals
    if (key === "status" || key === "statuscode" || key === "httpstatus" || key === "code" || key === "errorcode" || key === "reason") {
      if (typeof v === "number" || typeof v === "string") out.codes.push(String(v));
    }

    // Retry-After in ms
    if (RETRY_AFTER_MS_KEYS.has(key) && out.retryAfterMs === undefined) {
      if (typeof v === "number" && Number.isFinite(v) && v > 0) {
        out.retryAfterMs = Math.round(v);
      } else if (typeof v === "string") {
        const n = Number(v.trim());
        if (Number.isFinite(n) && n > 0) out.retryAfterMs = Math.round(n);
      }
    }

    // Retry-After in seconds or duration string (or HTTP date)
    if (RETRY_AFTER_KEYS.has(key) && out.retryAfterMs === undefined) {
      if (typeof v === "number" && Number.isFinite(v) && v > 0) {
        out.retryAfterMs = Math.round(v * 1000);
      } else if (typeof v === "string") {
        const dur = parseDurationStringMs(v);
        if (dur !== undefined) {
          out.retryAfterMs = dur;
        } else if (out.resetAtMs === undefined) {
          const ts = parseTimestampMs(v, nowMs);
          if (ts !== undefined) out.resetAtMs = ts;
        }
      }
    }

    // Explicit reset timestamp
    if (RESET_AT_KEYS.has(key) && out.resetAtMs === undefined) {
      const ts = parseTimestampMs(v, nowMs);
      if (ts !== undefined) {
        out.resetAtMs = ts;
      }
    }

    if (typeof v === "object" && v !== null) {
      inspectStructuredData(v, nowMs, out, depth + 1, seen);
    } else if (typeof v === "string" && (key === "message" || key === "detail" || key === "error" || key === "description" || key === "cause")) {
      out.extraTexts.push(v);
    }
  }
}

function inspectTextForTiming(text: string, nowMs: number, out: ExtractedSignals): void {
  // 1. Explicit ISO-8601 timestamp near reset/retry/until wording
  if (out.resetAtMs === undefined) {
    const isoWithContext =
      /(?:reset(?:s)?(?:\s+at|\s*time|\s*_?at)?|retry\s+at|available\s+(?:at|after)|until|after)\s*[:=]?\s*["']?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))["']?/i.exec(
        text,
      );
    const candidateIso = isoWithContext?.[1];
    if (candidateIso) {
      const ts = parseTimestampMs(candidateIso, nowMs);
      if (ts !== undefined) out.resetAtMs = ts;
    }
  }

  // 2. Explicit retry-after header/field in text (seconds or duration)
  if (out.retryAfterMs === undefined) {
    const retryHeader =
      /\bretry[-_\s]?after\b\s*[:=]\s*["']?(\d+(?:\.\d+)?(?:\s*(?:ms|s|sec|seconds?|m|min|minutes?|h|hr|hours?))?)["']?/i.exec(
        text,
      );
    if (retryHeader?.[1]) {
      const dur = parseDurationStringMs(retryHeader[1]);
      if (dur !== undefined) out.retryAfterMs = dur;
    }
  }

  // 3. Relative duration phrases (e.g. "try again in 2h 15m", "wait 45s", "resets in 3 minutes", "2小时15分后重试")
  if (out.retryAfterMs === undefined) {
    const relEn =
      /(?:try\s+again\s+in|retry\s+in|wait(?:\s+about)?|resets?\s+in|available\s+in|back\s+in|cooldown\s+of|\bin)\s+((?:\d+(?:\.\d+)?\s*(?:milliseconds?|msecs?|ms|days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)\s*(?:and\s+|,\s*)?){1,4})/i.exec(
        text,
      );
    if (relEn?.[1]) {
      const dur = parseDurationStringMs(relEn[1]);
      if (dur !== undefined) out.retryAfterMs = dur;
    }
  }
  if (out.retryAfterMs === undefined) {
    const relZh =
      /((?:\d+(?:\.\d+)?\s*(?:天|小时|时|分钟|分|秒)\s*){1,3})(?:后|之后)(?:重试|恢复|重置|可用)/.exec(text);
    if (relZh?.[1]) {
      const dur = parseDurationStringMs(relZh[1]);
      if (dur !== undefined) out.retryAfterMs = dur;
    }
  }
}

function formatLocalDateTime(ms: number, includeSeconds: boolean, timeZone?: string): string {
  const date = new Date(ms);
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      ...(timeZone ? { timeZone } : {}),
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      ...(includeSeconds ? { second: "2-digit" } : {}),
      hour12: false,
    }).formatToParts(date);
    const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? "00";
    const hour = get("hour") === "24" ? "00" : get("hour");
    const base = `${get("year")}-${get("month")}-${get("day")} ${hour}:${get("minute")}`;
    return includeSeconds ? `${base}:${get("second")}` : base;
  } catch {
    return date.toISOString();
  }
}

function formatWaitDuration(ms: number): { zh: string; en: string } {
  const totalSec = Math.max(1, Math.ceil(ms / 1000));
  if (totalSec < 60) {
    return { zh: `${totalSec} 秒`, en: `${totalSec}s` };
  }
  const totalMin = Math.ceil(totalSec / 60);
  if (totalMin < 60) {
    return { zh: `${totalMin} 分钟`, en: `${totalMin}m` };
  }
  const days = Math.floor(totalMin / 1440);
  const remAfterDays = totalMin % 1440;
  const hours = Math.floor(remAfterDays / 60);
  const mins = remAfterDays % 60;
  if (days > 0) {
    const zh = hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`;
    const en = hours > 0 ? `${days}d ${hours}h` : `${days}d`;
    return { zh, en };
  }
  const zh = mins > 0 ? `${hours} 小时 ${mins} 分钟` : `${hours} 小时`;
  const en = mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return { zh, en };
}

const TIMEOUT = /\b(?:timed? out|etimedout|esockettimedout|deadline[ _]exceeded|timeouterror|request timeout|rpc timeout|prompt timeout|gateway timeout)\b|_TIMEOUT\b|超时/i;
const TRANSPORT = /\b(?:epipe|econnreset|econnrefused|econnaborted|enetunreach|ehostunreach|eai_again|err_stream_destroyed|broken pipe|socket hang up|disconnected|bad gateway|service unavailable|temporarily unavailable|internal server error|upstream unreachable|fetch failed|transport error|transport closed|transport failed|unexpected eof|stream eof)\b|_LINK_CLOSED\b/i;
const CLOSED = /\b(?:peer|stream|connection|socket|link|channel|stdin|stdout|transport) (?:is |was |has been )?(?:closed|lost|reset|terminated|refused)|\b(?:process|agent|child)\b[^\n]{0,160}\b(?:exit(?:ed)?|crash(?:ed)?|terminated|killed)\b/i;
const HTTP_FAILURE = /(?:^|\b(?:http(?:\/\d(?:\.\d)?)?|status(?: code)?|code|error)\s*[:=]?\s*)5\d\d\b/i;
const INVALID_SESSION = /\b(?:unknown[ _-]session|session[ _-](?:id[ _-])?not[ _-]found|session[ _-]expired|no[ _-]such[ _-]session|invalid[ _-]session|conversation[ _-]not[ _-]found|failed to (?:parse|load) session|no such file or directory|enoent|corrupt(?:ed)? session)\b|-32602\b/i;

function extractError(err: unknown, nowMs: number) {
  const signals: ExtractedSignals = { codes: [], extraTexts: [] };
  inspectStructuredData(err, nowMs, signals);
  const texts = [...new Set(signals.extraTexts.filter(Boolean))];
  const combined = texts.join(" | ") || signals.codes.join(" | ") || String(err ?? "Unknown ACP error");
  const evidence = [combined, ...signals.codes].join(" | ");
  const invalidSession = signals.codes.includes(String(JSONRPC_INVALID_PARAMS)) || INVALID_SESSION.test(evidence);
  if (invalidSession) {
    return { signals, combined, invalidSession: true, code: undefined };
  }
  const values = [combined, ...texts, ...signals.codes];
  const isContextLength = CONTEXT_LENGTH_RE.test(evidence) && !RATE_LIMIT_STRONG_RE.test(evidence) && !values.some(value => STATUS_429_RE.test(value));
  if (!isContextLength && (signals.codes.includes("QUOTA") || RATE_LIMIT_STRONG_RE.test(evidence) ||
      RATE_LIMIT_CREDIT_RE.test(evidence) || values.some(value => STATUS_429_RE.test(value)))) {
    return { signals, combined, invalidSession, code: "QUOTA" as const };
  }
  if (TIMEOUT.test(evidence) || signals.codes.includes("408") || signals.codes.includes("TIMEOUT")) {
    return { signals, combined, invalidSession, code: "TIMEOUT" as const };
  }
  const transport = signals.codes.includes("TRANSPORT") || TRANSPORT.test(evidence) || CLOSED.test(evidence) ||
    values.some(value => HTTP_FAILURE.test(value) || /^(?:UNAVAILABLE|INTERNAL)(?:\s*[:：(]|$)/.test(value));
  return { signals, combined, invalidSession, code: transport ? "TRANSPORT" as const : undefined };
}

export function classifyDshErrorCode(rawError: unknown, fallbackCode: string): string {
  return extractError(rawError, 0).code ?? fallbackCode;
}

/** A rate limit invalidates the request, but the remote session can still exist. */
export function isTransientAcpError(err: unknown): boolean {
  const { code, invalidSession } = extractError(err, 0);
  return !invalidSession && code !== undefined;
}

/** Preserve explicit retry hints and redact details before crossing the adapter boundary. */
export function formatAcpError(err: unknown, options: FormatAcpErrorOptions = {}): FormattedAcpError {
  const nowMs = options.nowMs ?? Date.now();
  const { signals, combined, code } = extractError(err, nowMs);
  const summary = compactSummary(combined);
  for (const text of signals.extraTexts) inspectTextForTiming(text, nowMs, signals);
  // Discard unusable delays before creating a Date from untrusted provider data.
  let resetAtMs = signals.resetAtMs;
  let retryAfterMs = signals.retryAfterMs;
  if (retryAfterMs !== undefined && !Number.isFinite(new Date(nowMs + retryAfterMs).getTime())) {
    retryAfterMs = undefined;
  }
  if (resetAtMs !== undefined && retryAfterMs === undefined && resetAtMs > nowMs) {
    retryAfterMs = resetAtMs - nowMs;
  } else if (retryAfterMs !== undefined && resetAtMs === undefined && retryAfterMs > 0) {
    resetAtMs = nowMs + retryAfterMs;
  }

  if (code !== "QUOTA") {
    return {
      code: code ?? (options.stage === "session" ? "ACP_SESSION_ERROR" : "ACP_PROMPT_ERROR"),
      category: code === "TIMEOUT" ? "timeout" : code === "TRANSPORT" ? "transport" : "other",
      isRateLimit: false,
      ...(code && retryAfterMs && retryAfterMs > 0 ? { retryAfterMs } : {}),
      message: summary,
      rawSummary: summary,
    };
  }

  const hasExplicitTiming = resetAtMs !== undefined || (retryAfterMs !== undefined && retryAfterMs > 0);
  let timingLine: string;
  if (hasExplicitTiming && resetAtMs !== undefined) {
    const includeSeconds = retryAfterMs !== undefined && retryAfterMs < 60_000;
    const formattedTime = formatLocalDateTime(resetAtMs, includeSeconds, options.timeZone);
    if (retryAfterMs !== undefined && retryAfterMs > 0) {
      const wait = formatWaitDuration(retryAfterMs);
      timingLine = `预计重置时间：${formattedTime}（本地时区），约 ${wait.zh} 后重试 / Resets at ${formattedTime} (local), retry in ~${wait.en}。`;
    } else {
      timingLine = `预计重置时间：${formattedTime}（本地时区） / Resets at ${formattedTime} (local)。`;
    }
  } else {
    timingLine = "上游未返回明确的重置时间或重试间隔，请稍后重试或切换模型/账号 / No explicit reset time reported; please retry later or switch model/account.";
  }

  const friendlyMessage = `上游 ACP 服务触发限流或配额已耗尽（Rate limit / quota exhausted）。${timingLine}（原始摘要：${summary}）`;

  return {
    code: "QUOTA",
    category: "quota",
    isRateLimit: true,
    message: friendlyMessage,
    ...(retryAfterMs !== undefined && retryAfterMs > 0 ? { retryAfterMs } : {}),
    ...(resetAtMs !== undefined ? { resetsAt: new Date(resetAtMs).toISOString() } : {}),
    rawSummary: summary,
  };
}
