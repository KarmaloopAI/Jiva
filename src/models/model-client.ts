/**
 * OpenAI-Compatible Model Client
 *
 * Generic client for any OpenAI-compatible chat completion API.
 * Supports: Krutrim, Groq, Sarvam, OpenAI, Vertex AI MaaS, and any other
 * provider that exposes a /v1/chat/completions endpoint.
 *
 * Provider-specific behaviour is controlled entirely through config flags:
 *   - useHarmonyFormat    → Krutrim gpt-oss-120b (Harmony tool format)
 *   - reasoningEffortStrategy → how reasoning effort is communicated
 *   - defaultMaxTokens   → required for reasoning models (e.g. Sarvam-105B)
 *   - useGoogleADC       → Vertex AI MaaS: fetch short-lived GCP OAuth2 tokens
 *                          instead of using a static apiKey
 */

import { IModel, ChatCompletionOptions, ModelResponse, Message } from './base.js';
import {
  formatMessagesForHarmony,
  parseHarmonyResponse,
  extractAssistantMessage,
  HarmonyToolDefinition,
  HarmonyMessage
} from './harmony.js';
import { ModelError } from '../utils/errors.js';
import { AbortedError, currentAbortSignal, linkedController, sleep, throwIfAborted } from '../core/abort.js';
import { logger } from '../utils/logger.js';
import { getGoogleADCToken } from './google-adc.js';
import { resolveModelPrice, computeCost, type ModelPricing, type ResolvedPrice } from './pricing.js';
import { applySarvamDefaults, isSarvamEndpoint, sarvamModel } from './sarvam.js';
import {
  applyOpenCodeGoDefaults,
  fetchOpenCodeGoModels,
  isOpenCodeGoEndpoint,
  openCodeGoLimit,
  openCodeGoModel,
  openCodeSessionId,
} from './opencode.js';
import { JIVA_VERSION } from '../utils/version.js';
import { maxTokensThatFits, nearestEffort, parseAllowedEfforts } from './request-limits.js';
import {
  OpenRouterConfig,
  isOpenRouterModel,
  buildOpenRouterRouting,
  buildOpenRouterHeaders,
  extractRoutingInfo,
  parseOpenRouterErrorBody,
  describeOpenRouterHttpError,
} from './openrouter.js';

export interface ModelClientConfig {
  endpoint: string;
  /** Static API key. Not required when useGoogleADC is true. */
  apiKey: string;
  model: string;
  defaultModel?: string; // Alias used in config store; model takes precedence
  type: 'reasoning' | 'multimodal' | 'tool-calling';

  /**
   * Use Google Application Default Credentials (ADC) for authentication.
   *
   * When true, a short-lived GCP OAuth2 bearer token is fetched automatically
   * before each request (cached and refreshed every ~55 minutes). Use this for
   * Vertex AI MaaS endpoints (aiplatform.googleapis.com) where no static API
   * key exists — auth is handled by the Cloud Run service account.
   *
   * Token source: GCP metadata server IP 169.254.169.254 (Cloud Run/GCE),
   * with fallback to google-auth-library for local development.
   *
   * Default: false
   */
  useGoogleADC?: boolean;

  /**
   * Use Harmony format for tool calling.
   * Only needed for Krutrim's gpt-oss-120b model.
   * Default: false (standard OpenAI format)
   */
  useHarmonyFormat?: boolean;

  /**
   * Default reasoning effort for all calls made through this model instance.
   * Can be overridden per-call via ChatCompletionOptions.reasoningEffort.
   * Sensible defaults: 'high' for reasoning models, 'medium' for tool-calling models.
   */
  defaultReasoningEffort?: 'low' | 'medium' | 'high';

  /**
   * How to communicate reasoning effort to the model.
   *
   * 'api_param'     — send only as the `reasoning_effort` request body field.
   *                   Works natively on Groq and Sarvam.
   * 'system_prompt' — inject only as a leading system message: "Reasoning: <level>".
   *                   Required for gpt-oss-120b on Krutrim (strips unknown params).
   * 'both'          — do both (safe default for unknown providers).
   *
   * Provider recommendations:
   *   Krutrim  → 'system_prompt'
   *   Groq     → 'api_param'
   *   Sarvam   → 'api_param'
   *   Other    → 'both'
   *
   * Default: 'both'
   */
  reasoningEffortStrategy?: 'api_param' | 'system_prompt' | 'both';

  /**
   * Request reasoning tokens in the response body (Groq-specific: `include_reasoning`).
   * When true, the model's thinking tokens are logged at debug level.
   * Has no effect on providers that do not support the field.
   * Note: Sarvam always returns reasoning_content regardless of this flag.
   * Default: false
   */
  includeReasoning?: boolean;

  /**
   * Default max tokens for completion.
   *
   * REQUIRED for reasoning models like Sarvam-105B that spend completion tokens
   * on their thinking chain before producing output. Without a sufficient budget
   * the model exhausts the default limit (~2048) reasoning and returns empty content.
   *
   * Sarvam models get a per-model default when this is unset (see sarvam.ts).
   * Leave unset for Groq/Krutrim.
   */
  defaultMaxTokens?: number;

