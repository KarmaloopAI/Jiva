import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ModelClient, type ModelClientConfig } from './model-client.js';
import { applySarvamDefaults, sarvamEndpoint, SARVAM_ENDPOINT } from './sarvam.js';
import { compactionThresholdFor, maxTokensThatFits, nearestEffort, parseAllowedEfforts } from './request-limits.js';
import { computeCost, resolveModelPrice, clearPricingCache } from './pricing.js';
import { TokenTracker } from './token-tracker.js';
import { WorkerAgent } from '../core/worker-agent.js';

const V1 = 'https://api.sarvam.ai/v1/chat/completions';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; clearPricingCache(); });

function client(over: Partial<ModelClientConfig> = {}) {
  return new ModelClient({ endpoint: SARVAM_ENDPOINT, apiKey: 'k', model: 'glm5.3-flash', type: 'reasoning', ...over });
}

/** Answers each request with the next response; records what was sent. */
function stubFetch(...responses: Array<() => Response>) {
  const calls: { url: string; body: any }[] = [];
  globalThis.fetch = (async (url: any, init: any) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : undefined });
    return (responses[calls.length - 1] ?? responses[responses.length - 1])();
  }) as typeof fetch;
  return calls;
}

const ok = (usage: object = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }) => () =>
  new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }], usage }), { status: 200 });

const rejected = (message: string) => () =>
  new Response(JSON.stringify({ error: { message, code: 'invalid_request_error' } }), { status: 400 });

const say = { messages: [{ role: 'user' as const, content: 'hi' }] };

test('v1 and base URLs move to v2; other hosts are left alone', () => {
  for (const url of [V1, 'https://api.sarvam.ai/v1', 'https://api.sarvam.ai/v1/', 'https://api.sarvam.ai/v2', SARVAM_ENDPOINT]) {
    assert.equal(sarvamEndpoint(url), SARVAM_ENDPOINT, url);
  }
  for (const url of ['https://api.groq.com/openai/v1/chat/completions', 'https://proxy.test/v1/chat/completions', 'https://api.sarvam.ai/v1/translate']) {
    assert.equal(sarvamEndpoint(url), url, url);
  }
});

test('a config the old preset wrote loses its 4096 cap and 40 requests a minute', () => {
  const out = applySarvamDefaults({ endpoint: V1, model: 'sarvam-105b', type: 'reasoning', defaultMaxTokens: 4096, maxRequestsPerMinute: 40 });
  assert.equal(out.endpoint, SARVAM_ENDPOINT);
  assert.equal(out.defaultMaxTokens, 16_384);
  assert.equal(out.maxRequestsPerMinute, 60);
});

test('limits someone chose are kept: other values, and any value on a v2 config', () => {
  const chosen = applySarvamDefaults({ endpoint: V1, model: 'sarvam-105b', defaultMaxTokens: 8000, maxRequestsPerMinute: 10 });
  assert.equal(chosen.defaultMaxTokens, 8000);
  assert.equal(chosen.maxRequestsPerMinute, 10);
  const v2 = applySarvamDefaults({ endpoint: SARVAM_ENDPOINT, model: 'glm5.3', defaultMaxTokens: 4096, maxRequestsPerMinute: 40 });
  assert.equal(v2.defaultMaxTokens, 4096);
  assert.equal(v2.maxRequestsPerMinute, 40);
});

test('limits and vision follow the model', () => {
  assert.equal(client().getDefaultMaxTokens(), 32_768);
  assert.equal(client().getContextWindow(), 1_048_576);
  assert.equal(client().supportsVision(), true);
  assert.equal(client({ hasVision: false }).supportsVision(), false);
  // A text-only model rejects images, whatever an earlier model's setting says
  assert.equal(client({ model: 'sarvam-105b', hasVision: true }).supportsVision(), false);
  assert.equal(client({ model: 'sarvam-105b-conversations' }).getDefaultMaxTokens(), 2048);
  // A model not in the table keeps what the config says
  const unknown = client({ model: 'brand-new-model', hasVision: true });
  assert.equal(unknown.getDefaultMaxTokens(), undefined);
  assert.equal(unknown.supportsVision(), true);
  assert.equal(client({ type: 'multimodal' }).getDefaultMaxTokens(), undefined);
});

test('other providers are not touched', () => {
  const config = { endpoint: 'https://api.groq.com/openai/v1/chat/completions', model: 'glm5.3-flash', defaultMaxTokens: 4096 };
  assert.strictEqual(applySarvamDefaults(config), config);
  assert.equal(client({ endpoint: config.endpoint }).getContextWindow(), undefined);
});

test('a v1 config sends its requests to v2', async () => {
  const calls = stubFetch(ok());
  await client({ endpoint: V1 }).chat(say);
  assert.equal(calls[0].url, SARVAM_ENDPOINT);
  assert.equal(calls[0].body.max_tokens, 32_768);
});

// Figures from Sarvam's own bill for glm5.3-flash: 3,084 input, 2,304 cached and 21 output tokens
test('cost is in rupees from the built-in price list, and matches what Sarvam billed', async () => {
  const calls = stubFetch(ok({
    prompt_tokens: 5388, completion_tokens: 21, total_tokens: 5409,
    prompt_tokens_details: { cached_tokens: 2304 },
  }));
  const res = await client().chat(say);
  assert.equal(res.usage?.costSource, 'catalog');
  assert.equal(res.usage?.costCurrency, 'INR');
  assert.ok(Math.abs(res.usage!.cost! - (0.041634 + 0.00576 + 0.000945)) < 1e-9);
  assert.equal(calls.length, 1, 'no price list is fetched: Sarvam publishes none');
});

