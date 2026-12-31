/**
 * OpenCode Go (opencode.ai): a subscription that serves many models.
 *
 * Every chat model answers on the OpenAI Chat Completions path, so one endpoint
 * covers all of them. Go asks third-party agents to identify themselves and to
 * send a stable `x-opencode-session` per conversation.
 * Docs: https://opencode.ai/docs/console/go/
 */

import { createHash, randomUUID } from 'node:crypto';

export const OPENCODE_GO_BASE_URL = 'https://opencode.ai/inference/go';
export const OPENCODE_GO_ENDPOINT = `${OPENCODE_GO_BASE_URL}/openai/v1/chat/completions`;
export const OPENCODE_GO_CONSOLE_URL = 'https://opencode.ai/console/go';

export interface OpenCodeGoModel {
  id: string;
  name: string;
  contextWindow?: number;
  vision: boolean;
  /** Prompts sent to this model may be used for training. */
  trainsOnData: boolean;
  /** Not available in every region. */
  limitedRegions: boolean;
  featured: boolean;
}

export function isOpenCodeGoEndpoint(endpoint: string | undefined): boolean {
  if (!endpoint) return false;
  try {
    const url = new URL(endpoint);
    return url.hostname.toLowerCase() === 'opencode.ai' && /^\/inference\/go(\/|$)/.test(url.pathname);
  } catch {
    return false;
  }
}

interface OpenCodeGoConfigFields {
  endpoint: string;
  stream?: boolean;
  reasoningEffortStrategy?: 'api_param' | 'system_prompt' | 'both';
}

/**
 * A Go model config as it should be used: a base URL is completed to the chat
 * path, and replies are streamed so that a long one is not dropped after five
 * minutes without headers. Configs for other providers are returned unchanged.
 */
export function applyOpenCodeGoDefaults<T extends OpenCodeGoConfigFields>(config: T): T {
  if (!isOpenCodeGoEndpoint(config.endpoint)) return config;
  const bare = /^https:\/\/opencode\.ai\/inference\/go(\/openai(\/v1)?)?\/*$/i.test(config.endpoint);
  return {
    ...config,
    endpoint: bare ? OPENCODE_GO_ENDPOINT : config.endpoint,
    stream: config.stream ?? true,
    reasoningEffortStrategy: config.reasoningEffortStrategy ?? 'api_param',
  };
}

/** The `x-opencode-session` value: stable for a stored conversation, random for a new one. */
export function openCodeSessionId(conversationId?: string): string {
  const id = conversationId
    ? createHash('sha256').update(conversationId).digest('hex').slice(0, 32)
    : randomUUID().replace(/-/g, '');
  return `ses_${id}`;
}

/** The chat models with tool support that the Go plan includes, featured ones first. */
export function parseOpenCodeGoModels(body: unknown): OpenCodeGoModel[] {
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return [];
  const models: OpenCodeGoModel[] = [];
  for (const m of data) {
    if (!m?.id || m.type !== 'chat' || !m.go || m.capabilities?.tools?.supported !== true) continue;
    const input: unknown[] = Array.isArray(m.modalities?.input) ? m.modalities.input : [];
    models.push({
      id: m.id,
      name: m.name || m.id,
      ...(typeof m.limit?.context === 'number' ? { contextWindow: m.limit.context } : {}),
      vision: input.some((i) => typeof i === 'string' && i.startsWith('image')),
      trainsOnData: m.go.training === true,
      limitedRegions: m.go.limited_regions === true,
      featured: m.go.featured === true,
    });
  }
  return models.sort((a, b) => Number(b.featured) - Number(a.featured));
}

let listed: OpenCodeGoModel[] | undefined;
let listing: Promise<OpenCodeGoModel[] | undefined> | undefined;

/** The public model list (no key needed), fetched once per process. Undefined when unreachable. */
export function fetchOpenCodeGoModels(fetchImpl: typeof fetch = fetch): Promise<OpenCodeGoModel[] | undefined> {
  listing ??= (async () => {
    try {
      const res = await fetchImpl(`${OPENCODE_GO_BASE_URL}/v1/models`, { signal: AbortSignal.timeout(8000) });
      if (res.ok) {
        const models = parseOpenCodeGoModels(await res.json());
        if (models.length > 0) return (listed = models);
      }
    } catch {
      // Offline or blocked: the caller carries on without the list.
    }
    listing = undefined; // try again next time
    return undefined;
  })();
  return listing;
}

/** A model from the list, if it has been fetched. */
export function openCodeGoModel(id: string | undefined): OpenCodeGoModel | undefined {
  return listed?.find((m) => m.id === id);
}

const WINDOWS: Array<[string, string]> = [['rolling', '5-hour'], ['weekly', 'weekly'], ['monthly', 'monthly']];

/** Which plan limit is used up, and when it resets; undefined when none is (or it cannot be told). */
export async function openCodeGoLimit(apiKey: string, fetchImpl: typeof fetch = fetch): Promise<string | undefined> {
  try {
    const res = await fetchImpl(`${OPENCODE_GO_BASE_URL}/v1/usage`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return undefined;
    const usage = ((await res.json()) as { usage?: Record<string, { status?: string; resetsAt?: string }> }).usage;
    // The longest window that is used up decides how long the wait is
    for (const [key, label] of [...WINDOWS].reverse()) {
      const window = usage?.[key];
      if (window?.status !== 'rate-limited') continue;
      const resets = window.resetsAt ? new Date(window.resetsAt) : undefined;
      const when = resets && !Number.isNaN(resets.getTime()) ? `; it resets ${resets.toLocaleString()}` : '';
      return `OpenCode Go ${label} limit reached${when}. See ${OPENCODE_GO_CONSOLE_URL}`;
    }
  } catch {
    // No answer: treat it as an ordinary rate limit.
  }
  return undefined;
}