  /**
   * Client-side proactive rate limit — max requests this model instance will
   * send in any trailing 60s window. When set, `chat()` waits BEFORE sending
   * a request that would exceed the limit, rather than only reacting to 429s
   * after the fact. Model-agnostic: set this for any provider with a known
   * hard rate ceiling. Sarvam models get theirs by default (see sarvam.ts).
   * Default: unset (no proactive throttling, only reactive 429 retry).
   */
  maxRequestsPerMinute?: number;

  /**
   * True when this model instance itself has native vision/multimodal
   * capability, regardless of `type`. Lets a `reasoning`- (or `tool-calling`-)
   * typed model accept image content directly (see `supportsVision()`),
   * without needing a separate dedicated `multimodal` model configured.
   * Default: false
   */
  hasVision?: boolean;

  /**
   * Request every completion as a server-sent-events stream, even without the
   * tools that need it. Set this for providers that send no HTTP response
   * headers until the whole completion has been generated: a non-streaming
   * call to those looks dead for as long as the model takes, and Node's
   * `fetch` gives up after 5 minutes without headers ("fetch failed"), so a
   * long generation fails however healthy the provider is. A stream starts
   * sending immediately and stays alive chunk by chunk. The response is
   * reassembled into the same shape either way.
   * Default: unset (non-streaming; flipped on automatically if the provider
   * answers "streaming_required").
   */
  stream?: boolean;

  /** Extra HTTP headers for every request (never overrides Authorization/Content-Type). */
  headers?: Record<string, string>;

  /**
   * OpenRouter routing policy (ranked providers, fallbacks, privacy/price
   * constraints). Applied only when the endpoint is OpenRouter — see
   * src/models/openrouter.ts.
   */
  openrouter?: OpenRouterConfig;

  /**
   * Price for this model, used only when the provider does not report the
   * cost of a call itself (and its /models price list has no entry).
   * Per million tokens, in USD unless `currency` says otherwise.
   * See src/models/pricing.ts.
   */
  pricing?: ModelPricing;
}

/**
 * Result of building a chat-completions request: the JSON body plus the flags
 * the caller needs to parse the response.
 */
export interface BuiltChatRequest {
  requestBody: any;
  useHarmony: boolean;
  useStream: boolean;
}

/** Map an OpenAI-style `usage` object (plus OpenRouter extras) to ModelResponse.usage. */
export function parseUsage(usage: any): ModelResponse['usage'] {
  if (!usage) return undefined;
  const cost = typeof usage.cost === 'number' ? usage.cost : undefined;
  const cached = usage.prompt_tokens_details?.cached_tokens;
  const reasoning = usage.completion_tokens_details?.reasoning_tokens;
  return {
    promptTokens: usage.prompt_tokens || 0,
    completionTokens: usage.completion_tokens || 0,
    totalTokens: usage.total_tokens || 0,
    ...(cost !== undefined ? { cost } : {}),
    ...(typeof cached === 'number' ? { cachedTokens: cached } : {}),
    ...(typeof reasoning === 'number' ? { reasoningTokens: reasoning } : {}),
  };
}

/**
 * Connection failures that are usually gone a moment later. Not a refused connection, an unknown
 * host or a bad certificate (those are setup mistakes), nor the 5-minute headers timeout.
 */
const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT',
]);
const NETWORK_RETRIES = 2;

/** A Retry-After longer than this is a used-up quota, not a burst limit: report it instead of waiting. */
const MAX_RATE_LIMIT_WAIT_MS = 5 * 60_000;

/** `fetch` says only "fetch failed"; why (refused, unknown host, bad certificate) is in `cause`. */
function describeFailure(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  // With several addresses to try (localhost), the cause has a code and no message
  const cause = error.cause as { message?: string; code?: string } | undefined;
  const reason = cause?.message || cause?.code;
  return reason ? `${error.message}: ${reason}` : error.message;
}

export class ModelClient implements IModel {
  private config: ModelClientConfig;
  /** Timestamps (ms) of requests sent in the trailing rate-limit window. */
  private requestTimestamps: number[] = [];
  /**
   * Set true once this model instance returns a 400 "streaming_required" error
   * (e.g. Qwen/Qwen3.7-Plus on Together AI, which only supports streaming).
   * Once set, every subsequent call sends `stream: true` and parses the SSE
   * response, so the provider accepts it. Auto-detected on first failure — no
   * configuration required. Also honoured when a caller passes `stream: true`
   * per-call via ChatCompletionOptions.
   */
  private _streamingRequired = false;

  /** Set once the provider has said which `reasoning_effort` values it accepts. */
  private _allowedEfforts?: string[];

  constructor(config: ModelClientConfig) {
    // Moves Sarvam configs to v2 and fills in what is known about the model
    this.config = applyOpenCodeGoDefaults(applySarvamDefaults(config));
  }

  /** Sent to providers that want to know which requests belong together (OpenCode Go). */
  private sessionId = openCodeSessionId();

  /** A new conversation, or a stored one being resumed. */
  startConversation(conversationId?: string): void {
    this.sessionId = openCodeSessionId(conversationId);
  }

  /** Price resolution, started lazily the first time a response arrives without a cost. */
  private pricePromise?: Promise<ResolvedPrice | undefined>;

