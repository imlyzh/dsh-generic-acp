#!/usr/bin/env node
import { StringDecoder } from "node:string_decoder";
import process from "node:process";

const DEFAULT_URL_ENV = "DSH_GENERIC_ACP_MCP_URL";
const DEFAULT_TOKEN_ENV = "DSH_GENERIC_ACP_MCP_TOKEN";

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCliArgs(argv) {
  let urlEnv = DEFAULT_URL_ENV;
  let tokenEnv = DEFAULT_TOKEN_ENV;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;

    if (arg === "--url-env") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("Missing environment variable name after --url-env");
      }
      urlEnv = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--url-env=")) {
      const val = arg.slice("--url-env=".length).trim();
      if (!val) {
        throw new Error("Empty environment variable name for --url-env");
      }
      urlEnv = val;
      continue;
    }
    if (arg === "--token-env") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("Missing environment variable name after --token-env");
      }
      tokenEnv = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--token-env=")) {
      const val = arg.slice("--token-env=".length).trim();
      if (!val) {
        throw new Error("Empty environment variable name for --token-env");
      }
      tokenEnv = val;
      continue;
    }
    if (arg === "--token" || arg.startsWith("--token=") || arg === "--url" || arg.startsWith("--url=")) {
      throw new Error("Passing secret URL or token directly via CLI arguments is forbidden; use environment variables instead");
    }
  }

  return { urlEnv, tokenEnv };
}

function writeStdoutLine(stdout, payload) {
  const singleLine = payload.replace(/[\r\n]+/g, " ").trim();
  if (!singleLine) return;
  stdout.write(`${singleLine}\n`);
}

function formatCompactJsonOrRaw(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    return JSON.stringify(JSON.parse(trimmed));
  } catch {
    return trimmed;
  }
}

function writeJsonRpcError(stdout, id, code, message) {
  const normalizedId =
    id === null || typeof id === "string" || typeof id === "number" ? id : null;
  writeStdoutLine(
    stdout,
    JSON.stringify({
      jsonrpc: "2.0",
      id: normalizedId,
      error: { code, message },
    }),
  );
}

function isJsonRpcErrorEnvelope(text) {
  try {
    const parsed = JSON.parse(text);
    return isRecord(parsed) && parsed.jsonrpc === "2.0" && isRecord(parsed.error);
  } catch {
    return false;
  }
}

function flushSseTextBlock(text, stdout) {
  let dataLines = [];
  const flush = () => {
    if (dataLines.length === 0) return;
    const combined = dataLines.join("\n");
    dataLines = [];
    const formatted = formatCompactJsonOrRaw(combined);
    if (formatted) {
      writeStdoutLine(stdout, formatted);
    }
  };

  for (const line of text.split(/\r\n|\n|\r/)) {
    if (line === "") {
      flush();
    } else if (line.startsWith("data:")) {
      const raw = line.slice("data:".length);
      dataLines.push(raw.startsWith(" ") ? raw.slice(1) : raw);
    }
  }
  flush();
}

async function forwardSseStream(response, stdout) {
  if (!response.body) {
    const fallbackText = await response.text();
    flushSseTextBlock(fallbackText, stdout);
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let dataLines = [];

  const emitBufferedEvent = () => {
    if (dataLines.length === 0) return;
    const combined = dataLines.join("\n");
    dataLines = [];
    const formatted = formatCompactJsonOrRaw(combined);
    if (formatted) {
      writeStdoutLine(stdout, formatted);
    }
  };

  const processLine = (line) => {
    if (line === "") {
      emitBufferedEvent();
      return;
    }
    if (line.startsWith(":")) {
      return;
    }
    if (line.startsWith("data:")) {
      const raw = line.slice("data:".length);
      dataLines.push(raw.startsWith(" ") ? raw.slice(1) : raw);
    }
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r\n|\n|\r/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        processLine(line);
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      for (const line of buffer.split(/\r\n|\n|\r/)) {
        processLine(line);
      }
    }
    emitBufferedEvent();
  } finally {
    reader.releaseLock();
  }
}

async function main() {
  const { urlEnv, tokenEnv } = parseCliArgs(process.argv.slice(2));
  const targetUrl = (process.env[urlEnv] ?? "").trim();
  const bearerToken = (process.env[tokenEnv] ?? "").trim();

  if (!targetUrl) {
    process.stderr.write(`Missing MCP bridge URL (expected environment variable ${urlEnv})\n`);
    process.exitCode = 1;
    return;
  }
  if (!bearerToken) {
    process.stderr.write(`Missing MCP bridge token (expected environment variable ${tokenEnv})\n`);
    process.exitCode = 1;
    return;
  }

  const inFlight = new Set();

  const handleLine = async (rawLine) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;

    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeJsonRpcError(process.stdout, null, -32700, "Parse error");
      return;
    }

    const hasId = isRecord(parsed) && Object.prototype.hasOwnProperty.call(parsed, "id") && parsed.id !== undefined;
    const requestId = hasId ? parsed.id : undefined;

    try {
      const response = await fetch(targetUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${bearerToken}`,
        },
        body: trimmed,
      });

      if (response.status === 202 || response.status === 204) {
        await response.body?.cancel().catch(() => {});
        return;
      }

      if (!response.ok) {
        const errorText = await response.text().catch(() => "");
        if (!hasId) {
          return;
        }
        if (isJsonRpcErrorEnvelope(errorText)) {
          writeStdoutLine(process.stdout, formatCompactJsonOrRaw(errorText));
          return;
        }
        const detail = errorText.trim() || response.statusText || "HTTP error";
        writeJsonRpcError(
          process.stdout,
          requestId,
          -32000,
          `Upstream MCP bridge returned HTTP ${response.status}: ${detail}`,
        );
        return;
      }

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (contentType.includes("text/event-stream")) {
        await forwardSseStream(response, process.stdout);
        return;
      }

      const responseText = await response.text();
      const formatted = formatCompactJsonOrRaw(responseText);
      if (formatted) {
        writeStdoutLine(process.stdout, formatted);
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[dsh-generic-acp-mcp-bridge] upstream error: ${detail}\n`);
      if (hasId) {
        writeJsonRpcError(
          process.stdout,
          requestId,
          -32000,
          `Bridge upstream request failed: ${detail}`,
        );
      }
    }
  };

  const enqueueLine = (line) => {
    const task = handleLine(line).finally(() => {
      inFlight.delete(task);
    });
    inFlight.add(task);
  };

  await new Promise((resolve, reject) => {
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    let finished = false;

    process.stdin.on("data", (chunk) => {
      buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
      const lines = buffer.split(/\r\n|\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        enqueueLine(line);
      }
    });

    process.stdin.once("end", () => {
      if (finished) return;
      finished = true;
      buffer += decoder.end();
      if (buffer.trim().length > 0) {
        enqueueLine(buffer);
      }
      void Promise.allSettled([...inFlight]).then(() => resolve());
    });

    process.stdin.once("error", (err) => {
      if (finished) return;
      finished = true;
      reject(err);
    });
  });
}

main().catch((err) => {
  const detail = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[dsh-generic-acp-mcp-bridge] fatal: ${detail}\n`);
  process.exitCode = 1;
});
