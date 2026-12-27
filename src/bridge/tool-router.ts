import type { ToolSchema as ToolDefinition } from "../dsh-contracts.js";
import { sanitizeToolJsonSchema } from "./schema-sanitizer.js";

export const ROUTER_TOOL_NAME = "dsh_call_tool";
export const DEFAULT_MAX_TOOL_FULL_NAME_LEN = 64;
export const DEFAULT_MAX_TOOLS_PAYLOAD_BYTES = 44_000;

const coreNames = new Set([
  "run_code", "read", "edit", "apply_patch", "write", "bash", "glob", "grep", "read_image", "web_search", "web_fetch",
]);

function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

function shorten(value: string, length: number): string {
  if (value.length <= length) return value;
  return value.slice(0, length - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd() + "…";
}

interface ExposedTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  _meta?: { "antigravity/alwaysLoad": true };
}

export interface BridgeToolExposurePlan {
  readonly exposedTools: readonly ExposedTool[];
  readonly routedToolNames: ReadonlySet<string>;
  readonly directToolNames?: ReadonlySet<string>;
}

interface ExposureOptions {
  serverName: string;
  maxFullNameLen?: number;
  maxPayloadBytes?: number;
  sanitizeSchemas?: boolean;
  eagerAlwaysLoad?: boolean;
}

export function toMcpInputSchema(parameters: Record<string, unknown>, sanitize: boolean): Record<string, unknown> {
  if (sanitize) return sanitizeToolJsonSchema(parameters);
  if (typeof parameters.type === "string") return parameters;
  return { type: "object", properties: {}, ...parameters };
}

export function planBridgeToolExposure(
  tools: readonly ToolDefinition[],
  options: ExposureOptions,
): BridgeToolExposurePlan {
  const prefix = `mcp_${options.serverName.replace(/[^a-zA-Z0-9_-]/g, "_")}_`;
  const maxLength = options.maxFullNameLen ?? DEFAULT_MAX_TOOL_FULL_NAME_LEN;
  const meta = options.eagerAlwaysLoad ? { _meta: { "antigravity/alwaysLoad": true as const } } : {};
  const direct: ExposedTool[] = [];
  const routedToolNames = new Set<string>();
  const router: ExposedTool = {
    name: ROUTER_TOOL_NAME,
    description: "Call an overflow/routed DSH tool listed below by exact name and JSON object arguments.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Exact target DSH tool name." },
        arguments: { type: "object", additionalProperties: true, description: "JSON object of arguments matching the tool signature." },
      },
      required: ["name"],
    },
    ...meta,
  };

  const budget = options.maxPayloadBytes ?? DEFAULT_MAX_TOOLS_PAYLOAD_BYTES;
  const summaries: string[] = [];
  let directoryBytes = 0;
  function route({ name, description }: ToolDefinition | ExposedTool): void {
    routedToolNames.add(name);
    const summary = `\n${name} — ${shorten(description.split(/\r?\n/, 1)[0] ?? "", 48)}`;
    summaries.push(summary);
    directoryBytes += bytes(summary) - 2; // Exclude the JSON string quotes.
  }

  for (const tool of tools) {
    const { name, description, parameters } = tool;
    if (name === ROUTER_TOOL_NAME || !/^[a-zA-Z0-9_-]+$/.test(name) || prefix.length + name.length > maxLength) {
      route(tool);
    } else {
      direct.push({ name, description, inputSchema: toMcpInputSchema(parameters, !!options.sanitizeSchemas), ...meta });
    }
  }

  // Count commas with each entry and subtract the final comma for nonempty lists.
  const overhead = bytes({ tools: [] }) - 1;
  const routerBytes = bytes(router) + 1;
  const entryBytes = (tool: ExposedTool) => bytes(tool) + 1;
  let directBytes = direct.reduce((sum, tool) => sum + entryBytes(tool), 0);
  const total = () => overhead + directBytes + (routedToolNames.size ? routerBytes + directoryBytes : 0);
  if (total() > budget) {
    for (const tool of direct) {
      if (!coreNames.has(tool.name)) tool.description = shorten(tool.description, 160);
    }
    directBytes = direct.reduce((sum, tool) => sum + entryBytes(tool), 0);
  }

  if (total() > budget) {
    const candidates = direct.map(tool => ({ tool, size: entryBytes(tool) }))
      .sort((a, b) => Number(coreNames.has(a.tool.name)) - Number(coreNames.has(b.tool.name)) || b.size - a.size);
    for (const { tool, size } of candidates) {
      if (total() <= budget) break;
      if (coreNames.has(tool.name) && overhead + directBytes + routerBytes <= budget) break;
      directBytes -= size;
      route(tool);
    }
  }

  const exposedTools = direct.filter(tool => !routedToolNames.has(tool.name));
  const directToolNames = new Set(exposedTools.map(tool => tool.name));
  if (routedToolNames.size) {
    // Very large directories may only fit names. Keep every target callable even then.
    if (total() <= budget) {
      router.description += summaries.join("");
    } else {
      let remaining = budget - overhead - directBytes - routerBytes;
      for (const name of routedToolNames) {
        remaining -= bytes(`\n${name}`) - 2;
        if (remaining < 0) break;
        router.description += `\n${name}`;
      }
    }
    exposedTools.push(router);
  }
  return { exposedTools, routedToolNames, directToolNames };
}

function parseObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (typeof value !== "object" || !value || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

export function unwrapRoutedToolCall(
  name: string,
  rawArgs: unknown,
  plan: BridgeToolExposurePlan,
): { targetName: string; targetArgs: Record<string, unknown> } | { error: string } {
  const args = parseObject(rawArgs === undefined ? {} : rawArgs);
  if (!args) return { error: "Tool arguments must be a JSON object." };
  if (name !== ROUTER_TOOL_NAME) return { targetName: name, targetArgs: args };
  if (typeof args.name !== "string" || !args.name) return { error: "A routed tool name is required." };
  const isRouted = plan.routedToolNames.has(args.name);
  const isDirect =
    args.name !== ROUTER_TOOL_NAME &&
    (plan.directToolNames?.has(args.name) ?? plan.exposedTools.some((t) => t.name === args.name));
  if (!isRouted && !isDirect) return { error: `Unknown routed tool: ${args.name}` };
  const targetArgs = parseObject(args.arguments === undefined ? {} : args.arguments);
  if (!targetArgs) return { error: "Routed arguments must be an object or a JSON object string." };
  return { targetName: args.name, targetArgs };
}
