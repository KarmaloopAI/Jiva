/**
 * Sarvam (api.sarvam.ai), including the open models served through its Token
 * Factory: the facts its API does not report per request.
 *
 * One OpenAI-compatible endpoint (`/v2/chat/completions`) serves all of them.
 * The public `/v2/models` list gives capabilities but no prices, and no
 * response carries a cost, so both live here.
 *
 * Prices: Sarvam's price list, in rupees per million tokens, excluding GST,
 * the same on every plan. Checked against an account's own billing on
 * 2026-12-05. The Sarvam-105B and DeepSeek V4.1 Flash prices are introductory,
 * until the end of 2026. A `pricing` entry in the model config overrides them.
 *
 * Rate limits: pay-as-you-go requests per minute. Higher plans allow more;
 * `maxRequestsPerMinute` in the model config overrides.
 */

import type { ModelPricing } from './pricing.js';

export const SARVAM_ENDPOINT = 'https://api.sarvam.ai/v2/chat/completions';

export interface SarvamModel {
  /** Prompt plus output may not exceed this; the API rejects the request otherwise. */
  contextWindow: number;
  vision: boolean;
  /** Default output budget (`max_tokens`). The API has no lower cap than the context window. */
  maxTokens: number;
  requestsPerMinute: number;
  /** Absent for models Sarvam publishes no price for. */
  price?: ModelPricing;
}

const inr = (promptPerM: number, cachedPromptPerM: number, completionPerM: number): ModelPricing =>
  ({ promptPerM, cachedPromptPerM, completionPerM, currency: 'INR' });

function model(
  contextWindow: number,
  vision: boolean,
  maxTokens: number,
  requestsPerMinute: number,
  price?: ModelPricing,
): SarvamModel {
  return { contextWindow, vision, maxTokens, requestsPerMinute, ...(price ? { price } : {}) };
}

export const SARVAM_MODELS: Readonly<Record<string, SarvamModel>> = {
  'sarvam-105b':                         model(128_000,   false, 16_384, 60, inr(10, 0.25, 25)),
  // Billed as sarvam-105b
  'sarvam-105b-conversations':           model(32_000,    false, 2_048,  60, inr(10, 0.25, 25)),
  'glm5.3':                              model(1_048_576, false, 32_768, 50, inr(126, 20, 390)),
  'glm5.3-flash':                        model(1_048_576, true,  32_768, 50, inr(13.5, 2.5, 45)),
  'gemma4':                              model(262_144,   true,  16_384, 50, inr(35, 10, 90)),
  'deepseekv4.1-flash-1017':             model(1_048_576, true,  32_768, 50, inr(14, 0.25, 55)),
  'deepseekv4.1-flash-1017-interactive': model(1_048_576, true,  32_768, 50, inr(25, 0.5, 105)),
  'qwen38-27b':                          model(262_144,   true,  16_384, 50, inr(18, 5, 230)),
  // Provisioned throughput: only for organisations Sarvam has enabled them for
  'deepseekv4-pro':                      model(1_000_000, false, 32_768, 50, inr(115, 4, 350)),
  'kimi-k3.1-pro':                       model(1_048_576, true,  32_768, 50, inr(200, 20, 950)),
  'kimi-k3':                             model(1_048_576, true,  32_768, 50),
  'mimo-v2.6-flash':                     model(1_048_576, true,  32_768, 50),
  'mimo-v2.6-pro':                       model(1_048_576, true,  32_768, 50),
};

export function sarvamModel(id: string | undefined): SarvamModel | undefined {
  return id && Object.prototype.hasOwnProperty.call(SARVAM_MODELS, id) ? SARVAM_MODELS[id] : undefined;
}

export function isSarvamEndpoint(endpoint: string | undefined): boolean {
  if (!endpoint) return false;
  try {
    return new URL(endpoint).hostname.toLowerCase() === 'api.sarvam.ai';
  } catch {
    return false;
  }
}

const SARVAM_CHAT_PATH = /^https:\/\/api\.sarvam\.ai\/v[12](\/chat\/completions)?\/*$/i;
const SARVAM_V1 = /^https:\/\/api\.sarvam\.ai\/v1(\/|$)/i;

/** Any Sarvam chat URL (v1, or a bare base URL) → the v2 chat-completions URL. Others are left alone. */
export function sarvamEndpoint(endpoint: string): string {
  return SARVAM_CHAT_PATH.test(endpoint) ? SARVAM_ENDPOINT : endpoint;
}

/**
 * What the old v1 setup presets wrote: a 4096-token output cap and 40 requests
 * a minute, both Sarvam limits at the time. Neither applies on v2.
 */
const OLD_PRESET = { defaultMaxTokens: 4096, maxRequestsPerMinute: 40 };

interface SarvamConfigFields {
  endpoint: string;
  model?: string;
  defaultModel?: string;
  type?: string;
  defaultMaxTokens?: number;
  maxRequestsPerMinute?: number;
  hasVision?: boolean;
}

/**
 * A Sarvam model config as it should be used: on v2, without the old preset's
 * limits, and with what is known about the model filled in where the config
 * says nothing. Configs for other providers are returned unchanged.
 */
export function applySarvamDefaults<T extends SarvamConfigFields>(config: T): T {
  if (!isSarvamEndpoint(config.endpoint)) return config;
  const out: T = { ...config, endpoint: sarvamEndpoint(config.endpoint) };

  // Only a config still pointing at v1 can be one the old preset wrote untouched
  if (SARVAM_V1.test(config.endpoint)) {
    if (out.defaultMaxTokens === OLD_PRESET.defaultMaxTokens) delete out.defaultMaxTokens;
    if (out.maxRequestsPerMinute === OLD_PRESET.maxRequestsPerMinute) delete out.maxRequestsPerMinute;
  }

  const info = sarvamModel(out.model || out.defaultModel);
  if (!info) return out;
  // Image models get no completion budget: they only describe pictures
  if (out.type !== 'multimodal') out.defaultMaxTokens ??= info.maxTokens;
  out.maxRequestsPerMinute ??= info.requestsPerMinute;
  // A text-only model rejects images whatever the config claims; a vision model can still be switched off
  out.hasVision = info.vision && out.hasVision !== false;
  return out;
}
