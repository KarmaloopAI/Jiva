import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { ModelClient, type ModelClientConfig } from './model-client.js';
import { describeModelFailure, modelFailureHint } from './error-message.js';
import {
  OPENCODE_GO_ENDPOINT,
  applyOpenCodeGoDefaults,
  isOpenCodeGoEndpoint,
  openCodeGoLimit,
  openCodeSessionId,
  parseOpenCodeGoModels,
} from './opencode.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

interface Call { url: string; headers: Record<string, string>; body: any }

/** fetch stand-in: the chat path is answered by `reply`, the usage path by `usage`. */
function fake(reply: () => Response, usage: unknown = { usage: {} }): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/v1/models')) return Response.json({ data: [] });
    if (url.endsWith('/v1/usage')) return Response.json(usage);
    calls.push({ url, headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) });
    return reply();
  }) as typeof fetch;
  return calls;
}

const sse = (...chunks: unknown[]) => () => new Response(
  chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n',
  { headers: { 'content-type': 'text/event-stream' } },
);
const ok = sse({ choices: [{ delta: { content: 'hello' }, finish_reason: 'stop' }] });
const fail = (status: number, error: unknown, headers?: Record<string, string>) =>
  () => new Response(JSON.stringify({ error }), { status, headers });

const config = (extra: Partial<ModelClientConfig> = {}): ModelClientConfig =>
  ({ endpoint: OPENCODE_GO_ENDPOINT, apiKey: 'test-key', model: 'm', type: 'reasoning', ...extra });
const ask = (client: ModelClient) => client.chat({ messages: [{ role: 'user', content: 'hi' }] });

describe('OpenCode Go', () => {
  it('recognises only its own endpoint and completes a base URL', () => {
    assert.ok(isOpenCodeGoEndpoint(OPENCODE_GO_ENDPOINT));
    assert.ok(!isOpenCodeGoEndpoint('https://opencode.ai/inference/openai/v1/chat/completions'));
    assert.ok(!isOpenCodeGoEndpoint('https://opencode.ai.example.com/inference/go'));
    const out = applyOpenCodeGoDefaults({ endpoint: 'https://opencode.ai/inference/go/openai/v1' });
    assert.equal(out.endpoint, OPENCODE_GO_ENDPOINT);
    const other = { endpoint: 'https://api.groq.com/openai/v1/chat/completions' };
    assert.equal(applyOpenCodeGoDefaults(other), other);
  });

  it('identifies Jiva, keeps one session per conversation, and streams', async () => {
    const calls = fake(ok);
    const client = new ModelClient(config({ defaultReasoningEffort: 'medium' }));
    assert.equal((await ask(client)).content, 'hello');
    await ask(client);
    client.startConversation();
    await ask(client);

    const [a, b, c] = calls.map((x) => x.headers['x-opencode-session']);
    assert.match(a, /^ses_[0-9a-f]{32}$/);
    assert.equal(a, b);
    assert.notEqual(a, c);
    assert.match(calls[0].headers['User-Agent'], /^jiva\/\d+\.\d+\.\d+/);
    assert.equal(calls[0].body.stream, true);
    assert.equal(calls[0].body.reasoning_effort, 'medium');
    assert.equal(calls[0].body.messages.length, 1);
    assert.equal(openCodeSessionId('conv-1'), openCodeSessionId('conv-1'));
  });

  it('sends no session header to other providers', async () => {
    const calls = fake(() => Response.json({ choices: [{ message: { content: 'x' } }] }));
    await ask(new ModelClient(config({ endpoint: 'https://example.com/v1/chat/completions' })));
    assert.equal(calls[0].headers['x-opencode-session'], undefined);
  });

  it('reads tool calls from the stream', async () => {
    fake(sse(
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 't1', type: 'function', function: { name: 'read', arguments: '{"p":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a"}' } }] }, finish_reason: 'tool_calls' }] },
    ));
    const res = await ask(new ModelClient(config()));
    assert.deepEqual(res.toolCalls?.[0].function, { name: 'read', arguments: '{"p":"a"}' });
  });

  it('does not retry a missing subscription, and says where to look', async () => {
    const calls = fake(fail(403, { type: 'EntitlementError', message: 'OpenCode Go subscription required.' }));
    const error = await ask(new ModelClient(config())).then(() => '', (e: Error) => e.message);
    assert.equal(calls.length, 1);
    assert.equal(describeModelFailure(error), 'API error (403): OpenCode Go subscription required.');
    assert.match(modelFailureHint(error)!, /console\/go/);
  });

  it('reports a used-up plan limit at once, with its reset time', async () => {
    const calls = fake(fail(429, { message: 'limit' }), {
      usage: { rolling: { status: 'rate-limited', resetsAt: '2027-01-01T10:00:00Z' }, weekly: { status: 'ok' } },
    });
    await assert.rejects(ask(new ModelClient(config())), /5-hour limit reached; it resets/);
    assert.equal(calls.length, 1);
  });

  it('names the longest used-up window, and none when the plan has room', async () => {
    const answer = (usage: unknown) => (async () => Response.json({ usage })) as typeof fetch;
    const full = { status: 'rate-limited' };
    assert.match((await openCodeGoLimit('k', answer({ rolling: full, monthly: full })))!, /monthly/);
    assert.equal(await openCodeGoLimit('k', answer({ rolling: { status: 'ok' } })), undefined);
  });

  it('does not wait out a Retry-After of hours, on any provider', async () => {
    const calls = fake(fail(429, { message: 'slow down' }, { 'retry-after': '3600' }));
    await assert.rejects(ask(new ModelClient(config({ endpoint: 'https://example.com/v1/chat/completions' }))), /429/);
    assert.equal(calls.length, 1);
  });

  it('lists the chat models that take tools and are in the plan', () => {
    const go = { training: false, limited_regions: false, featured: false };
    const tools = { tools: { supported: true } };
    const models = parseOpenCodeGoModels({ data: [
      { id: 'a', type: 'chat', go, capabilities: tools, modalities: { input: ['text'] } },
      { id: 'b', type: 'chat', go: { ...go, featured: true, training: true }, capabilities: tools, limit: { context: 1000 }, modalities: { input: ['text', 'image/png'] } },
      { id: 'embed', type: 'embedding', go, capabilities: tools },
      { id: 'paid-only', type: 'chat', go: null, capabilities: tools },
      { id: 'no-tools', type: 'chat', go, capabilities: {} },
    ] });
    assert.deepEqual(models.map((m) => m.id), ['b', 'a']);
    assert.deepEqual([models[0].vision, models[0].trainsOnData, models[0].contextWindow], [true, true, 1000]);
  });
});
