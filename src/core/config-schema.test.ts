/**
 * The config schemas validate what the setup wizard and `jiva config` write.
 * Pinned here because they sit on zod, and a zod major bump changes `z.record`
 * and defaults.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// config.ts creates ~/.jiva on import; keep that out of the real home.
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'jiva-config-schema-'));
process.env.USERPROFILE = process.env.HOME;
const { MCPServerConfigSchema, ModelConfigSchema } = await import('./config.js');

test('MCP server: stdio server gets enabled=true by default and keeps env', () => {
  const parsed = MCPServerConfigSchema.parse({ command: 'npx', args: ['-y', 'x'], env: { A: '1' } });
  assert.equal(parsed.enabled, true);
  assert.deepEqual(parsed.env, { A: '1' });
});

test('MCP server: url server keeps headers', () => {
  const parsed = MCPServerConfigSchema.parse({ url: 'https://example.com/mcp', headers: { Authorization: 'Bearer t' } });
  assert.deepEqual(parsed.headers, { Authorization: 'Bearer t' });
});

test('MCP server: needs a command or a url', () => {
  assert.throws(() => MCPServerConfigSchema.parse({ enabled: true }), /command.*url/);
});

test('MCP server: rejects non-string env values and a bad url', () => {
  assert.throws(() => MCPServerConfigSchema.parse({ command: 'x', env: { A: 1 } }));
  assert.throws(() => MCPServerConfigSchema.parse({ url: 'not a url' }));
});

test('model: defaults to a reasoning model with an empty key', () => {
  const parsed = ModelConfigSchema.parse({ endpoint: 'https://api.example.com/v1/chat/completions' });
  assert.equal(parsed.type, 'reasoning');
  assert.equal(parsed.apiKey, '');
});

test('model: keeps extra headers and the openrouter block', () => {
  const parsed = ModelConfigSchema.parse({
    endpoint: 'https://openrouter.ai/api/v1/chat/completions',
    apiKey: 'k',
    headers: { 'X-Tenant': 'a' },
    openrouter: { providerOrder: ['fireworks'], allowFallbacks: false },
  });
  assert.deepEqual(parsed.headers, { 'X-Tenant': 'a' });
  assert.deepEqual(parsed.openrouter?.providerOrder, ['fireworks']);
});

test('model: rejects a bad endpoint and a bad type', () => {
  assert.throws(() => ModelConfigSchema.parse({ endpoint: 'nope' }));
  assert.throws(() => ModelConfigSchema.parse({ endpoint: 'https://a.example', type: 'other' }));
});

test('model: openrouter providerOrder and sort cannot be combined', () => {
  assert.throws(
    () => ModelConfigSchema.parse({ endpoint: 'https://openrouter.ai/api/v1/chat/completions', openrouter: { providerOrder: ['a'], sort: 'price' } }),
    /either 'providerOrder' or 'sort'/,
  );
});
