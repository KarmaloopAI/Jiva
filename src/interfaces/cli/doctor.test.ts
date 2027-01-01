import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  runChecks, exitCode, formatChecks, redact, nodeMajor, whichOnPath,
  type DoctorDeps, type DoctorInput,
} from './doctor.js';
import type { JivaConfig, ModelConfig } from '../../core/config.js';

const model = (over: Partial<ModelConfig> = {}): ModelConfig =>
  ({ endpoint: 'https://api.example.com/v1/chat/completions', apiKey: 'sk-secret-123456', model: 'm1', type: 'reasoning', ...over } as ModelConfig);

const input = (over: Partial<DoctorInput> = {}): DoctorInput => ({
  nodeVersion: 'v24.1.0',
  configPath: '/home/u/.jiva/config.json',
  configExists: true,
  config: { models: { reasoning: model() }, mcpServers: {}, debug: false } as unknown as JivaConfig,
  cwd: '/work',
  ...over,
});

const deps = (over: Partial<DoctorDeps> = {}): DoctorDeps => ({
  which: async () => '/usr/bin/npx',
  testModel: async () => ({ success: true, latency: 12 }),
  connectMcp: async () => ({ tools: 3 }),
  isWritable: () => true,
  ...over,
});

const byId = (checks: Awaited<ReturnType<typeof runChecks>>, id: string) => checks.find(c => c.id === id);
const plain = { ok: (s: string) => s, warn: (s: string) => s, fail: (s: string) => s, dim: (s: string) => s };

test('doctor: a healthy setup passes and exits 0', async () => {
  const checks = await runChecks(input(), {}, deps());
  assert.deepEqual(checks.map(c => c.status), ['ok', 'ok', 'ok', 'ok', 'ok']);
  assert.equal(exitCode(checks), 0);
  assert.match(byId(checks, 'reasoning')!.detail!, /m1 at api\.example\.com; key set, answered in 12ms/);
});

test('doctor: node older than 22 fails', async () => {
  const checks = await runChecks(input({ nodeVersion: 'v20.20.2' }), {}, deps());
  assert.equal(byId(checks, 'node')!.status, 'fail');
  assert.equal(exitCode(checks), 1);
});

test('doctor: no config file fails and says to run setup', async () => {
  const checks = await runChecks(input({ configExists: false, config: { models: {} } as unknown as JivaConfig }), {}, deps());
  assert.equal(byId(checks, 'config')!.status, 'fail');
  assert.match(byId(checks, 'config')!.hint!, /jiva setup/);
  assert.equal(byId(checks, 'reasoning')!.status, 'fail');
});

test('doctor: a config that cannot be read is reported with its path', async () => {
  const checks = await runChecks(input({ config: undefined, configError: 'Unexpected token } in JSON' }), {}, deps());
  assert.match(byId(checks, 'config')!.detail!, /config\.json: Unexpected token/);
  assert.equal(exitCode(checks), 1);
});

test('doctor: a missing API key fails without calling the model', async () => {
  let called = false;
  const checks = await runChecks(
    input({ config: { models: { reasoning: model({ apiKey: '', endpoint: 'https://api.groq.com/openai/v1/chat/completions' }) } } as unknown as JivaConfig }),
    {},
    deps({ testModel: async () => { called = true; return { success: true }; } }),
  );
  assert.equal(byId(checks, 'reasoning')!.status, 'fail');
  assert.match(byId(checks, 'reasoning')!.detail!, /no API key/);
  assert.equal(called, false);
});

test('doctor: Google ADC counts as a credential', async () => {
  const checks = await runChecks(
    input({ config: { models: { reasoning: model({ apiKey: '', useGoogleADC: true }) } } as unknown as JivaConfig }),
    {},
    deps(),
  );
  assert.equal(byId(checks, 'reasoning')!.status, 'ok');
});

test('doctor: a failing model call fails, and the key is not echoed', async () => {
  const checks = await runChecks(input(), {}, deps({
    testModel: async () => ({ success: false, error: 'HTTP 401: bad key sk-secret-123456' }),
  }));
  const c = byId(checks, 'reasoning')!;
  assert.equal(c.status, 'fail');
  assert.match(c.detail!, /HTTP 401/);
  assert.ok(!c.detail!.includes('sk-secret-123456'));
});

test('doctor: --offline never calls the model', async () => {
  let called = false;
  const checks = await runChecks(input(), { offline: true }, deps({ testModel: async () => { called = true; return { success: true }; } }));
  assert.equal(called, false);
  assert.match(byId(checks, 'reasoning')!.detail!, /not tested/);
});

