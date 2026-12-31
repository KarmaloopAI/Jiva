import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ModelClient, parseUsage, type ModelClientConfig } from './model-client.js';
import { modelClientConfigFromStored } from './client-config.js';
import { OPENROUTER_ENDPOINT } from './openrouter.js';

const tool = {
  name: 'read_file',
  description: 'Read a file',
  parameters: { type: 'object' as const, properties: { path: { type: 'string' } } },
};

function client(over: Partial<ModelClientConfig> = {}) {
  return new ModelClient({
    endpoint: OPENROUTER_ENDPOINT,
    apiKey: 'sk-test',
    model: 'openai/gpt-oss-120b',
    type: 'reasoning',
    ...over,
  });
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function stubFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit; body: any }[] = [];
  globalThis.fetch = (async (url: any, init: any) => {
    calls.push({ url: String(url), init, body: JSON.parse(init.body) });
    return handler(String(url), init);
  }) as typeof fetch;
  return calls;
}

const okBody = (extra: object = {}) =>
  new Response(
    JSON.stringify({
      model: 'openai/gpt-oss-120b',
      provider: 'Fireworks',
      choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.0012 },
      ...extra,
    }),
    { status: 200 },
  );

test('OpenRouter body carries ranked provider order, fallbacks and require_parameters with tools', () => {
  const c = client({ openrouter: { providerOrder: ['fireworks', 'together'], allowFallbacks: false } });
  const { requestBody } = c.buildRequestBody(
    { messages: [{ role: 'user', content: 'x' }], tools: [tool], reasoningEffort: 'high' },
    true,
  );
  assert.deepEqual(requestBody.provider, {
    order: ['fireworks', 'together'],
    allow_fallbacks: false,
    require_parameters: true,
  });
  assert.deepEqual(requestBody.reasoning, { effort: 'high' });
  assert.equal(requestBody.reasoning_effort, undefined);
  // no "Reasoning: x" system message injected on OpenRouter by default
  assert.equal(requestBody.messages[0].role, 'user');
});

test('routing fields are never sent to non-OpenRouter endpoints', () => {
  const c = new ModelClient({
    endpoint: 'https://api.groq.com/openai/v1/chat/completions',
    apiKey: 'k',
    model: 'm',
    type: 'reasoning',
    reasoningEffortStrategy: 'api_param',
    defaultReasoningEffort: 'high',
    openrouter: undefined,
  });
  const { requestBody } = c.buildRequestBody({ messages: [{ role: 'user', content: 'x' }], tools: [tool] }, true);
  assert.equal(requestBody.provider, undefined);
  assert.equal(requestBody.models, undefined);
  assert.equal(requestBody.reasoning_effort, 'high');
  assert.equal(requestBody.reasoning, undefined);
});

test('model fallbacks go to `models`; reasoning_details stripped for non-OpenRouter', () => {
  const or = client({ openrouter: { modelFallbacks: ['b/m'] } });
  const msg = {
    role: 'assistant' as const,
    content: null,
    tool_calls: [],
    reasoning_details: [{ type: 'reasoning.text', text: 't' }],
  };
  const a = or.buildRequestBody({ messages: [msg] }, true).requestBody;
  assert.deepEqual(a.models, ['b/m']);
  assert.equal(a.messages[0].reasoning_details.length, 1);

  const other = new ModelClient({ endpoint: 'https://x.test/v1', apiKey: 'k', model: 'm', type: 'reasoning' });
  const b = other.buildRequestBody({ messages: [msg] }, true).requestBody;
  assert.equal('reasoning_details' in b.messages[0], false);
});

test('chat(): sends attribution headers + parses served-by, cost and usage', async () => {
  const calls = stubFetch(() => okBody());
  const res = await client({ headers: { 'X-Custom': '1' } }).chat({ messages: [{ role: 'user', content: 'x' }] });
  const h = calls[0].init.headers as Record<string, string>;
  assert.equal(h['X-Title'], 'Jiva');
  assert.ok(h['HTTP-Referer']);
  assert.equal(h['X-Custom'], '1');
  assert.equal(h['Authorization'], 'Bearer sk-test');
  assert.deepEqual(res.routing, { model: 'openai/gpt-oss-120b', provider: 'Fireworks' });
  assert.equal(res.usage?.cost, 0.0012);
  assert.equal(res.usage?.totalTokens, 15);
});

