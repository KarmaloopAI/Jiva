/**
 * Multi-Model Orchestrator
 *
 * Coordinates between reasoning, multimodal, and tool-calling model instances.
 * Provider-agnostic: works with any ModelClient (Krutrim, Groq, Sarvam, OpenAI-compatible).
 */

import { ModelClient } from './model-client.js';
import { Message, MessageContent, ChatCompletionOptions, ModelResponse, Tool } from './base.js';
import { logger } from '../utils/logger.js';
import { ModelError } from '../utils/errors.js';
import { TokenTracker, TokenUsageSnapshot, type TurnUsage } from './token-tracker.js';

export interface OrchestratorConfig {
  reasoningModel: ModelClient;
  multimodalModel?: ModelClient;
  /**
   * Optional dedicated tool-calling LLM.
   * When configured this model is used as the *primary* model for all tool
   * calls (it reliably serialises tool arguments as standard OpenAI JSON).
   * The reasoning model then serves as the secondary fallback.
   * If not configured the reasoning model is the only model used for tool calls.
   */
  toolCallingModel?: ModelClient;
}

export class ModelOrchestrator {
  private reasoningModel: ModelClient;
  private multimodalModel?: ModelClient;
  private toolCallingModel?: ModelClient;
  private tokenTracker: TokenTracker = new TokenTracker();

  constructor(config: OrchestratorConfig) {
    this.reasoningModel = config.reasoningModel;
    this.multimodalModel = config.multimodalModel;
    this.toolCallingModel = config.toolCallingModel;
  }

  /** Tell the models that a new conversation starts, or that a stored one is resumed. */
  startConversation(conversationId?: string): void {
    for (const model of [this.reasoningModel, this.multimodalModel, this.toolCallingModel]) {
      model?.startConversation?.(conversationId);
    }
  }

  /**
   * Process a chat completion with automatic model selection
   */
  async chat(options: ChatCompletionOptions): Promise<ModelResponse> {
    return this.chatWithFallback(options, false);
  }

  /**
   * Process a chat completion, selecting the model based on `useFallback`.
   *   useFallback=true  → use tool-calling model (primary when configured)
   *   useFallback=false → use reasoning model (primary when no tool-calling model configured)
   *
   * Image routing priority when the request contains images:
   *   1. A dedicated `multimodalModel` is configured → caption images via it,
   *      then forward text-only to the primary/fallback model (unchanged
   *      legacy behaviour).
   *   2. No dedicated multimodal model, but the model that would otherwise
   *      handle this call has native vision (`hasVision` config flag) →
   *      pass the images straight through to it, no captioning needed.
   *   3. Neither is available → images are forwarded as-is to a text-only
   *      model (unchanged legacy behaviour — the model will likely ignore
   *      or choke on them, same as before this feature existed).
   */
  async chatWithFallback(options: ChatCompletionOptions, useFallback: boolean): Promise<ModelResponse> {
    // Check if request contains images
    const hasImages = this.hasImageContent(options.messages);

    let response: ModelResponse;

    if (hasImages && this.multimodalModel) {
      // Use multimodal model to process images first, then primary/fallback model
      response = await this.handleMultimodalRequest(options, useFallback);
    } else if (hasImages && useFallback && this.toolCallingModel?.supportsVision()) {
      logger.info('  [Orchestrator] Tool-calling model has native vision — passing images directly');
      response = await this.toolCallingModel.chat(options);
    } else if (hasImages && this.reasoningModel.supportsVision()) {
      logger.info('  [Orchestrator] Reasoning model has native vision — passing images directly');
      response = await this.reasoningModel.chat(options);
    } else if (useFallback && this.toolCallingModel) {
      logger.info('  [Orchestrator] Using tool-calling model');
      response = await this.toolCallingModel.chat(options);
    } else {
      // Default: use reasoning model
      response = await this.reasoningModel.chat(options);
    }

    this.tokenTracker.record(response.usage, options.messages, response.content, options.purpose ?? 'agent');
    if (response.routing) {
      this.lastRouting = response.routing;
      const key = response.routing.provider ?? 'unknown';
      this.providerCalls.set(key, (this.providerCalls.get(key) ?? 0) + 1);
    }
    return response;
  }

  private lastRouting?: { model?: string; provider?: string };
  private providerCalls = new Map<string, number>();

  /**
   * Which upstream provider/model served the most recent call (OpenRouter
   * reports this; other providers leave it undefined). Lets UIs show
   * "served by" without parsing logs.
   */
  getLastRouting(): { model?: string; provider?: string } | undefined {
    return this.lastRouting;
  }

  /** Number of calls served per upstream provider since the last reset. */
  getProviderUsage(): Record<string, number> {
    return Object.fromEntries(this.providerCalls);
  }

  /** Clear routing statistics (e.g. at the start of a turn). */
  resetProviderUsage(): void {
    this.providerCalls.clear();
  }

  /**
   * Start accounting a user turn. Nested begin/end pairs (e.g. an embedding
   * app's Deep Run turn wrapping several agent turns) share one accumulator.
   */
  beginTurn(): void {
    this.tokenTracker.beginTurn();
  }

