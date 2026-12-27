import { describe, expect, it } from "vitest";
import { JsonRpcError } from "../src/acp/jsonrpc.js";
import { classifyDshErrorCode, formatAcpError, isTransientAcpError } from "../src/llm/error-format.js";
import { detectUpstreamErrorNotice } from "../src/llm/upstream-errors.js";

describe("ACP failure codes and resume mapping", () => {
  it.each([
    [new JsonRpcError(429, "busy"), "QUOTA"],
    [{ failure: { code: "QUOTA" } }, "QUOTA"],
    [new Error("JSON-RPC request timed out after 500ms"), "TIMEOUT"],
    [{ code: "ETIMEDOUT" }, "TIMEOUT"],
    ["DEADLINE_EXCEEDED", "TIMEOUT"],
    [new Error("read failed", { cause: new Error("unexpected EOF") }), "TRANSPORT"],
    ["JSON-RPC peer is closed", "TRANSPORT"],
    ["JSON-RPC stdout stream closed", "TRANSPORT"],
    ["ACP process exited (code=1, signal=null)", "TRANSPORT"],
    [{ code: "EPIPE" }, "TRANSPORT"],
    [{ response: { status: 503 } }, "TRANSPORT"],
    ["HTTP 502", "TRANSPORT"],
    ["temporarily unavailable", "TRANSPORT"],
  ] as const)("preserves the session for %j", (error, code) => {
    expect(classifyDshErrorCode(error, "fallback")).toBe(code);
    expect(formatAcpError(error)).toMatchObject({ code, category: code.toLowerCase(), isRateLimit: code === "QUOTA" });
    expect(isTransientAcpError(error)).toBe(true);
  });

  it.each(["session not found", "unknown session", "-32602", new JsonRpcError(-32602, "timeout parameter invalid"),
    { code: "SESSION_NOT_FOUND", cause: "EOF" }, "invalid parameters"])(
    "does not retain an invalid session for %j", error => expect(isTransientAcpError(error)).toBe(false),
  );

  it("keeps the caller fallback for ordinary failures", () => {
    expect(classifyDshErrorCode("unknown session 429", "fallback")).toBe("fallback");
    expect(classifyDshErrorCode("spawn failed", "fallback")).toBe("fallback");
    expect(formatAcpError("spawn failed", { stage: "session" })).toMatchObject({ code: "ACP_SESSION_ERROR", category: "other" });
  });
});

describe("whole-reply upstream notices", () => {
  it("honors server backoff and discards unrepresentable reset dates", () => {
    expect(detectUpstreamErrorNotice('{"status":503,"retry_after":7}')?.retryAfterMs).toBe(7000);
    expect(detectUpstreamErrorNotice('{"code":429,"retry_after":1e100}')?.retryAfterMs).toBeUndefined();
  });

  it("extracts nested retry metadata without exposing credentials", () => {
    const notice = detectUpstreamErrorNotice(JSON.stringify({ error: {
      code: 429, message: "busy api_key=private123", details: [{ retryDelay: "3.5s" }],
    } }));
    expect(notice).toMatchObject({ code: "QUOTA", isRateLimit: true, retryAfterMs: 3500 });
    expect(notice?.message).toContain("[REDACTED]");
    expect(notice?.message).not.toContain("private123");
  });

  it("preserves explicit retry intervals and redacts bearer tokens", () => {
    const notice = detectUpstreamErrorNotice("Error: HTTP 429 Too Many Requests Bearer secret1234\nRetry-After: 30");
    expect(notice?.retryAfterMs).toBe(30000);
    expect(notice?.message).not.toContain("secret1234");
  });

  it.each([
    ["⚠ RESOURCE_EXHAUSTED (code 429): Quota exceeded", "QUOTA"],
    ["RESOURCE_EXHAUSTED", "QUOTA"],
    ["Quota exceeded. Please retry in 3s.", "QUOTA"],
    ["⚠️ agent executor error: Unknown model ID: test-1", "ACP_UPSTREAM_ERROR"],
    ["unknown model key abc: model not found", "ACP_UPSTREAM_ERROR"],
    ["model not found", "ACP_UPSTREAM_ERROR"],
    ["loadCodeAssist failed: access denied", "ACP_UPSTREAM_ERROR"],
    ["Error: loadCodeAssist failed: HTTP 503", "TRANSPORT"],
    ["UNAVAILABLE: overloaded", "TRANSPORT"],
    ["⚠ INTERNAL (code 500): backend failed", "TRANSPORT"],
    ["DEADLINE_EXCEEDED: waited too long", "TIMEOUT"],
  ])("detects %s", (text, code) => {
    expect(detectUpstreamErrorNotice(text)).toMatchObject({ code, isRateLimit: code === "QUOTA" });
  });

  it.each([
    "", "遇到 HTTP 429 时，可以根据 Retry-After 进行重试。", "这里解释 model not found 的原因。",
    "HTTP 429 means too many requests.", "RESOURCE_EXHAUSTED indicates a quota problem.",
    "Model not found is a common error.", "If you see model not found, check the ID.",
    "Error: here is how to handle 429", "Internal implementation details",
    "RESOURCE_EXHAUSTED: quota exceeded\nHere is a solution.",
    '{"error":{"code":429}} followed by prose', '{"example":{"status":429}}',
    "HTTP 429: " + "a".repeat(2000),
  ])("ignores technical discussion and non-notices %#", text => {
    expect(detectUpstreamErrorNotice(text)).toBeUndefined();
  });
});
