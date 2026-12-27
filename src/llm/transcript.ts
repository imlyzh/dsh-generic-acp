import type {
  AcpPromptBlock,
  ContentBlock,
  ImageBlock,
  ImageReader,
  McpToolContentBlock,
  RequestMessage,
  ToolSchema,
} from "../dsh-contracts.js";

export const MID_TURN_EVENTS_OPEN = "<dsh-mid-turn-events>";
export const MID_TURN_EVENTS_CLOSE = "</dsh-mid-turn-events>";
export const MID_TURN_EVENTS_NOTICE =
  "The following host events and context notifications (such as subagent completion reports, background job results, skill updates, or system reminders) were delivered by DSH during tool execution. They are NOT part of the tool output above; please read and handle them as well:";

const ALLOWED_IMAGE_MEDIA_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

export interface ImageResolveOptions {
  readonly imageSupported?: boolean;
  readonly readImage?: ImageReader;
  readonly signal?: AbortSignal;
}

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
      const img = block as ImageBlock;
      if (img.offloaded) {
        parts.push("[Image offloaded by DSH; pixels not sent]");
      } else {
        const att = img.attachment;
        parts.push(`[Image: ${att?.name ?? att?.path ?? att?.attachmentId ?? "attached"}]`);
      }
    } else if (block.type === "file") {
      const att = (block as { attachment?: { path?: string; name?: string } }).attachment;
      parts.push(`[File: ${att?.path ?? att?.name ?? "attached"}]`);
    }
  }
  return parts.join("\n");
}

function extractImageBlocks(message: RequestMessage): ImageBlock[] {
  if (typeof message.content === "string") return [];
  const out: ImageBlock[] = [];
  for (const block of message.content) {
    if (block && typeof block === "object" && block.type === "image") {
      out.push(block as ImageBlock);
    }
  }
  return out;
}

export async function resolveImageBlock(
  block: ImageBlock,
  options: ImageResolveOptions = {},
): Promise<AcpPromptBlock> {
  if (options.signal?.aborted) {
    throw options.signal.reason instanceof Error ? options.signal.reason : new Error("Image read aborted");
  }
  if (block.offloaded) {
    return { type: "text", text: "[Image offloaded by DSH; pixels were not sent.]" };
  }
  const ref = block.attachment;
  if (!ref) {
    return { type: "text", text: "[Image reference missing attachment metadata; pixels not sent.]" };
  }
  if (!options.imageSupported || !options.readImage) {
    const label = ref.name ?? ref.attachmentId ?? ref.path ?? "attached";
    return {
      type: "text",
      text: `[Image omitted (${label}): upstream ACP agent or host attachment service does not support image pixels.]`,
    };
  }
  try {
    const stored = await options.readImage(ref, options.signal);
    const mediaType = stored.ref?.mediaType ?? ref.mediaType ?? ref.mimeType ?? "";
    const idMismatch =
      ref.attachmentId !== undefined &&
      stored.ref?.attachmentId !== undefined &&
      stored.ref.attachmentId !== ref.attachmentId;
    const bytesMismatch =
      ref.bytes !== undefined &&
      stored.data instanceof Uint8Array &&
      stored.data.byteLength !== ref.bytes;
    if (
      !(stored.data instanceof Uint8Array) ||
      stored.data.byteLength === 0 ||
      !ALLOWED_IMAGE_MEDIA_TYPES.has(mediaType) ||
      idMismatch ||
      bytesMismatch
    ) {
      return {
        type: "text",
        text: "[Image omitted: host attachment payload failed integrity or media-type check.]",
      };
    }
    return {
      type: "image",
      mimeType: mediaType,
      data: Buffer.from(stored.data.buffer, stored.data.byteOffset, stored.data.byteLength).toString("base64"),
    };
  } catch (err) {
    if (options.signal?.aborted) throw err;
    const label = ref.name ?? ref.attachmentId ?? "attached";
    const detail = err instanceof Error ? err.message : String(err);
    return {
      type: "text",
      text: `[Image omitted (${label}): failed to read image bytes (${detail}).]`,
    };
  }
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
    const props = (params.properties && typeof params.properties === "object"
      ? params.properties
      : {}) as Record<string, unknown>;
    const required = new Set<string>(
      Array.isArray(params.required)
        ? params.required.filter((r): r is string => typeof r === "string")
        : [],
    );
    const argList = Object.entries(props).map(([name, propSchema]) => {
      const opt = required.has(name) ? "" : "?";
      return `${name}${opt}: ${summarizeParamType(propSchema)}`;
    });
    lines.push(`- ${tool.name}(${argList.join(", ")})`);
  }
  lines.push("</dsh-tool-signatures>");
  return lines.join("\n");
}

