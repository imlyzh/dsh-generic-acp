import { formatAcpError } from "./error-format.js";

export interface UpstreamErrorNotice {
  readonly code: "QUOTA" | "TRANSPORT" | "TIMEOUT" | "ACP_UPSTREAM_ERROR";
  readonly message: string;
  readonly retryAfterMs?: number;
  readonly isRateLimit: boolean;
}

const ERROR_PREFIX = /^(?:(?:upstream|api|rpc|agent executor|server|request) )?error\s*[:：-]\s*/i;
const STATUS = /^(RESOURCE_EXHAUSTED|DEADLINE_EXCEEDED|UNAVAILABLE|INTERNAL)(?:\s*\(code \d{3}\))?(?:$|\s*[:：-]|\s+\()/;
const HTTP_WITH_DETAIL = /^(?:HTTP(?:\/\d(?:\.\d)?)?\s+|status(?: code)?[ :=]+)(429|5\d\d)(?:\s*[:：-]\s*\S|\s+(?:Too Many Requests|RESOURCE_EXHAUSTED|Quota exceeded|Service Unavailable|Internal Server Error|Bad Gateway|Gateway Timeout)\s*[:：(-]|\s+\{)/i;
const HTTP_BANG = /^(?:HTTP(?:\/\d(?:\.\d)?)?\s+|status(?: code)?[ :=]+)?(429|5\d\d)(?:$|\s*[:：-]|\s+(?:Too Many Requests|RESOURCE_EXHAUSTED|Quota exceeded|Service Unavailable|Internal Server Error|Bad Gateway|Gateway Timeout|\{))/i;
const MODEL = /^(?:unknown model (?:id|key)(?:[ :=]+["'`]?[^\s"'`]+["'`]?)?(?:: model not found)?|model not found(?:\s*:\s*\S+)?|the requested model was not found, or your project does not have access to it)\.?$/i;
const QUOTA = /^(?:quota (?:exceeded|exhausted)|rate limit (?:reached|exceeded)|too many requests|(?:5-hour (?:third-party )?)?usage limit reached)(?:$|[.:,;!]| for | retry | please )/i;
const LOAD_FAILURE = /^(?:loadCodeAssist(?: request)? (?:failed|error)|failed to (?:call )?loadCodeAssist)\b/i;
const UPSTREAM_JSON_ERROR_CODES = new Set([
  "429", "500", "502", "503", "504",
  "RESOURCE_EXHAUSTED", "DEADLINE_EXCEEDED", "UNAVAILABLE", "INTERNAL", "NOT_FOUND", "FAILED_PRECONDITION",
]);

function isExplicitJsonErrorCode(val: unknown): boolean {
  if (typeof val === "number") return val === 429 || (val >= 500 && val <= 599);
  if (typeof val === "string") return UPSTREAM_JSON_ERROR_CODES.has(val.trim().toUpperCase());
  return false;
}

function jsonError(text: string, hasWarningOrErrorPrefix: boolean): unknown {
  try {
    const body: unknown = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body)) return;
    const rec = body as Record<string, unknown>;
    if (rec.error && (typeof rec.error === "object" || typeof rec.error === "string")) return body;
    const codeHit = isExplicitJsonErrorCode(rec.code) || isExplicitJsonErrorCode(rec.status) || isExplicitJsonErrorCode(rec.statusCode);
    const hasRetryMeta =
      "retry_after" in rec || "retryAfter" in rec || "resetsAt" in rec || "reset_at" in rec || "retryDelay" in rec;
    if (codeHit && (hasWarningOrErrorPrefix || typeof rec.status === "string" || Array.isArray(rec.details) || typeof rec.error_type === "string" || hasRetryMeta)) {
      return body;
    }
  } catch {
    // A JSON fragment or a JSON example followed by prose is not a notice.
  }
  return undefined;
}

/** Call only with the entire assistant reply of a turn without tool calls. */
export function detectUpstreamErrorNotice(text: string): UpstreamErrorNotice | undefined {
  if (text.length > 2000) return;
  const trimmed = text.trim();
  const hasWarning = /^⚠️?\s*/.test(trimmed);
  const afterWarn = trimmed.replace(/^⚠️?\s*/, "");
  const hasErrorPrefix = ERROR_PREFIX.test(afterWarn);
  const body = afterWarn.replace(ERROR_PREFIX, "");
  if (!body) return;
  let error: unknown;
  if (body.startsWith("{")) {
    error = jsonError(body, hasWarning || hasErrorPrefix);
    if (!error) return;
  } else {
    const httpRe = hasWarning || hasErrorPrefix ? HTTP_BANG : HTTP_WITH_DETAIL;
    const status = STATUS.exec(body)?.[1] ?? httpRe.exec(body)?.[1];
    if (!status && !MODEL.test(body) && !QUOTA.test(body) && !LOAD_FAILURE.test(body)) return;
    const jsonStart = body.indexOf("{");
    if (jsonStart >= 0) {
      const data = jsonError(body.slice(jsonStart), true);
      if (!data) return;
      error = { status, message: body.slice(0, jsonStart), data };
    } else {
      const lines = body.split(/\r?\n/);
      if (lines.length > 2 || (lines[1] && !/^(?:retry-after:|(?:please )?retry in) \d/i.test(lines[1]))) return;
      error = { status, message: body };
    }
  }

  const { code, message, isRateLimit, retryAfterMs } = formatAcpError(error);
  if (code === "ACP_PROMPT_ERROR" || code === "ACP_SESSION_ERROR") {
    if (!MODEL.test(message) && !LOAD_FAILURE.test(message)) return;
    return { code: "ACP_UPSTREAM_ERROR", message, isRateLimit };
  }
  return { code, message, isRateLimit, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
}
