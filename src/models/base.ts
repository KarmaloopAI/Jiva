/**
 * Base model interfaces and types
 */

export interface Message {
  role: 'system' | 'developer' | 'user' | 'assistant' | 'tool';
  /** Text content. May be null/empty when the message contains only tool_calls. */
  content: string | MessageContent[] | null;
  name?: string;
  tool_call_id?: string;
  /**
   * Standard OpenAI tool call array. Present on assistant messages in standard
   * (non-Harmony) tool-calling mode. Must be preserved in the message history so
   * subsequent role:'tool' results can be matched by tool_call_id.
   */
  tool_calls?: ToolCall[];
  /**
   * OpenRouter structured reasoning blocks. Must be sent back unmodified with
   * the assistant tool-call message for providers that require reasoning
   * continuity across tool calls (e.g. Claude via OpenRouter). Only forwarded
   * to OpenRouter endpoints; stripped for every other provider.
   */
  reasoning_details?: unknown[];
}

export interface MessageContent {
  type: 'text' | 'image_url';
  text?: string;
  image_url?: {
    url: string;
  };
}

export interface ModelResponse {
  content: string;
  /**
   * Raw Harmony-format response string (set only when useHarmonyFormat is true).
   * When present, this must be used as the assistant message content in conversation
   * history instead of the cleaned `content`, because Harmony providers (Vertex AI,
   * Krutrim) expect the raw Harmony tokens in history to continue tool-call sequences.
   * When rawHarmonyContent is present, do NOT add tool_calls to the history message.
   */
  rawHarmonyContent?: string;
  toolCalls?: ToolCall[];
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    /** Cost: reported by the provider, or computed from a known price (see costSource). */
    cost?: number;
    /** Currency of `cost`. Absent = USD. */
    costCurrency?: 'USD' | 'INR';
    /** Where `cost` came from: 'provider' (in the response), 'catalog' (provider price list), 'config' (user price). */
    costSource?: 'provider' | 'catalog' | 'config' | 'unknown';
    /** True when token counts are a local estimate rather than provider-reported. */
    estimated?: boolean;
    /** Prompt tokens served from cache, when reported. */
    cachedTokens?: number;
    /** Tokens spent on hidden reasoning, when reported. */
    reasoningTokens?: number;
  };
  /**
   * Which upstream provider/model actually served the call. Populated for
   * OpenRouter, where the served provider/model can differ from what was
   * requested (provider ranking, model fallbacks).
   */
  routing?: {
    model?: string;
    provider?: string;
  };
  /** OpenRouter reasoning blocks to echo back on the assistant message (see Message.reasoning_details). */
  reasoningDetails?: unknown[];
  /**
   * The API's own reason the completion stopped, e.g. 'stop' | 'length' | 'tool_calls'.
   * 'length' means the completion hit its max_tokens ceiling — if content and toolCalls
   * are both empty with finishReason 'length', the model ran out of budget while still
   * "thinking" and never got to emit anything, which looks identical to a genuine empty
   * response but needs a different fix (more budget / less context), not just a nudge.
   */
  finishReason?: string;
  raw?: any;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface Tool {
  name: string;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, any>;
    required?: string[];
  };
  /**
   * MCP tool annotations (hints only, never sent to the model). Used by the
   * tool scheduler: readOnlyHint ⇒ safe to run alongside other reads.
   */
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

export interface ChatCompletionOptions {
  model?: string; // Optional - uses configured model if not specified
  messages: Message[];
  tools?: Tool[];
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
  /**
   * Controls how much reasoning the model applies before responding.
   * Supported by gpt-oss-120b and other reasoning-class models.
   * "low"    — fast, minimal reasoning (good for connectivity tests / simple tasks)
   * "medium" — balanced (good for tool-execution workers)
   * "high"   — most thorough (best for planning, complex code changes, orchestration)
   */
  reasoningEffort?: 'low' | 'medium' | 'high';

  /**
   * Disable the model's thinking chain for this call. Sends `thinking:false` (GLM)
   * and `enable_thinking:false` (Qwen3) via chat_template_kwargs; other providers
   * ignore it. For models that can't disable thinking, pair with reasoningEffort:'low'.
   */
  disableThinking?: boolean;

  /**
   * 'auxiliary' for side calls (conversation titles, compaction summaries,
   * host-side planning calls): billed and counted, but they do not overwrite
   * the tracker's `lastPromptTokens`, which describes the agent's own context.
   * Default 'agent'.
   */
  purpose?: 'agent' | 'auxiliary';

  /**
   * Cancels the call: the request, the response stream, and any retry or
   * rate-limit wait. Defaults to the signal of the agent turn making the call
   * (see core/abort.ts), so agents do not need to set it.
   */
  signal?: AbortSignal;
}

export interface IModel {
  chat(options: ChatCompletionOptions): Promise<ModelResponse>;
  supportsVision(): boolean;
  supportsToolCalling(): boolean;
}