  /** Finish the turn and return its usage (tokens, cached/reasoning, cost + source). */
  endTurn(): TurnUsage {
    return this.tokenTracker.endTurn();
  }

  /** Usage of the turn in progress (or the last finished one), without ending it. */
  peekTurn(): TurnUsage {
    return this.tokenTracker.peekTurn();
  }

  /** Return a snapshot of accumulated token usage for this orchestrator instance. */
  getTokenUsage(): TokenUsageSnapshot {
    return this.tokenTracker.getSnapshot();
  }

  /** Reset token counters (e.g. when starting a fresh conversation). */
  resetTokenUsage(): void {
    this.tokenTracker.reset();
  }

  /**
   * Check if a dedicated tool-calling model is configured.
   */
  hasToolCallingModel(): boolean {
    return !!this.toolCallingModel;
  }

  /**
   * Handle requests with image content
   */
  private async handleMultimodalRequest(
    options: ChatCompletionOptions,
    useFallback: boolean = false
  ): Promise<ModelResponse> {
    if (!this.multimodalModel) {
      throw new ModelError(
        'Multimodal model not configured, but request contains images'
      );
    }

    logger.info('Processing multimodal request...');

    // Extract messages with images
    const imageMessages = this.extractImageMessages(options.messages);

    // Process each image with multimodal model
    const imageDescriptions: Map<number, string> = new Map();

    for (const [index, msg] of imageMessages) {
      logger.debug(`Processing image in message ${index}`);

      try {
        const response = await this.multimodalModel.chat({
          messages: [msg],
          temperature: options.temperature,
          signal: options.signal,
        });
        // Caption calls are billable too — record them (auxiliary: they don't
        // describe the agent's context size).
        this.tokenTracker.record(response.usage, [msg], response.content, 'auxiliary');

        imageDescriptions.set(index, response.content);
        logger.debug(`Image description: ${response.content.substring(0, 100)}...`);
      } catch (error) {
        logger.error(`Failed to process image in message ${index}`, error);
        throw error;
      }
    }

    // Replace images with descriptions for reasoning model
    const messagesWithDescriptions = this.replaceImagesWithDescriptions(
      options.messages,
      imageDescriptions
    );

    // Now use primary/fallback model with text-only messages
    if (useFallback && this.toolCallingModel) {
      logger.info('  [Orchestrator] Forwarding to tool-calling model (fallback mode)...');
      return await this.toolCallingModel.chat({
        ...options,
        messages: messagesWithDescriptions,
      });
    }

    // Now use reasoning model with text-only messages
    logger.info('Forwarding to reasoning model...');
    return await this.reasoningModel.chat({
      ...options,
      messages: messagesWithDescriptions,
    });
  }

  /**
   * Check if messages contain image content
   */
  private hasImageContent(messages: Message[]): boolean {
    return messages.some(msg => {
      if (Array.isArray(msg.content)) {
        return msg.content.some(c => c.type === 'image_url');
      }
      return false;
    });
  }

  /**
   * Extract messages that contain images
   */
  private extractImageMessages(messages: Message[]): Array<[number, Message]> {
    const imageMessages: Array<[number, Message]> = [];

    messages.forEach((msg, index) => {
      if (Array.isArray(msg.content)) {
        const hasImage = msg.content.some(c => c.type === 'image_url');
        if (hasImage) {
          imageMessages.push([index, msg]);
        }
      }
    });

    return imageMessages;
  }

  /**
   * Replace image content with text descriptions
   */
  private replaceImagesWithDescriptions(
    messages: Message[],
    descriptions: Map<number, string>
  ): Message[] {
    return messages.map((msg, index) => {
      if (!descriptions.has(index)) {
        return msg;
      }

      const description = descriptions.get(index)!;

      if (Array.isArray(msg.content)) {
        // Replace image_url content with text description
        const newContent: MessageContent[] = msg.content.map(c => {
          if (c.type === 'image_url') {
            return {
              type: 'text',
              text: `[Image description: ${description}]`,
            };
          }
          return c;
        });

        return {
          ...msg,
          content: newContent,
        };
      }

      return msg;
    });
  }

  /**
   * Get reasoning model instance
   */
  getReasoningModel(): ModelClient {
    return this.reasoningModel;
  }

  /**
   * Get a vision-capable model instance if one is available: a dedicated
   * multimodal model if configured, otherwise the reasoning or tool-calling
   * model if it has native vision (`hasVision` config flag).
   */
  getMultimodalModel(): ModelClient | undefined {
    if (this.multimodalModel) return this.multimodalModel;
    if (this.reasoningModel.supportsVision()) return this.reasoningModel;
    if (this.toolCallingModel?.supportsVision()) return this.toolCallingModel;
    return undefined;
  }

  /**
   * Get tool-calling model instance if configured
   */
  getToolCallingModel(): ModelClient | undefined {
    return this.toolCallingModel;
  }

  /**
   * Check if multimodal support is available — either a dedicated
   * multimodal model, or a reasoning/tool-calling model with native vision.
   */
  hasMultimodalSupport(): boolean {
    return !!this.multimodalModel || this.reasoningModel.supportsVision() || !!this.toolCallingModel?.supportsVision();
  }
}