  /**
   * Make the response's cost truthful:
   *   - provider reported a cost → keep it, mark source 'provider';
   *   - otherwise price it from the provider's price list or the user's
   *     configured price (source 'catalog' / 'config');
   *   - otherwise mark the cost 'unknown' (never $0).
   */
  private async applyPricing(response: ModelResponse, model: string): Promise<ModelResponse> {
    const usage = response.usage;
    if (!usage) return response;
    usage.estimated = false; // came from the provider's usage block
    if (typeof usage.cost === 'number') {
      usage.costSource = usage.costSource ?? 'provider';
      return response;
    }
    if (!this.pricePromise) {
      this.pricePromise = resolveModelPrice(
        this.config.endpoint,
        model,
        this.config.useGoogleADC ? undefined : this.config.apiKey,
        this.config.pricing,
      ).catch(() => undefined);
    }
    // Never hold a turn up for long on a price lookup.
    const price = await Promise.race([
      this.pricePromise,
      new Promise<undefined>((r) => setTimeout(() => r(undefined), 2000).unref?.()),
    ]);
    if (price) {
      usage.cost = computeCost(usage, price);
      usage.costSource = price.source;
      if (price.currency && price.currency !== 'USD') usage.costCurrency = price.currency;
    } else {
      usage.costSource = 'unknown';
    }
    return response;
  }

  /** True when this model is served through OpenRouter (routing block or openrouter.ai endpoint). */
  isOpenRouter(): boolean {
    return isOpenRouterModel(this.config);
  }

  supportsVision(): boolean {
    return this.config.type === 'multimodal' || !!this.config.hasVision;
  }

  supportsToolCalling(): boolean {
    // Both the reasoning model and dedicated tool-calling model support tool calling
    return this.config.type === 'reasoning' || this.config.type === 'tool-calling';
  }

  /** The model's context window in tokens, when known (Sarvam and OpenCode Go models). */
  getContextWindow(): number | undefined {
    if (isOpenCodeGoEndpoint(this.config.endpoint)) return openCodeGoModel(this.config.model)?.contextWindow;
    return isSarvamEndpoint(this.config.endpoint) ? sarvamModel(this.config.model)?.contextWindow : undefined;
  }

  /** The configured max output tokens for this model instance, if any. */
  getDefaultMaxTokens(): number | undefined {
    return this.config.defaultMaxTokens;
  }

  /**
   * Proactively wait if sending a request right now would exceed
   * `maxRequestsPerMinute`. No-op when the config doesn't set a limit.
   * Called before every attempt (including retries) so a burst of calls in
   * quick succession — tool-result turns, title generation, compaction
   * summaries — can never collectively exceed the ceiling.
   */
  private async throttleIfNeeded(signal?: AbortSignal): Promise<void> {
    const limit = this.config.maxRequestsPerMinute;
    if (!limit || limit <= 0) return;

    const windowMs = 60_000;
    const now = Date.now();
    this.requestTimestamps = this.requestTimestamps.filter(t => now - t < windowMs);

    if (this.requestTimestamps.length >= limit) {
      const oldest = this.requestTimestamps[0];
      const waitMs = windowMs - (now - oldest) + 100; // small buffer past the window edge
      logger.warn(
        `[RateLimiter] ${this.config.model}: at the ${limit} req/min limit, waiting ${(waitMs / 1000).toFixed(1)}s`,
      );
      await sleep(waitMs, signal);
      const afterWait = Date.now();
      this.requestTimestamps = this.requestTimestamps.filter(t => afterWait - t < windowMs);
    }

    this.requestTimestamps.push(Date.now());
  }

  async chat(options: ChatCompletionOptions): Promise<ModelResponse> {
    // 'tool-calling' models are treated as reasoning models for tool-call formatting purposes
    const isReasoningModel = this.config.type === 'reasoning' || this.config.type === 'tool-calling';

    // Retry logic for transient errors (WAF/rate limiting/server errors)
    // OpenRouter already fails over between upstream providers server-side
    // (before any tokens are sent), so fewer client-side retries are needed.
    const maxRetries = this.isOpenRouter() ? 2 : 4;
    let lastError: Error | null = null;
    // Stop cancels the request itself and every wait around it (core/abort.ts).
    const signal = options.signal ?? currentAbortSignal();
    throwIfAborted(signal);
    const isOpenCodeGo = isOpenCodeGoEndpoint(this.config.endpoint);
    // For the context window; not waited for
    if (isOpenCodeGo) void fetchOpenCodeGoModels();

    // What is actually sent: the options, with a smaller output budget if the first try did not fit
    let request = options;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt > 0) {
        await sleep(this._lastRetryWait ?? 2000, signal);
      }

