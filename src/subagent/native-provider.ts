import { randomUUID } from "node:crypto";
import { AcpProcessClient } from "../acp/client.js";
import type { NormalizedAcpServerConfig } from "../config/schema.js";
import type {
  ContentBlock,
  ResolvedSubagentStartRequest,
  SubagentCapabilities,
  SubagentProvider,
  SubagentResult,
  SubagentRun,
} from "../dsh-contracts.js";
import { extractPromptBlocksText } from "../llm/transcript.js";

const NATIVE_CAPABILITIES: SubagentCapabilities = {
  agentOptions: false,
  agentPreset: false,
  depthLimit: false,
};

export function nativeProviderNameOf(serverId: string): string {
  const clean = serverId.replace(/^acp[._-]/, "").replace(/[^a-zA-Z0-9_-]+/g, "-");
  return `acp-${clean || "agent"}`;
}

/**
 * Optional Path-2 native one-shot ACP SubagentProvider.
 *
 * Runs the external ACP CLI in its own isolated subprocess inside `request.cwd`,
 * allowing it to use its own native tools according to `server.nativePermission`
 * (`"reject"` or `"auto"`), and returns the collected assistant text output.
 */
export class NativeAcpSubagentProvider implements SubagentProvider {
  readonly name: string;
  readonly capabilities: SubagentCapabilities = NATIVE_CAPABILITIES;
  readonly inheritsParentContext = false;
  readonly #server: NormalizedAcpServerConfig;

  constructor(server: NormalizedAcpServerConfig) {
    this.#server = server;
    this.name = nativeProviderNameOf(server.id);
  }

  async start(request: ResolvedSubagentStartRequest): Promise<SubagentRun> {
    if (request.signal.aborted) {
      throw new Error(`Native ACP subagent "${this.name}" aborted before start`);
    }

    const client = await AcpProcessClient.launch({
      command: this.#server.command,
      args: this.#server.args,
      env: this.#server.env,
      cwd: request.cwd,
      cancelGraceMs: this.#server.cancelGraceMs,
      scrubHostSecrets: this.#server.scrubHostSecrets,
      handlers: {
        onPermissionRequest: (perm) => {
          if (this.#server.nativePermission === "auto") {
            const allow = perm.options.find((o) => o.kind === "allow_once" || o.kind === "allow_always");
            if (allow) return { outcome: { outcome: "selected", optionId: allow.optionId } };
          }
          const reject = perm.options.find((o) => o.kind === "reject_once" || o.kind === "reject_always");
          if (reject) return { outcome: { outcome: "selected", optionId: reject.optionId } };
          return { outcome: { outcome: "cancelled" } };
        },
      },
    });

    let acpSessionId: string;
    try {
      const created = await client.newSession({ cwd: request.cwd }, { signal: request.signal });
      acpSessionId = created.sessionId;
    } catch (err) {
      await client.dispose().catch(() => {});
      throw err;
    }

    const runId = `acp-subagent-${this.#server.id}-${randomUUID()}`;
    const textChunks: string[] = [];
    const unsub = client.addSessionUpdateListener(acpSessionId, (update) => {
      if (update.sessionUpdate === "agent_message_chunk") {
        const content = update.content as { text?: string } | string | undefined;
        const text = typeof content === "string" ? content : content?.text;
        if (typeof text === "string" && text.length > 0) {
          textChunks.push(text);
        }
      }
    });

    const promptText = extractPromptBlocksText(request.prompt);
    let disposed = false;

    const promptPromise = client.prompt(
      { sessionId: acpSessionId, prompt: [{ type: "text", text: promptText }] },
      { timeoutMs: this.#server.promptTimeoutMs },
    );

    const onAbort = () => {
      void client.cancelAndWait(acpSessionId, promptPromise, this.#server.cancelGraceMs);
    };
    request.signal.addEventListener("abort", onAbort, { once: true });

    const result: Promise<SubagentResult> = promptPromise.then<SubagentResult, SubagentResult>(
      (res): SubagentResult => {
        const joined = textChunks.join("");
        const output: ContentBlock[] = joined ? [{ type: "text", text: joined }] : [];
        if (res.stopReason === "cancelled" || request.signal.aborted) {
          return { output, stopReason: "aborted", diagnostic: "Native ACP subagent cancelled" };
        }
        if (res.stopReason === "max_tokens") {
          return { output, stopReason: "max-tokens" };
        }
        return { output, stopReason: "completed" };
      },
      (err: unknown): SubagentResult => {
        const joined = textChunks.join("");
        const output: ContentBlock[] = joined ? [{ type: "text", text: joined }] : [];
        if (request.signal.aborted) {
          return { output, stopReason: "aborted", diagnostic: "Native ACP subagent aborted" };
        }
        const diag = err instanceof Error ? err.message : String(err);
        return { output, stopReason: "error", diagnostic: diag.slice(0, 4000) };
      },
    ).finally(() => {
      request.signal.removeEventListener("abort", onAbort);
      unsub();
    });

    const dispose = async (): Promise<void> => {
      if (disposed) return;
      disposed = true;
      request.signal.removeEventListener("abort", onAbort);
      unsub();
      await client.cancelAndWait(acpSessionId, promptPromise, this.#server.cancelGraceMs).catch(() => {});
      await client.dispose().catch(() => {});
    };

    return { id: runId, result, dispose };
  }
}
