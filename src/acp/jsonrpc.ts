export const JSONRPC_PARSE_ERROR = -32700;
export const JSONRPC_INVALID_REQUEST = -32600;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INVALID_PARAMS = -32602;
export const JSONRPC_INTERNAL_ERROR = -32603;

export class JsonRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "JsonRpcError";
    this.code = code;
    this.data = data;
  }
}

export interface JsonRpcStdioPeerOptions {
  onNotification?: (method: string, params: unknown) => void;
  onRequest?: (method: string, params: unknown) => Promise<unknown> | unknown;
  onClose?: (err?: Error) => void;
}

export interface JsonRpcRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" && reason ? reason : "JSON-RPC request aborted");
  err.name = "AbortError";
  return err;
}

export class JsonRpcStdioPeer {
  readonly #stdin: NodeJS.WritableStream;
  readonly #stdout: NodeJS.ReadableStream;
  readonly #options: JsonRpcStdioPeerOptions;
  readonly #pending = new Map<string, PendingRequest>();
  #nextId = 0;
  #buffer = "";
  #closed = false;

  readonly #onStdoutData = (chunk: Buffer | string): void => {
    if (this.#closed) return;
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    this.#buffer += text;
    let nlIndex = this.#buffer.indexOf("\n");
    while (nlIndex !== -1) {
      const rawLine = this.#buffer.slice(0, nlIndex);
      this.#buffer = this.#buffer.slice(nlIndex + 1);
      this.#handleLine(rawLine);
      if (this.#closed) return;
      nlIndex = this.#buffer.indexOf("\n");
    }
  };

  readonly #onStdoutEnd = (): void => {
    if (this.#buffer.trim().length > 0 && !this.#closed) {
      const trailing = this.#buffer;
      this.#buffer = "";
      this.#handleLine(trailing);
    }
    this.close(new Error("JSON-RPC stdout stream ended"));
  };

