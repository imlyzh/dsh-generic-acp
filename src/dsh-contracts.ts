/**
 * Self-contained TypeScript contracts mirroring DeepSeek Harness 0.4.0-alpha.1
 * (`@deepseek-ai/dsh-llm`, `@deepseek-ai/dsh-subagent`, `@deepseek-ai/dsh-subprocess`, `@deepseek-ai/cordis`).
 *
 * Keeping these structural types local allows standalone typechecking and testing
 * without requiring an Electron ASAR checkout, while remaining 100% structurally
 * compatible with the live DSH runtime when installed as a bundle.
 */

export interface LlmFailure {
  readonly message: string;
  readonly code: string;
  readonly status?: number;
  readonly providerRetryAfterMs?: number;
  readonly requestId?: string;
  readonly traceId?: string;
}

export class GenericLlmError extends Error {
  readonly code: string;
  readonly failure: LlmFailure;

  constructor(failure: LlmFailure, options?: ErrorOptions) {
    super(failure.message, options);
    this.name = "LlmError";
    this.code = failure.code;
    this.failure = { ...failure };
  }

  static fromFailure(failure: LlmFailure, options?: ErrorOptions): GenericLlmError {
    return new GenericLlmError(failure, options);
  }
}

export interface TextBlock {
  type: "text";
  text: string;
}

export interface ReasoningBlock {
  type: "reasoning";
  text: string;
}

export interface ToolCallBlock {
  type: "tool-call";
  id: string;
  name: string;
  arguments: string;
}

export interface ImageAttachmentRef {
  readonly attachmentId?: string;
  readonly mediaType?: string;
  readonly mimeType?: string;
  readonly bytes?: number;
  readonly width?: number;
  readonly height?: number;
  readonly name?: string;
  readonly path?: string;
}

export interface StoredImageAttachment {
  readonly ref: ImageAttachmentRef & { readonly mediaType: string };
  readonly data: Uint8Array;
}

export type ImageReader = (
  ref: ImageAttachmentRef,
  signal?: AbortSignal,
) => Promise<StoredImageAttachment>;

export interface DshAttachmentService {
  readImage(ref: ImageAttachmentRef, signal?: AbortSignal): Promise<StoredImageAttachment>;
  imageHostPath?(ref: ImageAttachmentRef): string | undefined;
}

export type AcpPromptBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export type McpToolContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface ImageBlock {
  type: "image";
  attachment?: ImageAttachmentRef;
  offloaded?: true;
}

export interface FileBlock {
  type: "file";
  attachment?: { path?: string; name?: string; size?: number };
}

export type ContentBlock =
  | TextBlock
  | ReasoningBlock
  | ToolCallBlock
  | ImageBlock
  | FileBlock
  | { type: string; [key: string]: unknown };

export interface RequestMessage {
  readonly role: "system" | "developer" | "user" | "assistant" | "tool";
  readonly id?: string;
  readonly content: string | readonly ContentBlock[];
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly isError?: boolean;
  readonly source?: { readonly kind?: string; readonly provider?: string; [key: string]: unknown };
}

export interface ToolSchema {
  deferLoading?: true;
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

export type FinishReason =
  | { kind: "stop" }
  | { kind: "tool-calls" }
  | { kind: "max-tokens"; maxTokens?: number }
  | { kind: "aborted"; failure: LlmFailure }
  | { kind: "error"; failure: LlmFailure };

export type StreamChunk =
  | { type: "block-start"; index: number; blockType: "text" | "reasoning" | "tool-call" }
  | { type: "text-delta"; index: number; text: string }
  | { type: "reasoning-delta"; index: number; text: string }
  | { type: "tool-call-delta"; index: number; id: string; name?: string; argumentsDelta: string }
  | { type: "block-end"; index: number; block: ContentBlock }
  | { type: "usage"; usage: TokenUsage }
  | { type: "finish"; reason: FinishReason; requestId?: string; traceId?: string };

export interface LlmProviderInfo {
  id: string;
  name: string;
}

export interface LlmReasoningEffortInfo {
  id: string;
  name: string;
  description?: string;
}

export interface LlmModelReasoningInfo {
  efforts: readonly LlmReasoningEffortInfo[];
  defaultEffort?: string;
}

export interface LlmModelContext {
  contextWindow: number;
}

export interface LlmModelInfo {
  provider: string;
  id: string;
  name: string;
  inputModalities?: readonly ("text" | "image")[];
  badge?: { text: string | Record<string, string>; tone?: "neutral" | "info" | "success" | "warning" };
}

export interface LlmResolvedModelInfo extends LlmModelInfo {
  context?: LlmModelContext;
  defaultMaxTokens?: number;
  reasoning?: LlmModelReasoningInfo;
}

export interface GenerateOptions {
  provider: string;
  model: string;
  reasoningEffort?: string;
  messages: readonly RequestMessage[];
  system?: string;
  tools?: readonly ToolSchema[];
  temperature?: number;
  maxTokens?: number;
  stop?: string[];
  signal?: AbortSignal;
  sessionId?: string;
  purpose?: string;
}

export interface PreparedAdapterCall {
  readonly model: LlmResolvedModelInfo;
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
}

export interface DshLlmAdapter {
  providerInfo(provider: string): LlmProviderInfo;
  listModels(provider: string): Promise<readonly LlmModelInfo[]>;
  resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo>;
  prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall>;
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
}

export interface AdapterRegistrationHandle {
  (): void;
  replace(providers: string[]): void;
}

export interface DshLlmService {
  registerAdapter(providers: string[], adapter: unknown): AdapterRegistrationHandle;
}

export interface SubagentCapabilities {
  readonly agentOptions: boolean;
  readonly agentPreset: boolean;
  readonly depthLimit: boolean;
}

export interface ResolvedSubagentStartRequest {
  readonly cwd: string;
  readonly label?: string;
  readonly prompt: readonly ContentBlock[];
  readonly signal: AbortSignal;
}

export type SubagentStopReason = "completed" | "aborted" | "error" | "max-tokens" | "refusal";

export interface SubagentResult {
  readonly output: readonly ContentBlock[];
  readonly diagnostic?: string;
  readonly stopReason: SubagentStopReason;
}

export interface SubagentRun {
  readonly id: string;
  readonly result: Promise<SubagentResult>;
  dispose(): Promise<void>;
}

export interface SubagentProvider {
  readonly name: string;
  readonly capabilities: SubagentCapabilities;
  readonly inheritsParentContext: boolean;
  start(request: ResolvedSubagentStartRequest): Promise<SubagentRun>;
}

export interface DshSubagentService {
  registerProvider(provider: SubagentProvider): () => void;
}

export interface DshLogger {
  info?(message: string, ...args: unknown[]): void;
  warn?(message: string, ...args: unknown[]): void;
  error?(message: string, ...args: unknown[]): void;
  debug?(message: string, ...args: unknown[]): void;
}

export interface DshContext {
  llm?: DshLlmService;
  subagents?: DshSubagentService;
  logger?: DshLogger;
  emit?(event: string, ...args: unknown[]): void;
  on?(event: string, listener: (...args: unknown[]) => unknown): () => void;
  effect?(cb: () => void | (() => void | Promise<void>)): () => void;
  inject?(deps: string[], cb: (ctx: DshContext) => void): unknown;
  get?<T = unknown>(name: string): T | undefined;
}
