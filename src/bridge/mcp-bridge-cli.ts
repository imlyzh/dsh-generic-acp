import { StringDecoder } from "node:string_decoder";
import { MCP_BRIDGE_TOKEN_ENV, MCP_BRIDGE_URL_ENV } from "./mcp-server.js";

export interface StdioToHttpBridgeOptions {
  url?: string;
  token?: string;
  argv?: readonly string[];
  env?: NodeJS.ProcessEnv;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  fetchImpl?: typeof fetch;
}

export interface BridgeCliEnvSelection {
  urlEnv: string;
  tokenEnv: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseBridgeCliArgs(argv: readonly string[]): BridgeCliEnvSelection {
  let urlEnv = MCP_BRIDGE_URL_ENV;
  let tokenEnv = MCP_BRIDGE_TOKEN_ENV;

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

function writeStdoutLine(stdout: NodeJS.WritableStream, payload: string): void {
  const singleLine = payload.replace(/[\r\n]+/g, " ").trim();
  if (!singleLine) return;
  stdout.write(`${singleLine}\n`);
}

function formatCompactJsonOrRaw(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    return JSON.stringify(JSON.parse(trimmed));
  } catch {
    return trimmed;
  }
}

function writeJsonRpcError(
  stdout: NodeJS.WritableStream,
  id: unknown,
  code: number,
  message: string,
): void {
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

function isJsonRpcErrorEnvelope(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) && parsed.jsonrpc === "2.0" && isRecord(parsed.error);
  } catch {
    return false;
  }
}

async function forwardSseStream(
  response: Response,
  stdout: NodeJS.WritableStream,
): Promise<void> {
  if (!response.body) {
    const fallbackText = await response.text();
    flushSseTextBlock(fallbackText, stdout);
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let dataLines: string[] = [];

  const emitBufferedEvent = (): void => {
    if (dataLines.length === 0) return;
    const combined = dataLines.join("\n");
    dataLines = [];
    const formatted = formatCompactJsonOrRaw(combined);
    if (formatted) {
      writeStdoutLine(stdout, formatted);
    }
  };

  const processLine = (line: string): void => {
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

function flushSseTextBlock(text: string, stdout: NodeJS.WritableStream): void {
  let dataLines: string[] = [];
  const flush = (): void => {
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

export async function runStdioToHttpBridge(
  options: StdioToHttpBridgeOptions = {},
): Promise<void> {
  const argv = options.argv ?? process.argv.slice(2);
  const env = options.env ?? process.env;
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const { urlEnv, tokenEnv } = parseBridgeCliArgs(argv);
  const targetUrl = (options.url ?? env[urlEnv] ?? "").trim();
  const bearerToken = (options.token ?? env[tokenEnv] ?? "").trim();

  if (!targetUrl) {
    const message = `Missing MCP bridge URL (expected environment variable ${urlEnv})`;
    stderr.write(`${message}\n`);
    throw new Error(message);
  }
  if (!bearerToken) {
    const message = `Missing MCP bridge token (expected environment variable ${tokenEnv})`;
    stderr.write(`${message}\n`);
    throw new Error(message);
  }

  const inFlight = new Set<Promise<void>>();

  const handleLine = async (rawLine: string): Promise<void> => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeJsonRpcError(stdout, null, -32700, "Parse error");
      return;
    }

    const parsedRecord = isRecord(parsed) ? parsed : undefined;
    const hasId =
      parsedRecord !== undefined &&
      Object.prototype.hasOwnProperty.call(parsedRecord, "id") &&
      parsedRecord.id !== undefined;
    const requestId = hasId ? parsedRecord.id : undefined;

    try {
      const response = await fetchImpl(targetUrl, {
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
          writeStdoutLine(stdout, formatCompactJsonOrRaw(errorText));
          return;
        }
        const detail = errorText.trim() || response.statusText || "HTTP error";
        writeJsonRpcError(
          stdout,
          requestId,
          -32000,
          `Upstream MCP bridge returned HTTP ${response.status}: ${detail}`,
        );
        return;
      }

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (contentType.includes("text/event-stream")) {
        await forwardSseStream(response, stdout);
        return;
      }

      const responseText = await response.text();
      const formatted = formatCompactJsonOrRaw(responseText);
      if (formatted) {
        writeStdoutLine(stdout, formatted);
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      stderr.write(`[dsh-generic-acp-mcp-bridge] upstream error: ${detail}\n`);
      if (hasId) {
        writeJsonRpcError(
          stdout,
          requestId,
          -32000,
          `Bridge upstream request failed: ${detail}`,
        );
      }
    }
  };

  const enqueueLine = (line: string): void => {
    const task = handleLine(line).finally(() => {
      inFlight.delete(task);
    });
    inFlight.add(task);
  };

  await new Promise<void>((resolve, reject) => {
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    let finished = false;

    const onData = (chunk: Buffer | string): void => {
      buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
      const lines = buffer.split(/\r\n|\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        enqueueLine(line);
      }
    };

    const onEnd = (): void => {
      if (finished) return;
      finished = true;
      buffer += decoder.end();
      if (buffer.trim().length > 0) {
        enqueueLine(buffer);
      }
      void Promise.allSettled([...inFlight]).then(() => resolve());
    };

    const onError = (err: Error): void => {
      if (finished) return;
      finished = true;
      reject(err);
    };

    stdin.on("data", onData);
    stdin.once("end", onEnd);
    stdin.once("error", onError);
  });
}
