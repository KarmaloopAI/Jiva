/**
 * Limits a provider states when it rejects a request, and the history budget
 * that keeps a long session inside a model's context window.
 */

const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** The accepted values from "'reasoning_effort' must be one of low, high, max." */
export function parseAllowedEfforts(message: string): string[] | undefined {
  const match = message.match(/reasoning_effort'? must be one of:?\s*([a-z,' ]+)/i);
  if (!match) return undefined;
  const values = match[1].toLowerCase().split(/[,']|\bor\b/).map((v) => v.trim()).filter((v) => EFFORT_ORDER.includes(v));
  return values.length ? values : undefined;
}

/** The accepted effort closest to the one asked for; on a tie, the higher one. */
export function nearestEffort(effort: string, allowed: string[]): string {
  if (allowed.includes(effort)) return effort;
  const want = EFFORT_ORDER.indexOf(effort);
  if (want < 0) return effort;
  const rank = (v: string) => EFFORT_ORDER.indexOf(v);
  return [...allowed].sort((a, b) => Math.abs(rank(a) - want) - Math.abs(rank(b) - want) || rank(b) - rank(a))[0];
}

/** Kept free when shrinking the output budget, since the provider only estimates the prompt. */
const OUTPUT_MARGIN = 256;
/** Below this a reply is not worth asking for; the history has to shrink instead. */
const MIN_OUTPUT = 1024;

/**
 * For "Estimated prompt tokens (P) + max_tokens (M) exceed the context window
 * of W": the output budget that does fit, or undefined when none worth having does.
 */
export function maxTokensThatFits(message: string): number | undefined {
  const match = message.match(/prompt tokens \((\d+)\) \+ max_tokens \((\d+)\) exceeds? the context window of (\d+)/i);
  if (!match) return undefined;
  const [prompt, requested, window] = match.slice(1).map(Number);
  const room = window - prompt - OUTPUT_MARGIN;
  return room >= MIN_OUTPUT && room < requested ? room : undefined;
}

/**
 * When to condense history: the configured token count, lowered for a model
 * whose context window could not hold that much plus a full reply.
 */
export function compactionThresholdFor(configured: number, contextWindow?: number, maxTokens?: number): number {
  if (!configured || !contextWindow) return configured;
  const room = Math.floor((contextWindow - (maxTokens ?? 0)) * 0.85);
  return room > 0 ? Math.min(configured, room) : configured;
}
