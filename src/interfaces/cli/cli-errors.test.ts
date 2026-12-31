import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const CLI = fileURLToPath(new URL('./index.ts', import.meta.url));
const TSX = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

/** Run the CLI in an empty home and working directory. */
async function jiva(args: (dir: string) => string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'jiva-cli-'));
  try {
    const child = spawn(process.execPath, ['--import', TSX, CLI, ...args(dir)], {
      cwd: dir,
      env: { ...process.env, HOME: dir, USERPROFILE: dir },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60_000,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const status = await new Promise<number | null>((done) => child.on('close', done));
    return { status, stdout, stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function configFile(dir: string, text: string): string {
  const path = join(dir, 'config.json');
  writeFileSync(path, text);
  return path;
}

// Port 1: nothing listens there, so the connection is refused.
const unreachable = JSON.stringify({
  models: {
    reasoning: { name: 'reasoning', endpoint: 'http://127.0.0.1:1/v1/chat/completions', apiKey: 'k', defaultModel: 'm', type: 'reasoning' },
  },
});

test('run --output-format json reports a model that cannot be reached as JSON', async () => {
  const run = await jiva((dir) => ['run', 'hi', '--output-format', 'json', '--config', configFile(dir, unreachable)]);
  assert.equal(run.status, 1, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.equal(result.ok, false);
  assert.match(result.error, /^Reasoning model connection failed: /);
});

test('a --config file that is missing or not JSON is one line, without its contents', async () => {
  const missing = await jiva((dir) => ['run', 'hi', '--config', join(dir, 'none.json')]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Cannot read the --config file .*none\.json: no such file\./);
  assert.doesNotMatch(missing.stderr, /\n\s+at /);

  const broken = await jiva((dir) => ['run', 'hi', '--config', configFile(dir, '{"apiKey": sk-secret}')]);
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /is not valid JSON/);
  assert.doesNotMatch(broken.stdout + broken.stderr, /sk-secret/);
});

test('--max-iterations refuses what is not a whole number from 1', async () => {
  for (const value of ['abc', '0', '2.5']) {
    const run = await jiva(() => ['run', 'hi', '--max-iterations', value]);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /Give a whole number, 1 or more\./);
  }
});

/** A model that passes the startup check and then rejects the key. */
async function expiringModel(run: (config: string) => Promise<void>): Promise<void> {
  let requests = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const first = ++requests === 1;
      res.writeHead(first ? 200 : 401, { 'content-type': 'application/json' });
      res.end(JSON.stringify(first
        ? { choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }
        : { error: { message: 'Key expired' } }));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  try {
    await run(unreachable.replace(':1/', `:${port}/`));
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

test('a model that fails during a --code run is a failed run, not an answer', async () => {
  await expiringModel(async (config) => {
    const run = await jiva((dir) => ['run', 'hi', '--code', '--no-lsp', '--output-format', 'json', '--config', configFile(dir, config)]);
    assert.equal(run.status, 1, run.stderr);
    const result = JSON.parse(run.stdout);
    assert.equal(result.ok, false);
    assert.equal(result.result, '');
    assert.equal(result.error, 'API error (401): Key expired');
  });
  await expiringModel(async (config) => {
    const run = await jiva((dir) => ['run', 'hi', '--code', '--no-lsp', '--config', configFile(dir, config)]);
    assert.equal(run.status, 1, run.stderr);
    assert.equal(run.stdout, '');
    assert.match(run.stderr, /API error \(401\): Key expired/);
  });
});

test('a workspace that does not exist is one line, before anything is contacted or started', async () => {
  const run = await jiva((dir) => ['run', 'hi', '-w', join(dir, 'none'), '--config', configFile(dir, unreachable)]);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Workspace directory does not exist or is not a folder: /);
  assert.doesNotMatch(run.stderr, /connection failed|\n\s+at /);
});