      try {
        await this.throttleIfNeeded(signal);
        return await this.applyPricing(await this.attemptChat(request, isReasoningModel, signal), options.model || this.config.model);
      } catch (error) {
        if (signal?.aborted) throw new AbortedError();
        lastError = error as Error;

        // Some providers reject non-streaming requests with a 400
        // "streaming_required" error (e.g. Qwen/Qwen3.7-Plus on Together AI:
        // "This model only supports streaming. Set \"stream\": true."). This is
        // not transient — retrying identically would fail forever — so flip the
        // model instance into streaming mode and retry immediately (no backoff).
        // Once set, every subsequent call through this instance streams.
        if (
          error instanceof ModelError &&
          !this._streamingRequired &&
          error.message.includes('(400)') &&
          (error.message.includes('streaming_required') ||
            error.message.includes('only supports streaming'))
        ) {
          logger.warn(
            `[ModelClient] ${this.config.model}: provider requires streaming — ` +
            `switching to stream:true for this and future calls.`,
          );
          this._streamingRequired = true;
          continue; // retry immediately, this time with stream:true
        }

        // Two rejections that say what would be accepted: correct the request and send it again
        if (error instanceof ModelError && error.message.includes('(400)')) {
          // e.g. GLM on Sarvam takes low, high and max, but not medium
          const allowed = this._allowedEfforts ? undefined : parseAllowedEfforts(error.message);
          if (allowed) {
            logger.warn(`[ModelClient] ${this.config.model}: reasoning effort must be one of ${allowed.join(', ')}; using the nearest.`);
            this._allowedEfforts = allowed;
            this._lastRetryWait = 0;
            continue;
          }
          // A long history left less room than the configured output budget
          const fits = maxTokensThatFits(error.message);
          if (fits !== undefined && request.maxTokens !== fits) {
            logger.warn(`[ModelClient] ${this.config.model}: asking for ${fits} output tokens so the request fits the context window.`);
            request = { ...request, maxTokens: fits };
            this._lastRetryWait = 0;
            continue;
          }
        }

        // Retry on transient errors: 403 (WAF), 429 (rate limit), 500/502/503/504 (server errors)
        const code = error instanceof ModelError ? error.networkCode : undefined;
        if (code && TRANSIENT_NETWORK_CODES.has(code) && attempt < NETWORK_RETRIES) {
          this._lastRetryWait = 1000 * 2 ** attempt;
          logger.warn(`Connection to the model failed (${code}), will retry in ${this._lastRetryWait / 1000}s (attempt ${attempt + 2}/${NETWORK_RETRIES + 1})...`);
          continue;
        }

        if (error instanceof ModelError) {
          const is429 = error.message.includes('(429)');
          if (is429 && isOpenCodeGo) {
            const limit = await openCodeGoLimit(this.config.apiKey);
            if (limit) throw new ModelError(`API error (429): ${limit}`, this.config.model);
          }
          if (is429 && (error.retryAfterMs ?? 0) > MAX_RATE_LIMIT_WAIT_MS) throw error;
          const shouldRetry =
            // WAF blocking. Not on OpenRouter (403 = moderation/budget), nor a rejected key (Sarvam answers 403)
            // OpenCode Go answers 403 for a missing subscription or a region, which waiting does not change
            (!this.isOpenRouter() && !isOpenCodeGo && error.message.includes('(403)') && !error.message.includes('invalid_api_key')) ||
            error.message.includes('(408)') ||  // Request timeout (OpenRouter)
            is429 ||                            // Rate limiting
            error.message.includes('(500)') ||  // Internal server error
            error.message.includes('(502)') ||  // Bad gateway
            error.message.includes('(503)') ||  // Service unavailable
            error.message.includes('(504)');    // Gateway timeout

          if (!shouldRetry || attempt === maxRetries) {
            throw error;
          }

          // Log the error type for debugging
          let errorType = 'Unknown error';
          if (error.message.includes('(403)')) errorType = '403 Access Denied (WAF)';
          else if (error.message.includes('(408)')) errorType = '408 Request Timeout';
          else if (is429) errorType = '429 Rate Limited';
          else if (error.message.includes('(500)')) errorType = '500 Internal Server Error';
          else if (error.message.includes('(502)')) errorType = '502 Bad Gateway';
          else if (error.message.includes('(503)')) errorType = '503 Service Unavailable';
          else if (error.message.includes('(504)')) errorType = '504 Gateway Timeout';

          // For 429s, prefer the standard Retry-After header (captured on the
          // error as retryAfterMs — provider-agnostic, RFC 6585) over parsing
          // provider-specific wording out of the message body. Groq returns
          // "Please try again in 8.53s." in the body; other providers (e.g.
          // Sarvam) may only set the header with no matching text, so the
          // header must be checked first rather than only as a fallback.
          if (is429) {
            const textMatch = error.message.match(/try again in (\d+(?:\.\d+)?)\s*s/i);
            const textParsedMs = textMatch ? Math.ceil(parseFloat(textMatch[1]) * 1000) + 500 : null;
            const retryAfterMs = error.retryAfterMs ?? textParsedMs;
            // Use parsed time, falling back to capped exponential backoff
            const exponential = Math.min(Math.pow(2, attempt) * 1000, 30_000);
            this._lastRetryWait = retryAfterMs ?? exponential;
            logger.warn(`Got ${errorType}, will retry in ${(this._lastRetryWait / 1000).toFixed(1)}s (attempt ${attempt + 1}/${maxRetries + 1})...`);
          } else {
            const waitTime = error.retryAfterMs ?? Math.min(Math.pow(2, attempt) * 1000, 30_000);
            this._lastRetryWait = waitTime;
            logger.warn(`Got ${errorType}, will retry in ${waitTime / 1000}s (attempt ${attempt + 1}/${maxRetries + 1})...`);
          }
        } else {
          throw error;
        }
      }
    }

    throw lastError!;
  }

  /** Retry wait time in ms, set dynamically based on API hint or exponential backoff. */
  private _lastRetryWait?: number;

  /**
   * Consume a streaming (SSE) chat-completion response and reassemble it into
   * the same shape as a non-streaming response, so the rest of `attemptChat`
   * can parse it identically regardless of whether `stream` was set.
   *
   * OpenAI-compatible streaming sends a sequence of `data: {json}\n\n` chunks
   * terminated by `data: [DONE]`. Each chunk's `choices[0].delta` carries
   * incremental content/tool-call fragments; the final chunk (when
   * `stream_options.include_usage` is set) carries the aggregate `usage`.
   *
   * We accumulate:
   *   - content: concatenation of every delta.content
   *   - tool_calls: deltas merge by index — id/function.name come from the
   *     first chunk that sets them, function.arguments is concatenated across
   *     all chunks for that index (providers stream JSON args piece by piece)
   *   - reasoning: concatenation of delta.reasoning_content / delta.reasoning
   *   - finish_reason: the last non-null value seen
   *   - usage: the final chunk's usage object (if the provider sent one)
   *
   * Returns a minimal `{ choices, usage }` object shaped like a non-streaming
   * response body, with `choices[0].message` (not `delta`) populated.
   */
  private async parseSSEStream(response: Response): Promise<any> {
    if (!response.body) {
      throw new ModelError('Streaming response had no body', this.config.model);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    let content = '';
    let reasoning = '';
    let finishReason: string | null = null;
    let usage: any = undefined;
    // OpenRouter extras captured from the stream
    let servedModel: string | undefined;
    let servedProvider: string | undefined;
    const reasoningDetails: unknown[] = [];
    // tool_calls indexed by their delta index, accumulated across chunks
    const toolCallsByIndex = new Map<number, { id: string; type: 'function'; function: { name: string; arguments: string } }>();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        // SSE events are separated by a blank line; process every complete one.
        let newlineIdx: number;
        while ((newlineIdx = buffer.indexOf('\n\n')) !== -1) {
          const rawEvent = buffer.slice(0, newlineIdx);
          buffer = buffer.slice(newlineIdx + 2);

          for (const line of rawEvent.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            const payload = trimmed.slice(5).trim();
            if (payload === '[DONE]') continue;

            let chunk: any;
            try {
              chunk = JSON.parse(payload);
            } catch {
              // Skip malformed lines rather than aborting the whole stream.
              continue;
            }

            if (typeof chunk.model === 'string') servedModel = chunk.model;
            if (typeof chunk.provider === 'string') servedProvider = chunk.provider;

            // Mid-stream failure (OpenRouter): top-level `error` on a chunk, after
            // the HTTP 200 was already sent. Nothing more follows.
            if (chunk.error) {
              const orError = parseOpenRouterErrorBody(chunk);
              throw new ModelError(
                `API error (${orError?.code ?? 502}): ${orError?.message ?? JSON.stringify(chunk.error)}` +
                  (orError?.providerName ? ` [provider: ${orError.providerName}]` : '') +
                  ' (mid-stream)',
                this.config.model,
              );
            }

            if (chunk.usage) usage = chunk.usage;

            const choice = chunk.choices?.[0];
            if (!choice) continue;
            const delta = choice.delta;
            if (delta) {
              if (typeof delta.content === 'string') content += delta.content;
              // Reasoning/thinking tokens (Groq: reasoning, Sarvam/others: reasoning_content)
              const r = delta.reasoning_content ?? delta.reasoning;
              if (typeof r === 'string') reasoning += r;
              if (Array.isArray(delta.reasoning_details)) reasoningDetails.push(...delta.reasoning_details);
              if (Array.isArray(delta.tool_calls)) {
                for (const tc of delta.tool_calls) {
                  const idx = tc.index ?? 0;
                  let acc = toolCallsByIndex.get(idx);
                  if (!acc) {
                    acc = { id: tc.id ?? '', type: 'function', function: { name: '', arguments: '' } };
                    toolCallsByIndex.set(idx, acc);
                  }
                  if (tc.id) acc.id = tc.id;
                  if (tc.type) acc.type = tc.type;
                  if (tc.function?.name) acc.function.name += tc.function.name;
                  if (typeof tc.function?.arguments === 'string') acc.function.arguments += tc.function.arguments;
                }
              }
            }
            if (choice.finish_reason) finishReason = choice.finish_reason;
          }
        }
      }
    } finally {
      reader.releaseLock();
    }

    const toolCalls = Array.from(toolCallsByIndex.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => v);

    return {
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: content || null,
            ...(reasoning ? { reasoning_content: reasoning } : {}),
            ...(reasoningDetails.length > 0 ? { reasoning_details: reasoningDetails } : {}),
            ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          },
          finish_reason: finishReason ?? 'stop',
        },
      ],
      ...(servedModel ? { model: servedModel } : {}),
      ...(servedProvider ? { provider: servedProvider } : {}),
      ...(usage ? { usage } : {}),
    };
  }

  /**
   * Build the chat-completions request body for `options`. Pure with respect to
   * I/O (no network), so request shaping — including OpenRouter routing — can
   * be unit-tested directly.
   */
  buildRequestBody(options: ChatCompletionOptions, isReasoningModel: boolean): BuiltChatRequest {
    let messages: any[];
    let tools: HarmonyToolDefinition[] | undefined;
    const useHarmony = this.config.useHarmonyFormat ?? false;

    if (isReasoningModel && options.tools && options.tools.length > 0) {
      if (useHarmony) {
        // Harmony format (Krutrim gpt-oss-120b only)
        // Tools are embedded in the developer message as XML/TypeScript signatures
        tools = options.tools.map(t => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        }));

        messages = formatMessagesForHarmony(
          options.messages as HarmonyMessage[],
          tools
        );
      } else {
        // Standard OpenAI format - tools sent as separate request field
        messages = options.messages;
      }
    } else {
      messages = options.messages;
    }

    // All OpenAI-compatible APIs support standard roles: system, user, assistant, tool
    // Convert 'developer' role to 'system' for API compatibility
    const isOpenRouter = this.isOpenRouter();
    const apiMessages: any[] = messages.map((msg: any) => {
      let out = msg;
      if (out.role === 'developer') {
        out = { ...out, role: 'system' };
      }
      // reasoning_details is an OpenRouter-only field; other providers may 400 on it.
      if (!isOpenRouter && out.reasoning_details !== undefined) {
        const { reasoning_details: _drop, ...rest } = out;
        out = rest;
      }
      return out;
    });

    // ── Reasoning effort ────────────────────────────────────────────────────
    // Per-call value takes precedence over model-level default.
    const wanted = options.reasoningEffort ?? this.config.defaultReasoningEffort;
    const effort = wanted && this._allowedEfforts ? nearestEffort(wanted, this._allowedEfforts) : wanted;
    // OpenRouter normalises reasoning control itself, so default to the API
    // param there rather than also injecting a "Reasoning: x" system message.
    const strategy = this.config.reasoningEffortStrategy ?? (isOpenRouter ? 'api_param' : 'both');

    // System-prompt injection: prepend "Reasoning: <level>" as the very first
    // system message. Required for gpt-oss-120b on Krutrim (it strips the API param).
    if (effort && isReasoningModel && (strategy === 'system_prompt' || strategy === 'both')) {
      apiMessages.unshift({ role: 'system', content: `Reasoning: ${effort}` });
    }

    const requestBody: any = {
      model: options.model || this.config.model,
      messages: apiMessages,
      temperature: options.temperature ?? 0.2, // Lower default to reduce hallucination
    };

    // max_tokens: explicit call option > config default
    // Config default is important for reasoning models (Sarvam-105B) that need
    // a large token budget to finish their thinking chain before producing output.
    const maxTokens = options.maxTokens ?? this.config.defaultMaxTokens;
    if (maxTokens) {
      requestBody.max_tokens = maxTokens;
    }

    // API param: supported natively by Groq and Sarvam; silently ignored elsewhere.
    if (effort && isReasoningModel && (strategy === 'api_param' || strategy === 'both')) {
      if (isOpenRouter) {
        // OpenRouter's unified reasoning control.
        requestBody.reasoning = { effort };
      } else {
        requestBody.reasoning_effort = effort;
      }
    }

    // include_reasoning: request thinking tokens in the response (Groq-specific).
    // Sarvam always returns reasoning_content regardless of this flag.
    if (this.config.includeReasoning && isReasoningModel) {
      requestBody.include_reasoning = true;
    }

    // Disable the model's thinking chain. Send both toggle flags — `thinking:false`
    // (GLM) and `enable_thinking:false` (Qwen3) — since each family reads only its
    // own; other providers ignore chat_template_kwargs entirely.
    if (options.disableThinking) {
      requestBody.chat_template_kwargs = {
        thinking: false,
        enable_thinking: false,
      };
    }
    // ────────────────────────────────────────────────────────────────────────

    // Send tools in standard OpenAI format if not using Harmony
    if (!useHarmony && isReasoningModel && options.tools && options.tools.length > 0) {
      requestBody.tools = options.tools.map(t => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
      requestBody.tool_choice = 'auto';
    }

    // OpenRouter routing policy: ranked providers, fallbacks, privacy/price
    // constraints, model fallbacks. Never sent to other endpoints.
    if (isOpenRouter) {
      const hasTools = Array.isArray(requestBody.tools) && requestBody.tools.length > 0;
      const routing = buildOpenRouterRouting(this.config.openrouter, hasTools);
      if (routing.provider) requestBody.provider = routing.provider;
      if (routing.models) requestBody.models = routing.models;
    }

    // Streaming: some providers/models only accept streaming requests
    // (e.g. Qwen/Qwen3.7-Plus on Together AI returns 400 "streaming_required"
    // otherwise). `_streamingRequired` is auto-set the first time such an
    // error is seen (see chat()); a caller may also force it per-call via
    // `options.stream`. When streaming, the response is consumed as SSE and
    // reassembled below into the same shape as a non-streaming response.
    const useStream = this.config.stream === true || this._streamingRequired || options.stream === true;
    if (useStream) {
      requestBody.stream = true;
      // Together AI (and OpenAI) emit a final chunk carrying the total usage
      // only when `stream_options.include_usage` is set; without it the
      // reassembled response would have no usage and TokenTracker would fall
      // back to local estimation. Harmless on providers that ignore it.
      requestBody.stream_options = { include_usage: true };
    }

    return { requestBody, useHarmony, useStream };
  }

  private async attemptChat(
    options: ChatCompletionOptions,
    isReasoningModel: boolean,
    signal?: AbortSignal,
  ): Promise<ModelResponse> {
    // One controller per request: fetch keeps its abort listener until the
    // response is collected, and a long turn makes hundreds of requests.
    const request = linkedController(signal);
    try {
      const { requestBody, useHarmony, useStream } = this.buildRequestBody(options, isReasoningModel);

      // Log full request for debugging
      logger.debug('API Request:', JSON.stringify(requestBody, null, 2));
      logger.debug('Request size:', JSON.stringify(requestBody).length, 'bytes');
      logger.debug('Message count:', requestBody.messages.length);

      // Resolve auth token — static key or dynamic GCP OAuth2 token
      const authToken = this.config.useGoogleADC
        ? await getGoogleADCToken()
        : this.config.apiKey;

      const response = await fetch(this.config.endpoint, {
        method: 'POST',
        headers: {
          // Attribution + user headers first so they can never override the
          // protocol/auth headers below.
          'User-Agent': `jiva/${JIVA_VERSION}`,
          ...(this.isOpenRouter() ? buildOpenRouterHeaders(this.config.openrouter) : {}),
          ...(isOpenCodeGoEndpoint(this.config.endpoint) ? { 'x-opencode-session': this.sessionId } : {}),
          ...(this.config.headers ?? {}),
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${authToken}`,
          // text/event-stream so intermediaries don't buffer the SSE chunks;
          // providers that ignore Accept still work.
          'Accept': useStream ? 'text/event-stream' : 'application/json',
        },
        body: JSON.stringify(requestBody),
        signal: request.signal,
      });

      if (!response.ok) {
        const errorText = await response.text();
        // Debug only: the thrown error carries the body, and whoever handles it reports it.
        logger.debug(`API Error Response (${response.status}):`, errorText);
        logger.debug('Request that failed:', JSON.stringify(requestBody, null, 2));

        // Standard RFC 6585 header — either delay-seconds ("30") or an HTTP-date.
        // Captured here (not just parsed out of the message text later) so the
        // retry logic works uniformly across providers regardless of whether
        // they also include human-readable wording in the error body.
        let retryAfterMs: number | undefined;
        if (response.status === 429) {
          const retryAfterHeader = response.headers.get('retry-after');
          if (retryAfterHeader) {
            const asSeconds = Number(retryAfterHeader);
            if (!Number.isNaN(asSeconds)) {
              retryAfterMs = asSeconds * 1000;
            } else {
              const asDate = Date.parse(retryAfterHeader);
              if (!Number.isNaN(asDate)) {
                retryAfterMs = Math.max(0, asDate - Date.now());
              }
            }
          }
        }

        // 429 and 503 both carry Retry-After on OpenRouter (see its error docs).
        if (retryAfterMs === undefined && response.status === 503) {
          const h = Number(response.headers.get('retry-after'));
          if (Number.isFinite(h) && h > 0) retryAfterMs = h * 1000;
        }

        throw new ModelError(
          this.isOpenRouter()
            ? describeOpenRouterHttpError(response.status, errorText, this.config.openrouter)
            : `API error (${response.status}): ${errorText}`,
          this.config.model,
          retryAfterMs,
        );
      }

      const data: any = useStream
        ? await this.parseSSEStream(response)
        : await response.json();
      logger.debug('API Response:', JSON.stringify(data, null, 2));

      // OpenRouter reports generation-time failures as HTTP 200 with an `error`
      // object (and no `choices`). Surface it with the upstream status code in
      // "(NNN)" form so the retry logic treats it like a real HTTP error.
      if (this.isOpenRouter()) {
        const orError = parseOpenRouterErrorBody(data);
        if (orError) {
          throw new ModelError(
            `API error (${orError.code ?? 502}): ${orError.message}` +
              (orError.providerName ? ` [provider: ${orError.providerName}]` : ''),
            this.config.model,
          );
        }
      }

      if (!data.choices || data.choices.length === 0) {
        throw new ModelError('No choices in response', this.config.model);
      }

      const choice = data.choices[0];
      const messageContent = choice.message?.content || '';

      // Log reasoning tokens at debug level.
      // Groq exposes them as choice.message.reasoning
      // Sarvam exposes them as choice.message.reasoning_content
      const reasoningTokens: string | undefined =
        choice.message?.reasoning_content ?? choice.message?.reasoning;
      if (reasoningTokens) {
        logger.debug(`[Model reasoning] ${reasoningTokens.substring(0, 2000)}${reasoningTokens.length > 2000 ? '…' : ''}`);
      }

      // OpenRouter extras: which upstream served the call, and reasoning blocks
      // that must be echoed back on the assistant message for tool continuity.
      const routingInfo = extractRoutingInfo(data);
      const reasoningDetails: unknown[] | undefined =
        Array.isArray(choice.message?.reasoning_details) && choice.message.reasoning_details.length > 0
          ? choice.message.reasoning_details
          : undefined;
      const extras = {
        ...(routingInfo ? { routing: routingInfo } : {}),
        ...(reasoningDetails ? { reasoningDetails } : {}),
      };
      if (routingInfo) {
        const cost = data.usage?.cost;
        logger.debug(
          `[ModelClient] served by ${routingInfo.provider ?? 'unknown provider'} (${routingInfo.model ?? this.config.model})` +
            (typeof cost === 'number' ? `, cost $${cost}` : ''),
        );
      }

      // Parse response based on format used.
      // Always run Harmony parsing when the model is a Harmony-format model, even
      // when no tools were requested — the model may still emit tool-call tokens
      // (e.g. <|call|>…<|return|> or <tool_call>…</tool_call>) regardless.
      if (useHarmony && isReasoningModel) {
        // Parse Harmony format response (Krutrim gpt-oss-120b / Vertex AI MaaS)
        const parsed = parseHarmonyResponse(messageContent);

        // Determine the clean display content.
        // Prefer the model's explicit channel outputs (final > commentary > analysis), then
        // fall back to extractAssistantMessage() which strips all Harmony control tokens.
        // Always run extractAssistantMessage() to clean residual Harmony tokens from
        // channel content (e.g. <|message|> tokens that appear as channel body).
        // Never expose raw messageContent — it would leak Harmony tokens to the user.
        const channelContent = parsed.final || parsed.commentary || parsed.analysis || '';
        const cleanContent = extractAssistantMessage(channelContent || messageContent);

        return {
          // Cleaned display content (no Harmony tokens) — shown to the user
          content: cleanContent,
          // Raw Harmony response — must be stored in conversation history as the
          // assistant message content so the model can continue the tool-call
          // sequence on the next turn. Harmony providers (Vertex AI, Krutrim) need
          // to see their own token markers in history.
          rawHarmonyContent: messageContent,
          toolCalls: parsed.toolCalls.length > 0 ? parsed.toolCalls : undefined,
          usage: parseUsage(data.usage),
          ...extras,
          finishReason: choice.finish_reason,
          raw: {
            ...data,
            parsedHarmony: parsed,
          },
        };
      } else {
        // Standard OpenAI format response
        const nativeToolCalls = choice.message?.tool_calls;

        // Some models emit tool calls in message.content instead of (or in addition to)
        // the native tool_calls field. Two known content-embedded formats:
        //   1. XML: <tool_call>name<arg_key>k</arg_key><arg_value>v</arg_value></tool_call>
        //   2. Harmony tokens: <|call|>fn(args)<|return|>  or  <|channel|>commentary to=fn ...
        //      gpt-oss-120b-maas on Vertex AI leaks Harmony tokens even in standard mode.
        let contentText = messageContent;
        let embeddedToolCalls: any[] | undefined;

        const hasHarmonyTokens = messageContent && (
          messageContent.includes('<|call|>') ||
          messageContent.includes('<|channel|>') ||
          messageContent.includes('<tool_call>')
        );

        if (hasHarmonyTokens) {
          const parsed = parseHarmonyResponse(messageContent);
          if (parsed.toolCalls.length > 0) {
            embeddedToolCalls = parsed.toolCalls;
            // Clean Harmony/XML tokens from the visible content
            contentText = extractAssistantMessage(messageContent);
          } else {
            // Tokens present but no tool calls parsed — still clean them from content
            contentText = extractAssistantMessage(messageContent);
          }
        }

        // Prefer native tool_calls (standard format); fall back to content-embedded calls
        const allToolCalls = nativeToolCalls && nativeToolCalls.length > 0
          ? nativeToolCalls
          : (embeddedToolCalls ?? []);

        return {
          content: contentText,
          toolCalls: allToolCalls.length > 0 ? allToolCalls : undefined,
          usage: parseUsage(data.usage),
          ...extras,
          finishReason: choice.finish_reason,
          raw: data,
        };
      }
    } catch (error) {
      if (signal?.aborted) {
        throw new AbortedError();
      }
      if (error instanceof ModelError) {
        throw error;
      }

      throw new ModelError(
        `Failed to communicate with API: ${describeFailure(error)}`,
        this.config.model,
        undefined,
        (error as { cause?: { code?: string } } | undefined)?.cause?.code,
      );
    } finally {
      request.dispose();
    }
  }

  /**
   * Helper method for vision tasks using multimodal model
   */
  async describeImage(imageUrl: string, prompt?: string): Promise<string> {
    if (!this.supportsVision()) {
      throw new ModelError(
        'This model does not support vision tasks',
        this.config.model
      );
    }

    const response = await this.chat({
      model: this.config.model,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: prompt || 'Describe this image in detail.',
            },
            {
              type: 'image_url',
              image_url: {
                url: imageUrl,
              },
            },
          ],
        },
      ],
    });

    return response.content;
  }

  /**
   * Test connectivity to the API endpoint
   */
  async testConnectivity(): Promise<{ success: boolean; error?: string; latency?: number }> {
    const startTime = Date.now();

    try {
      logger.debug(`Testing connectivity to ${this.config.endpoint}...`);

      const testResponse = await this.chat({
        messages: [{ role: 'user', content: 'test' }],
        temperature: 0,
        maxTokens: 5,
      });

      const latency = Date.now() - startTime;
      logger.debug(`Connectivity test passed in ${latency}ms`);

      return { success: true, latency };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      // The caller reports it; logging it here as well showed the same error twice
      logger.debug(`Connectivity test failed: ${errorMessage}`);

      return {
        success: false,
        error: errorMessage,
      };
    }
  }
}

/**
 * Factory function to create a model client instance
 */
export function createModelClient(config: ModelClientConfig): ModelClient {
  return new ModelClient(config);
}
