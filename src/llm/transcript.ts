import type { ContentBlock, RequestMessage, ToolSchema } from "../dsh-contracts.js";

export function extractTextFromMessage(message: RequestMessage): string {
  if (typeof message.content === "string") return message.content;
  const parts: string[] = [];
  for (const block of message.content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block.type === "reasoning" && typeof block.text === "string") {
      // Omit prior assistant internal reasoning from replay prompts to keep them compact.
      continue;
    } else if (block.type === "tool-call") {
      const name = typeof block.name === "string" ? block.name : "unknown";
      const args = typeof block.arguments === "string" ? block.arguments : "{}";
      parts.push(`[ToolCall ${name}] ${args}`);
    } else if (block.type === "image") {
      const att = (block as { attachment?: { path?: string; name?: string } }).attachment;
      parts.push(`[Image: ${att?.path ?? att?.name ?? "attached"}]`);
    } else if (block.type === "file") {
      const att = (block as { attachment?: { path?: string; name?: string } }).attachment;
      parts.push(`[File: ${att?.path ?? att?.name ?? "attached"}]`);
    }
  }
  return parts.join("\n");
}

function summarizeParamType(schema: unknown): string {
  if (!schema || typeof schema !== "object") return "unknown";
  const s = schema as Record<string, unknown>;
  if (Array.isArray(s.enum) && s.enum.length > 0 && s.enum.length <= 6) {
    return s.enum.map((v) => JSON.stringify(v)).join("|");
  }
  if (typeof s.type === "string") {
    if (s.type === "array") {
      const itemType = summarizeParamType(s.items);
      return itemType === "unknown" ? "array" : `${itemType}[]`;
    }
    return s.type;
  }
  if (Array.isArray(s.type)) {
    return s.type.filter((t): t is string => typeof t === "string").join("|") || "unknown";
  }
  if (Array.isArray(s.anyOf) && s.anyOf.length > 0) {
    return s.anyOf.slice(0, 4).map((sub) => summarizeParamType(sub)).join("|");
  }
  return "unknown";
}

/** Build a compact, exact parameter-signature reference block for bridged DSH tools. */
export function buildToolSignaturesBlock(tools?: readonly ToolSchema[]): string {
  if (!tools || tools.length === 0) return "";
  const lines: string[] = [
    "<dsh-tool-signatures>",
    "Exact parameter contracts for the bridged DSH MCP tools (required parameters omit `?`; do not invent aliases):",
  ];
  for (const tool of tools) {
    const params = tool.parameters && typeof tool.parameters === "object" ? tool.parameters : {};
    const props =
      params.properties && typeof params.properties === "object" && !Array.isArray(params.properties)
        ? (params.properties as Record<string, unknown>)
        : {};
    const reqSet = new Set(
      Array.isArray(params.required) ? params.required.filter((r): r is string => typeof r === "string") : [],
    );
    const sigParts = Object.entries(props).map(([key, propSchema]) => {
      const opt = reqSet.has(key) ? "" : "?";
      return `${key}${opt}: ${summarizeParamType(propSchema)}`;
    });
    lines.push(`- ${tool.name}(${sigParts.join(", ")})`);
  }
  lines.push("</dsh-tool-signatures>");
  return lines.join("\n");
}

export interface ToolPolicyOptions {
  readonly allowedNativeTools?: readonly string[];
  readonly policyPrompt?: string;
}

export function buildToolPolicyBlock(
  serverName: string,
  tools?: readonly ToolSchema[],
  policyOptions: ToolPolicyOptions = {},
): string {
  const allowedNative = (policyOptions.allowedNativeTools ?? []).map((t) => t.trim()).filter(Boolean);
  const extraPolicy = policyOptions.policyPrompt?.trim();
  const lines: string[] = ["<dsh-acp-policy>"];
  if (!tools || tools.length === 0) {
    lines.push("You are serving as the LLM backend for a DeepSeek Harness (DSH) agent turn.");
    if (allowedNative.length > 0) {
      lines.push(`Do NOT invoke native host tools except the explicitly allowlisted tool(s): ${allowedNative.join(", ")}.`);
    } else {
      lines.push("Do NOT invoke any built-in/native filesystem, shell, or editor tools from the ACP host.");
      lines.push("Answer directly using text only.");
    }
  } else {
    const names = tools.map((t) => t.name).join(", ");
    lines.push("You are serving as the LLM backend inside DeepSeek Harness (DSH).");
    lines.push(`All host capabilities are exposed exclusively through the MCP server "${serverName}" (tools: ${names}).`);
    if (allowedNative.length > 0) {
      lines.push(
        `NEVER invoke your own native filesystem, terminal, search, or subagent tools except the explicitly allowlisted native tool(s): ${allowedNative.join(", ")}. Always use the DSH MCP tools for all other actions.`,
      );
    } else {
      lines.push(
        "NEVER invoke your own native filesystem, terminal, search, or subagent tools; always use the DSH MCP tools so every action goes through DSH approvals, sandbox, and session logging.",
      );
    }
    lines.push("If a tool call returns an error or denial, treat it as authoritative and do not bypass it.");
  }
  if (extraPolicy) {
    lines.push(extraPolicy);
  }
  lines.push("</dsh-acp-policy>");
  return lines.join("\n");
}