test('your own price wins, and a model with no published price stays unknown', async () => {
  const mine = { promptPerM: 1, completionPerM: 2, currency: 'INR' as const };
  assert.deepEqual(await resolveModelPrice(SARVAM_ENDPOINT, 'glm5.3', 'k', mine), { ...mine, source: 'config' });
  assert.equal(await resolveModelPrice(SARVAM_ENDPOINT, 'kimi-k3', 'k', undefined), undefined);
  const price = await resolveModelPrice(SARVAM_ENDPOINT, 'sarvam-105b-conversations', 'k', undefined);
  assert.ok(Math.abs(computeCost({ promptTokens: 59, completionTokens: 47 }, price!) - (0.00059 + 0.001175)) < 1e-9);
});

test('rupees and dollars are totalled apart', () => {
  const t = new TokenTracker();
  t.beginTurn();
  t.record({ promptTokens: 1, completionTokens: 1, cost: 2, costCurrency: 'INR', costSource: 'catalog' });
  const inrOnly = t.peekTurn();
  assert.equal(inrOnly.costInr, 2);
  assert.equal(inrOnly.costUsd, undefined);
  t.record({ promptTokens: 1, completionTokens: 1, cost: 0.5, costSource: 'provider' });
  const both = t.endTurn();
  assert.equal(both.costInr, 2);
  assert.equal(both.costUsd, 0.5);
  assert.equal(t.getSnapshot().totalCostInr, 2);
  assert.equal(t.getSnapshot().totalCostUsd, 0.5);

  t.beginTurn();
  t.record({ promptTokens: 1, completionTokens: 1, cost: 2, costCurrency: 'INR', costSource: 'catalog' });
  t.record({ promptTokens: 1, completionTokens: 1 });
  const partly = t.endTurn();
  assert.equal(partly.costInr, undefined, 'one unpriced call makes the whole turn unknown');
  assert.equal(partly.costSource, 'unknown');
});

test('the accepted reasoning efforts are read from the rejection, and the nearest is chosen', () => {
  const allowed = parseAllowedEfforts("API error (400): 'reasoning_effort' must be one of low, high, max.")!;
  assert.deepEqual(allowed, ['low', 'high', 'max']);
  assert.equal(nearestEffort('medium', allowed), 'high');
  assert.equal(nearestEffort('low', allowed), 'low');
  assert.equal(nearestEffort('xhigh', allowed), 'max');
  assert.equal(parseAllowedEfforts('API error (400): bad request'), undefined);
});

test('a model that rejects the effort is retried with one it takes, and keeps using it', async () => {
  const calls = stubFetch(rejected("'reasoning_effort' must be one of low, high, max."), ok(), ok());
  const c = client({ reasoningEffortStrategy: 'api_param' });
  await c.chat({ ...say, reasoningEffort: 'medium' });
  await c.chat({ ...say, reasoningEffort: 'medium' });
  assert.deepEqual(calls.map((x) => x.body.reasoning_effort), ['medium', 'high', 'high']);
});

test('a request that overflows the context asks for a reply that fits', async () => {
  const overflow = 'Estimated prompt tokens (120000) + max_tokens (16384) exceed the context window of 128000 for sarvam-105b.';
  assert.equal(maxTokensThatFits(overflow), 128_000 - 120_000 - 256);
  assert.equal(maxTokensThatFits('Estimated prompt tokens (127900) + max_tokens (16384) exceed the context window of 128000'), undefined);

  const calls = stubFetch(rejected(overflow), ok());
  await client({ model: 'sarvam-105b' }).chat(say);
  assert.deepEqual(calls.map((x) => x.body.max_tokens), [16_384, 7744]);
});

test('when nothing useful fits, the error reaches the caller', async () => {
  const calls = stubFetch(rejected('Estimated prompt tokens (127900) + max_tokens (16384) exceed the context window of 128000'));
  await assert.rejects(() => client({ model: 'sarvam-105b' }).chat(say), /context window/);
  assert.equal(calls.length, 1);
});

// Sarvam answers a bad key with 403, which elsewhere is treated as a passing firewall block
test('a rejected key is not retried', async () => {
  const calls = stubFetch(() => new Response(
    JSON.stringify({ error: { message: 'Invalid API key', code: 'invalid_api_key_error' } }),
    { status: 403 },
  ));
  await assert.rejects(() => client().chat(say), /API error \(403\)/);
  assert.equal(calls.length, 1);
});

test('a subtask stops at once when the account is refused (out of credits)', async () => {
  let calls = 0;
  const worker = new WorkerAgent(
    {
      hasToolCallingModel: () => false,
      chatWithFallback: async () => { calls += 1; throw new Error('API error (402): insufficient credits'); },
    } as any,
    { getClient: () => ({ getAllTools: () => [] }) } as any,
    { getWorkspaceDir: () => process.cwd(), getDirectivePrompt: () => '' } as any,
    5,
  );
  const result = await worker.executeSubtask({ instruction: 'say hello' });
  assert.equal(calls, 1);
  assert.match(result.result, /API error \(402\)/);
});

test('history is condensed sooner for a small context window', () => {
  assert.equal(compactionThresholdFor(100_000, undefined, 4096), 100_000);
  assert.equal(compactionThresholdFor(100_000, 1_048_576, 32_768), 100_000);
  assert.equal(compactionThresholdFor(100_000, 32_000, 2048), Math.floor((32_000 - 2048) * 0.85));
  assert.equal(compactionThresholdFor(0, 32_000, 2048), 0, 'compaction switched off stays off');
});