test('doctor: an optional model that fails is a warning, not a failure', async () => {
  const cfg = { models: { reasoning: model(), multimodal: model({ type: 'multimodal' }) } } as unknown as JivaConfig;
  const checks = await runChecks(input({ config: cfg }), {}, deps({
    testModel: async (_m, role) => role === 'multimodal' ? { success: false, error: 'timeout' } : { success: true, latency: 5 },
  }));
  assert.equal(byId(checks, 'multimodal')!.status, 'warn');
  assert.equal(exitCode(checks), 0);
});

test('doctor: an enabled stdio MCP server whose command is missing fails; a disabled one is fine', async () => {
  const cfg = { models: { reasoning: model() }, mcpServers: {
    gone: { command: 'nope', enabled: true },
    off: { command: 'nope', enabled: false },
  } } as unknown as JivaConfig;
  const checks = await runChecks(input({ config: cfg }), {}, deps({ which: async () => null }));
  assert.equal(byId(checks, 'mcp:gone')!.status, 'fail');
  assert.match(byId(checks, 'mcp:gone')!.detail!, /"nope" not found on PATH/);
  assert.equal(byId(checks, 'mcp:off')!.status, 'ok');
});

test('doctor: --connect counts tools, and reports a failed start without leaking env values', async () => {
  const cfg = { models: { reasoning: model() }, mcpServers: {
    good: { command: 'npx', enabled: true },
    bad: { command: 'npx', env: { TOKEN: 'tok-abcdef' }, enabled: true },
  } } as unknown as JivaConfig;
  const checks = await runChecks(input({ config: cfg }), { connect: true }, deps({
    connectMcp: async (name) => {
      if (name === 'bad') throw new Error('spawn failed with TOKEN=tok-abcdef');
      return { tools: 1 };
    },
  }));
  assert.equal(byId(checks, 'mcp:good')!.detail, 'connected, 1 tool');
  assert.equal(byId(checks, 'mcp:bad')!.status, 'fail');
  assert.ok(!byId(checks, 'mcp:bad')!.detail!.includes('tok-abcdef'));
});

test('doctor: without --connect nothing is started', async () => {
  let started = false;
  const cfg = { models: { reasoning: model() }, mcpServers: { a: { command: 'npx', enabled: true }, b: { url: 'https://x.example/mcp', enabled: true } } } as unknown as JivaConfig;
  const checks = await runChecks(input({ config: cfg }), {}, deps({ connectMcp: async () => { started = true; return { tools: 0 }; } }));
  assert.equal(started, false);
  assert.match(byId(checks, 'mcp:a')!.detail!, /not started/);
  assert.match(byId(checks, 'mcp:b')!.detail!, /not connected/);
});

test('doctor: an unwritable workspace warns', async () => {
  const checks = await runChecks(input(), {}, deps({ isWritable: () => false }));
  assert.equal(byId(checks, 'workspace')!.status, 'warn');
  assert.equal(exitCode(checks), 0);
});

test('doctor: formatChecks shows hints only for problems and ends with a summary', async () => {
  const checks = await runChecks(input({ configExists: false, config: { models: {} } as unknown as JivaConfig }), {}, deps());
  const text = formatChecks(checks, plain);
  assert.match(text, /✗ Config file/);
  assert.match(text, /Run `jiva setup`\./);
  assert.match(text, /2 problems found\./);
  const healthy = formatChecks(await runChecks(input(), {}, deps()), plain);
  assert.match(healthy, /All checks passed\./);
});

test('redact and nodeMajor', () => {
  assert.equal(redact('a sk-123456 b sk-123456', ['sk-123456']), 'a *** b ***');
  assert.equal(redact('abc', ['ab']), 'abc'); // too short to be a secret
  assert.equal(nodeMajor('v22.24.0'), 22);
});

test('whichOnPath finds an executable on PATH and returns null otherwise', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jiva-which-'));
  const name = process.platform === 'win32' ? 'tool.cmd' : 'tool';
  fs.writeFileSync(path.join(dir, name), '#!/bin/sh\n', { mode: 0o755 });
  const env = { PATH: dir, PATHEXT: '.CMD' } as NodeJS.ProcessEnv;
  assert.ok(await whichOnPath('tool', env));
  assert.equal(await whichOnPath('missing-tool', env), null);
});