test('chat(): user headers cannot override Authorization', async () => {
  const calls = stubFetch(() => okBody());
  await client({ headers: { Authorization: 'Bearer evil' } }).chat({ messages: [{ role: 'user', content: 'x' }] });
  assert.equal((calls[0].init.headers as any)['Authorization'], 'Bearer sk-test');
});

test('chat(): HTTP 200 with error body becomes a ModelError (non-retryable code)', async () => {
  stubFetch(() => new Response(JSON.stringify({ error: { code: 402, message: 'no credits' } }), { status: 200 }));
  await assert.rejects(
    () => client().chat({ messages: [{ role: 'user', content: 'x' }] }),
    /API error \(402\): no credits/,
  );
});

test('chat(): 402 is not retried and carries credit guidance', async () => {
  const calls = stubFetch(() => new Response('{"error":{"message":"x"}}', { status: 402 }));
  await assert.rejects(() => client().chat({ messages: [{ role: 'user', content: 'x' }] }), /credits/i);
  assert.equal(calls.length, 1);
});

test('chat(): streamed response captures served-by, reasoning_details and mid-stream error', async () => {
  const sse = (events: object[]) =>
    new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n', { status: 200 });

  stubFetch(() =>
    sse([
      { model: 'm', provider: 'Together', choices: [{ delta: { content: 'he', reasoning_details: [{ i: 1 }] } }] },
      { choices: [{ delta: { content: 'llo' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3, cost: 0.5 } },
    ]),
  );
  const res = await client().chat({ messages: [{ role: 'user', content: 'x' }], stream: true });
  assert.equal(res.content, 'hello');
  assert.deepEqual(res.routing, { model: 'm', provider: 'Together' });
  assert.deepEqual(res.reasoningDetails, [{ i: 1 }]);
  assert.equal(res.usage?.cost, 0.5);

  stubFetch(() =>
    sse([{ choices: [{ delta: { content: 'par' } }] }, { error: { code: 400, message: 'boom' }, choices: [{ finish_reason: 'error' }] }]),
  );
  await assert.rejects(
    () => client().chat({ messages: [{ role: 'user', content: 'x' }], stream: true }),
    /API error \(400\): boom/,
  );
});

// A provider that only sends response headers once a completion is finished (Synthetic) makes a long
// non-streaming call outlast Node's 5-minute headers timeout ("fetch failed"). `stream: true` in the
// model config makes every call a stream instead, with no failed attempt needed first.
test('stream config: every request is a stream, without the call asking for it', async () => {
  const other = (over: Partial<ModelClientConfig> = {}) =>
    client({ endpoint: 'https://api.example.test/v1/chat/completions', ...over });

  const off = other().buildRequestBody({ messages: [{ role: 'user', content: 'x' }] }, true);
  assert.equal(off.useStream, false);
  assert.equal(off.requestBody.stream, undefined);

  const on = other({ stream: true }).buildRequestBody({ messages: [{ role: 'user', content: 'x' }] }, true);
  assert.equal(on.useStream, true);
  assert.equal(on.requestBody.stream, true);
  assert.deepEqual(on.requestBody.stream_options, { include_usage: true });

  const explicitOff = other({ stream: false }).buildRequestBody({ messages: [{ role: 'user', content: 'x' }] }, true);
  assert.equal(explicitOff.useStream, false);
});

test('stream config: a Synthetic-style stream is reassembled (split tool calls, null deltas, top-level reasoning_tokens)', async () => {
  const sse = (events: object[]) =>
    new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n', { status: 200 });
  const chunk = (delta: object, extra: object = {}) => ({
    model: 'zai-org/GLM-5.3-Flash',
    choices: [{ index: 0, delta: { role: null, content: null, reasoning: null, ...delta }, finish_reason: null }],
    ...extra,
  });
  const calls = stubFetch(() =>
    sse([
      chunk({ role: 'assistant', content: '' }),
      chunk({ tool_calls: [{ id: 'call_1', index: 0, type: 'function', function: { name: 'read_file', arguments: '' } }] }),
      chunk({ tool_calls: [{ id: null, index: 0, type: 'function', function: { name: null, arguments: '{"path": "a' } }] }),
      chunk({ tool_calls: [{ id: null, index: 0, type: 'function', function: { name: null, arguments: '.txt"}' } }] }),
      chunk({ tool_calls: [{ id: 'call_2', index: 1, type: 'function', function: { name: 'read_file', arguments: '{"path": "b.txt"}' } }] }),
      { choices: [{ index: 0, delta: { reasoning: null }, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 174, total_tokens: 198, completion_tokens: 24, reasoning_tokens: 1 } },
    ]),
  );

  const res = await client({ endpoint: 'https://api.example.test/v1/chat/completions', stream: true }).chat({
    messages: [{ role: 'user', content: 'read a.txt and b.txt' }],
    tools: [tool],
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.stream, true);
  assert.equal((calls[0].init.headers as Record<string, string>).Accept, 'text/event-stream');
  assert.deepEqual(
    res.toolCalls?.map((t) => [t.id, t.function.name, JSON.parse(t.function.arguments)]),
    [
      ['call_1', 'read_file', { path: 'a.txt' }],
      ['call_2', 'read_file', { path: 'b.txt' }],
    ],
  );
  assert.equal(res.finishReason, 'tool_calls');
  assert.equal(res.usage?.totalTokens, 198);
});

test('parseUsage maps OpenRouter detail fields', () => {
  assert.deepEqual(
    parseUsage({
      prompt_tokens: 1,
      completion_tokens: 2,
      total_tokens: 3,
      cost: 0.1,
      prompt_tokens_details: { cached_tokens: 4 },
      completion_tokens_details: { reasoning_tokens: 5 },
    }),
    { promptTokens: 1, completionTokens: 2, totalTokens: 3, cost: 0.1, cachedTokens: 4, reasoningTokens: 5 },
  );
  assert.equal(parseUsage(undefined), undefined);
});

test('modelClientConfigFromStored carries routing/headers and respects roles', () => {
  const stored = {
    endpoint: OPENROUTER_ENDPOINT,
    apiKey: 'k',
    defaultModel: 'a/b',
    useHarmonyFormat: false,
    defaultMaxTokens: 100,
    openrouter: { providerOrder: ['x'] },
    headers: { 'X-A': '1' },
  };
  const r = modelClientConfigFromStored(stored, 'reasoning');
  assert.equal(r.model, 'a/b');
  assert.deepEqual(r.openrouter, { providerOrder: ['x'] });
  assert.equal(r.defaultMaxTokens, 100);
  const m = modelClientConfigFromStored(stored, 'multimodal');
  assert.deepEqual(m.openrouter, { providerOrder: ['x'] });
  assert.equal(m.defaultMaxTokens, undefined);
  assert.equal(r.stream, undefined);
  assert.equal(modelClientConfigFromStored({ ...stored, stream: true }, 'reasoning').stream, true);
});

test('a request that never reached the server says why, not only "fetch failed"', async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));

  const c = client({ endpoint: `http://127.0.0.1:${port}/v1/chat/completions` });
  const result = await c.testConnectivity();
  assert.equal(result.success, false);
  assert.match(result.error!, /fetch failed: connect ECONNREFUSED/);
});

test('a cause with a code and no message still names the code', async () => {
  globalThis.fetch = (async () => {
    throw new TypeError('fetch failed', { cause: Object.assign(new AggregateError([], ''), { code: 'ECONNREFUSED' }) });
  }) as typeof fetch;
  await assert.rejects(client().chat({ messages: [{ role: 'user', content: 'x' }] }), /fetch failed: ECONNREFUSED/);
});

async function serveAfterDropping(drops: number, run: (endpoint: string, seen: () => number) => Promise<void>) {
  let requests = 0;
  const server = createHttpServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (++requests <= drops) return void req.socket.destroy();
      res.setHeader('connection', 'close');
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}/v1/chat/completions`, () => requests);
  } finally {
    server.close();
  }
}

test('a dropped connection is retried', async () => {
  await serveAfterDropping(1, async (endpoint, seen) => {
    const response = await client({ endpoint }).chat({ messages: [{ role: 'user', content: 'x' }] });
    assert.equal(response.content, 'hi');
    assert.equal(seen(), 2);
  });
});

test('a connection that keeps dropping fails after two retries', async () => {
  await serveAfterDropping(Infinity, async (endpoint, seen) => {
    await assert.rejects(client({ endpoint }).chat({ messages: [{ role: 'user', content: 'x' }] }), /Failed to communicate/);
    assert.equal(seen(), 3);
  });
});

test('a refused connection is not retried', async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
  }) as typeof fetch;
  await assert.rejects(client().chat({ messages: [{ role: 'user', content: 'x' }] }), /ECONNREFUSED/);
  assert.equal(calls, 1);
});