function formatMessage(msg: RequestMessage): string {
  const body = extractTextFromMessage(msg).trim();
  if (!body) return "";
  if (msg.role === "tool") {
    const idAttr = msg.toolCallId ? ` call_id="${msg.toolCallId}"` : "";
    const nameAttr = msg.toolName ? ` name="${msg.toolName}"` : "";
    const errAttr = msg.isError ? ` is_error="true"` : "";
    return `<dsh-tool-result${nameAttr}${idAttr}${errAttr}>\n${body}\n</dsh-tool-result>`;
  }
  return `<dsh-message role="${msg.role}">\n${body}\n</dsh-message>`;
}

export function buildFullPrompt(
  options: {
    system?: string;
    messages: readonly RequestMessage[];
    tools?: readonly ToolSchema[];
    mcpServerName: string;
    includeToolSignatures?: boolean;
    policyPrompt?: string;
    allowedNativeTools?: readonly string[];
  },
): Array<{ type: "text"; text: string }> {
  const sections: string[] = [
    buildToolPolicyBlock(options.mcpServerName, options.tools, {
      allowedNativeTools: options.allowedNativeTools,
      policyPrompt: options.policyPrompt,
    }),
  ];
  if (options.includeToolSignatures !== false && options.tools && options.tools.length > 0) {
    const sigBlock = buildToolSignaturesBlock(options.tools);
    if (sigBlock) sections.push(sigBlock);
  }
  if (options.system?.trim()) {
    sections.push(`<dsh-system>\n${options.system.trim()}\n</dsh-system>`);
  }
  for (const msg of options.messages) {
    const formatted = formatMessage(msg);
    if (formatted) sections.push(formatted);
  }
  return [{ type: "text", text: sections.join("\n\n") }];
}

export function buildDeltaPrompt(
  newMessages: readonly RequestMessage[],
): Array<{ type: "text"; text: string }> {
  const sections: string[] = [];
  for (const msg of newMessages) {
    const formatted = formatMessage(msg);
    if (formatted) sections.push(formatted);
  }
  const text = sections.length > 0 ? sections.join("\n\n") : "Continue.";
  return [{ type: "text", text }];
}

export interface TrailingToolBatch {
  readonly toolResults: RequestMessage[];
  readonly trailingHostMessages: RequestMessage[];
  readonly startIndex: number;
}

/**
 * Extract trailing tool result messages (and any subsequent non-assistant host/user notices)
 * after the last assistant message, used to resume a parked ACP tool-call turn.
 */
export function extractTrailingToolBatch(messages: readonly RequestMessage[]): TrailingToolBatch {
  let lastAssistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "assistant") {
      lastAssistantIdx = i;
      break;
    }
  }
  const startIndex = lastAssistantIdx + 1;
  const toolResults: RequestMessage[] = [];
  const trailingHostMessages: RequestMessage[] = [];
  for (let i = startIndex; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg) continue;
    if (msg.role === "tool") {
      toolResults.push(msg);
    } else {
      trailingHostMessages.push(msg);
    }
  }
  return { toolResults, trailingHostMessages, startIndex };
}

export function formatToolResultPayload(
  toolMessage: RequestMessage,
  trailingNotices: readonly RequestMessage[] = [],
): { content: string; isError: boolean } {
  const parts: string[] = [];
  const main = extractTextFromMessage(toolMessage).trim();
  if (main) parts.push(main);
  for (const notice of trailingNotices) {
    const text = extractTextFromMessage(notice).trim();
    if (text) {
      parts.push(`<dsh-host-notice role="${notice.role}">\n${text}\n</dsh-host-notice>`);
    }
  }
  return {
    content: parts.join("\n\n") || (toolMessage.isError ? "Tool execution failed." : "OK"),
    isError: Boolean(toolMessage.isError),
  };
}

export function extractPromptBlocksText(blocks: readonly ContentBlock[]): string {
  const parts: string[] = [];
  for (const b of blocks) {
    if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
  }
  return parts.join("\n");
}