export interface ToolPolicyOptions {
  readonly allowedNativeTools?: readonly string[];
  readonly policyPrompt?: string;
  readonly allowOffloadedMediaRead?: boolean;
  readonly enableNativeImageGeneration?: boolean;
  readonly routedToolNames?: readonly string[];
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
    const routed = (policyOptions.routedToolNames ?? []).filter(Boolean);
    if (routed.length > 0) {
      lines.push(
        `Some overflow or long-named DSH tools (${routed.join(", ")}) are routed through \`dsh_call_tool({ name, arguments })\`; call directly exposed tools directly, and invoke routed tools via \`dsh_call_tool\` using the exact parameter contract in <dsh-tool-signatures>.`,
      );
    }
    if (policyOptions.allowOffloadedMediaRead) {
      lines.push(
        "Only read-only native exception: when a DSH MCP tool returns an image that the host offloads to `file://.../.system_generated/steps/.../media_*`, you may invoke native `read_file` on that exact offloaded path to inspect the pixels.",
      );
    }
  }
  if (policyOptions.enableNativeImageGeneration) {
    lines.push(
      "Native `generate_image` is enabled for image generation/editing: pass `Prompt`, a safe short `ImageName` (no path separators), optional `AspectRatio` (1:1|2:3|3:2|3:4|4:3|9:16|16:9), and optional `ImagePaths` (up to 3 real image paths inside the current workspace or session media directory).",
    );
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

export interface BuildFullPromptOptions {
  system?: string;
  messages: readonly RequestMessage[];
  tools?: readonly ToolSchema[];
  mcpServerName: string;
  includeToolSignatures?: boolean;
  policyPrompt?: string;
  allowedNativeTools?: readonly string[];
  allowOffloadedMediaRead?: boolean;
  enableNativeImageGeneration?: boolean;
  routedToolNames?: readonly string[];
}

export function buildFullPrompt(options: BuildFullPromptOptions): Array<{ type: "text"; text: string }> {
  const sections: string[] = [
    buildToolPolicyBlock(options.mcpServerName, options.tools, {
      allowedNativeTools: options.allowedNativeTools,
      policyPrompt: options.policyPrompt,
      allowOffloadedMediaRead: options.allowOffloadedMediaRead,
      enableNativeImageGeneration: options.enableNativeImageGeneration,
      routedToolNames: options.routedToolNames,
    }),
  ];
  if (options.tools && options.tools.length > 0) {
    const routedSet = new Set(options.routedToolNames ?? []);
    const sigTools = options.includeToolSignatures !== false
      ? options.tools
      : options.tools.filter((t) => routedSet.has(t.name));
    if (sigTools.length > 0) {
      const sigBlock = buildToolSignaturesBlock(sigTools);
      if (sigBlock) sections.push(sigBlock);
    }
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

async function appendMessagesAsPromptBlocks(
  out: AcpPromptBlock[],
  messages: readonly RequestMessage[],
  imageOptions: ImageResolveOptions,
): Promise<void> {
  const pendingText: string[] = [];
  const flushText = (): void => {
    if (pendingText.length > 0) {
      out.push({ type: "text", text: pendingText.join("\n\n") });
      pendingText.length = 0;
    }
  };

  for (const msg of messages) {
    const formatted = formatMessage(msg);
    if (formatted) pendingText.push(formatted);
    const images = extractImageBlocks(msg);
    if (images.length > 0) {
      for (const img of images) {
        const resolved = await resolveImageBlock(img, imageOptions);
        if (resolved.type === "image") {
          flushText();
          out.push(resolved);
        } else if (resolved.text) {
          pendingText.push(resolved.text);
        }
      }
    }
  }
  flushText();
}

export async function buildFullPromptBlocksAsync(
  options: BuildFullPromptOptions & ImageResolveOptions,
): Promise<AcpPromptBlock[]> {
  const headerSections: string[] = [
    buildToolPolicyBlock(options.mcpServerName, options.tools, {
      allowedNativeTools: options.allowedNativeTools,
      policyPrompt: options.policyPrompt,
      allowOffloadedMediaRead: options.allowOffloadedMediaRead,
      enableNativeImageGeneration: options.enableNativeImageGeneration,
      routedToolNames: options.routedToolNames,
    }),
  ];
  if (options.tools && options.tools.length > 0) {
    const routedSet = new Set(options.routedToolNames ?? []);
    const sigTools = options.includeToolSignatures !== false
      ? options.tools
      : options.tools.filter((t) => routedSet.has(t.name));
    if (sigTools.length > 0) {
      const sigBlock = buildToolSignaturesBlock(sigTools);
      if (sigBlock) headerSections.push(sigBlock);
    }
  }
  if (options.system?.trim()) {
    headerSections.push(`<dsh-system>\n${options.system.trim()}\n</dsh-system>`);
  }

  const blocks: AcpPromptBlock[] = [{ type: "text", text: headerSections.join("\n\n") }];
  await appendMessagesAsPromptBlocks(blocks, options.messages, {
    imageSupported: options.imageSupported,
    readImage: options.readImage,
    signal: options.signal,
  });

  // Merge consecutive text blocks so simple text-only prompts remain a single compact text block.
  const merged: AcpPromptBlock[] = [];
  for (const b of blocks) {
    const prev = merged[merged.length - 1];
    if (b.type === "text" && prev && prev.type === "text") {
      prev.text = `${prev.text}\n\n${b.text}`;
    } else {
      merged.push(b);
    }
  }
  return merged;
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

export async function buildDeltaPromptBlocksAsync(
  newMessages: readonly RequestMessage[],
  imageOptions: ImageResolveOptions = {},
): Promise<AcpPromptBlock[]> {
  const blocks: AcpPromptBlock[] = [];
  await appendMessagesAsPromptBlocks(blocks, newMessages, imageOptions);
  return blocks.length > 0 ? blocks : [{ type: "text", text: "Continue." }];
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

export function formatMidTurnEventsText(trailingNotices: readonly RequestMessage[]): string {
  const formatted = trailingNotices.map((m) => formatMessage(m)).filter(Boolean);
  if (formatted.length === 0) return "";
  return `${MID_TURN_EVENTS_OPEN}\n${MID_TURN_EVENTS_NOTICE}\n${formatted.join("\n")}\n${MID_TURN_EVENTS_CLOSE}`;
}

export function formatToolResultPayload(
  toolMessage: RequestMessage,
  trailingNotices: readonly RequestMessage[] = [],
): { content: string; isError: boolean } {
  const parts: string[] = [];
  const main = extractTextFromMessage(toolMessage).trim();
  if (main) parts.push(main);
  const midTurn = formatMidTurnEventsText(trailingNotices);
  if (midTurn) parts.push(midTurn);
  return {
    content: parts.join("\n\n") || (toolMessage.isError ? "Tool execution failed." : "OK"),
    isError: Boolean(toolMessage.isError),
  };
}

/**
 * Build multimodal MCP `tools/call` content blocks for a DSH tool result plus any mid-turn
 * host events (`<dsh-mid-turn-events>`) delivered while the tool was executing.
 */
export async function buildToolResultContentBlocksAsync(
  toolMessage: RequestMessage,
  trailingNotices: readonly RequestMessage[] = [],
  imageOptions: ImageResolveOptions = {},
): Promise<{ content: McpToolContentBlock[]; isError: boolean }> {
  const blocks: McpToolContentBlock[] = [];

  if (typeof toolMessage.content === "string") {
    if (toolMessage.content.trim().length > 0) {
      blocks.push({ type: "text", text: toolMessage.content });
    }
  } else {
    for (const block of toolMessage.content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string") {
        if (block.text.length > 0) blocks.push({ type: "text", text: block.text });
      } else if (block.type === "image") {
        const resolved = await resolveImageBlock(block as ImageBlock, imageOptions);
        blocks.push(resolved);
      } else if (block.type === "file") {
        const att = (block as { attachment?: { path?: string; name?: string } }).attachment;
        blocks.push({ type: "text", text: `[File: ${att?.path ?? att?.name ?? "attached"}]` });
      }
    }
  }

  const midTurnText = formatMidTurnEventsText(trailingNotices);
  if (midTurnText) {
    blocks.push({ type: "text", text: midTurnText });
  }
  for (const notice of trailingNotices) {
    for (const img of extractImageBlocks(notice)) {
      const resolved = await resolveImageBlock(img, imageOptions);
      if (resolved.type === "image") {
        blocks.push(resolved);
      }
    }
  }

  if (blocks.length === 0) {
    blocks.push({ type: "text", text: toolMessage.isError ? "Tool execution failed." : "OK" });
  }

  return {
    content: blocks,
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