  readonly #onStdoutClose = (): void => {
    this.close(new Error("JSON-RPC stdout stream closed"));
  };

  readonly #onStdoutError = (err: Error): void => {
    this.close(err);
  };

  readonly #onStdinError = (err: Error): void => {
    this.close(err);
  };

  readonly #onStdinClose = (): void => {
    this.close(new Error("JSON-RPC stdin stream closed"));
  };

  constructor(
    stdin: NodeJS.WritableStream,
    stdout: NodeJS.ReadableStream,
    options: JsonRpcStdioPeerOptions = {},
  ) {
    this.#stdin = stdin;
    this.#stdout = stdout;
    this.#options = options;

    this.#stdout.on("data", this.#onStdoutData);
    this.#stdout.on("end", this.#onStdoutEnd);
    this.#stdout.on("close", this.#onStdoutClose);
    this.#stdout.on("error", this.#onStdoutError);
    this.#stdin.on("error", this.#onStdinError);
    this.#stdin.on("close", this.#onStdinClose);
  }

  get closed(): boolean {
    return this.#closed;
  }

  request<T = unknown>(
    method: string,
    params?: unknown,
    options?: JsonRpcRequestOptions,
  ): Promise<T> {
    if (this.#closed) {
      return Promise.reject(new Error(`JSON-RPC peer is closed (method: ${method})`));
    }
    if (options?.signal?.aborted) {
      return Promise.reject(createAbortError(options.signal.reason));
    }

    const id = ++this.#nextId;
    const key = String(id);

    return new Promise<T>((resolve, reject) => {
      const entry: PendingRequest = {
        resolve: (value) => resolve(value as T),
        reject,
      };

      if (options?.timeoutMs !== undefined && options.timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          const pending = this.#takePending(key);
          if (!pending) return;
          pending.reject(
            new Error(`JSON-RPC request "${method}" timed out after ${options.timeoutMs}ms`),
          );
        }, options.timeoutMs);
      }

      if (options?.signal) {
        const signal = options.signal;
        const onAbort = (): void => {
          const pending = this.#takePending(key);
          if (!pending) return;
          pending.reject(createAbortError(signal.reason));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        entry.cleanupAbort = () => signal.removeEventListener("abort", onAbort);
      }

      this.#pending.set(key, entry);

      const payload: Record<string, unknown> = {
        jsonrpc: "2.0",
        id,
        method,
      };
      if (params !== undefined) {
        payload.params = params;
      }

      try {
        this.#writeMessage(payload);
      } catch (err) {
        const pending = this.#takePending(key);
        pending?.reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.#closed) return;
    const payload: Record<string, unknown> = {
      jsonrpc: "2.0",
      method,
    };
    if (params !== undefined) {
      payload.params = params;
    }
    try {
      this.#writeMessage(payload);
    } catch {
      // Ignore write failures on notifications; stream error listener handles close.
    }
  }

  close(reason?: Error): void {
    if (this.#closed) return;
    this.#closed = true;

    this.#stdout.off("data", this.#onStdoutData);
    this.#stdout.off("end", this.#onStdoutEnd);
    this.#stdout.off("close", this.#onStdoutClose);
    this.#stdout.off("error", this.#onStdoutError);
    this.#stdin.off("error", this.#onStdinError);
    this.#stdin.off("close", this.#onStdinClose);

    const closeErr = reason ?? new Error("JSON-RPC peer closed");
    const entries = [...this.#pending.values()];
    this.#pending.clear();
    for (const entry of entries) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      entry.reject(closeErr);
    }

    try {
      this.#options.onClose?.(reason);
    } catch {
      // Ignore listener errors during close.
    }
  }

  #takePending(key: string): PendingRequest | undefined {
    const entry = this.#pending.get(key);
    if (!entry) return undefined;
    this.#pending.delete(key);
    if (entry.timer) clearTimeout(entry.timer);
    entry.cleanupAbort?.();
    return entry;
  }

  #writeMessage(payload: Record<string, unknown>): void {
    if (this.#closed) {
      throw new Error("JSON-RPC peer is closed");
    }
    const line = JSON.stringify(payload) + "\n";
    this.#stdin.write(line, "utf8");
  }

  #handleLine(rawLine: string): void {
    const line = rawLine.replace(/\r$/, "").trim();
    if (!line) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // Ignore non-JSON stdout noise lines without crashing.
      return;
    }

    if (!isRecord(parsed)) return;

    const hasMethod = typeof parsed.method === "string";
    const hasId = parsed.id !== undefined && parsed.id !== null;

    // Incoming response to our outgoing request
    if (!hasMethod && hasId && ("result" in parsed || "error" in parsed)) {
      const pending = this.#takePending(String(parsed.id));
      if (!pending) return;
      if ("error" in parsed && parsed.error !== undefined && parsed.error !== null) {
        const errObj = isRecord(parsed.error) ? parsed.error : {};
        const code = typeof errObj.code === "number" ? errObj.code : -32000;
        const message =
          typeof errObj.message === "string" && errObj.message
            ? errObj.message
            : `JSON-RPC error (${code})`;
        pending.reject(new JsonRpcError(code, message, errObj.data));
      } else {
        pending.resolve(parsed.result);
      }
      return;
    }

    // Incoming request from peer
    if (hasMethod && hasId) {
      const reqId = parsed.id;
      const method = parsed.method as string;
      const params = parsed.params;
      void this.#handleIncomingRequest(reqId, method, params);
      return;
    }

    // Incoming notification from peer
    if (hasMethod && !hasId) {
      try {
        this.#options.onNotification?.(parsed.method as string, parsed.params);
      } catch {
        // Swallow notification handler errors to keep transport loop alive.
      }
    }
  }

  async #handleIncomingRequest(id: unknown, method: string, params: unknown): Promise<void> {
    const handler = this.#options.onRequest;
    if (!handler) {
      this.#sendErrorResponse(id, JSONRPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
      return;
    }
    try {
      const result = await handler(method, params);
      if (this.#closed) return;
      this.#writeMessage({
        jsonrpc: "2.0",
        id,
        result: result === undefined ? null : result,
      });
    } catch (err) {
      if (this.#closed) return;
      if (err instanceof JsonRpcError) {
        this.#sendErrorResponse(id, err.code, err.message, err.data);
      } else {
        this.#sendErrorResponse(
          id,
          JSONRPC_INTERNAL_ERROR,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  #sendErrorResponse(id: unknown, code: number, message: string, data?: unknown): void {
    if (this.#closed) return;
    const errorObj: Record<string, unknown> = { code, message };
    if (data !== undefined) {
      errorObj.data = data;
    }
    try {
      this.#writeMessage({ jsonrpc: "2.0", id, error: errorObj });
    } catch {
      // Ignore write failures while shutting down.
    }
  }
}
