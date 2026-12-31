import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { Command } from 'commander';
import {
  addDefaultMcpServers,
  addSessionOptions,
  conversationChoices,
  pickSavedConversation,
  resolveAddDirs,
  CliUsageError,
  findLatestConversation,
  findSavedConversation,
  resumeCommand,
  resumeIdCandidates,
  withReasoningModel,
} from './session.js';
import { LocalStorageProvider } from '../../storage/local-provider.js';
import type { IAgent } from '../../core/agent-interface.js';

const UUID = '0156261b-f862-4c72-8f89-64e05c21f7a6';
const ID = `conv-${UUID}`;

test('--resume takes the id, its file name, a path to the file, or the bare uuid', () => {
  assert.deepEqual(resumeIdCandidates(ID), [ID]);
  assert.deepEqual(resumeIdCandidates(`${ID}.json`), [ID]);
  assert.deepEqual(resumeIdCandidates(`  ${ID}.JSON `), [ID]);
  assert.deepEqual(resumeIdCandidates(`/home/a/.jiva/conversations/${ID}.json`), [ID]);
  assert.deepEqual(resumeIdCandidates(UUID), [UUID, ID]);
  assert.deepEqual(resumeIdCandidates(`${UUID}.json`), [UUID, ID]);
});

test('--resume rejects what cannot be a conversation id', () => {
  for (const bad of ['', '   ', 'two words', '.json', '-x']) {
    assert.throws(() => resumeIdCandidates(bad), CliUsageError, bad);
  }
});

test('findSavedConversation finds a stored conversation however it is named, and explains a miss', async () => {
  const base = mkdtempSync(join(tmpdir(), 'jiva-resume-'));
  try {
    const storage = new LocalStorageProvider({ basePath: base });
    await storage.initialize();
    await storage.saveConversation({
      metadata: { id: ID, title: 'Earlier work', created: '2026-12-01T00:00:00Z', updated: '2026-12-01T00:00:00Z', messageCount: 2, type: 'code', workspace: '/tmp' },
      messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }],
    });

    for (const arg of [ID, `${ID}.json`, UUID, `${UUID}.json`, join(base, 'conversations', `${ID}.json`)]) {
      const saved = await findSavedConversation(storage, arg);
      assert.equal(saved.metadata.id, ID, arg);
      assert.equal(saved.messages.length, 2);
    }

    await assert.rejects(findSavedConversation(storage, 'conv-missing'), (e: unknown) =>
      e instanceof CliUsageError && /No saved conversation "conv-missing"/.test(e.message),
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('--continue picks the newest conversation saved for the workspace, and explains when there is none', async () => {
  const base = mkdtempSync(join(tmpdir(), 'jiva-continue-'));
  try {
    const storage = new LocalStorageProvider({ basePath: base });
    await storage.initialize();
    const save = (id: string, updated: string, workspace?: string) => storage.saveConversation({
      metadata: { id, title: id, created: updated, updated, messageCount: 1, type: 'chat', workspace },
      messages: [{ role: 'user', content: 'hi' }],
    });
    await save('conv-old', '2026-12-01T00:00:00Z', '/work/a');
    await save('conv-new', '2026-12-03T00:00:00Z', '/work/a/');
    await save('conv-other', '2026-12-05T00:00:00Z', '/work/b');
    await save('conv-none', '2026-12-06T00:00:00Z');

    assert.equal((await findLatestConversation(storage, '/work/a')).metadata.id, 'conv-new');
    assert.equal((await findLatestConversation(storage, '/work/b')).metadata.id, 'conv-other');
    await assert.rejects(findLatestConversation(storage, '/work/c'), (e: unknown) =>
      e instanceof CliUsageError && /No saved conversation for .*work.c to continue/.test(e.message),
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('--model swaps the reasoning model, keeps its endpoint and key, and drops a price meant for the old one', () => {
  const models = {
    reasoning: { endpoint: 'https://x/v1', apiKey: 'k', defaultModel: 'old', model: 'old', pricing: { input: 1, output: 2 } },
    toolCalling: { endpoint: 'https://y/v1', defaultModel: 'tool' },
  };
  const swapped = withReasoningModel(models, ' new-model ');
  assert.deepEqual(swapped.reasoning, { endpoint: 'https://x/v1', apiKey: 'k', defaultModel: 'new-model', model: 'new-model' });
  assert.equal(swapped.toolCalling, models.toolCalling);
  assert.equal(models.reasoning.model, 'old', 'the loaded config is not changed');
  assert.equal(withReasoningModel(models, undefined), models);
  assert.throws(() => withReasoningModel(models, '  '), CliUsageError);
  assert.deepEqual(withReasoningModel({}, 'm'), {});
});

function agentWithConversation(id: string | null): IAgent {
  return { getConversationManager: () => ({ getCurrentConversationId: () => id }) } as unknown as IAgent;
}

// The expected strings are POSIX paths and POSIX shell quoting; Windows paths resolve to drive letters.
test('resumeCommand names the current conversation, and repeats --config as an absolute, quoted path', { skip: process.platform === 'win32' }, () => {
  assert.equal(resumeCommand(agentWithConversation(ID)), `jiva chat --resume ${ID}`);
  assert.equal(resumeCommand(agentWithConversation(ID), {}, 'run'), `jiva run --resume ${ID} "<next prompt>"`);
  assert.equal(resumeCommand(agentWithConversation(ID), { readOnly: true }), `jiva chat --resume ${ID} --read-only`);
  assert.equal(
    resumeCommand(agentWithConversation(ID), { config: "/tmp/it's configs/jiva.json" }),
    `jiva chat --resume ${ID} --config '/tmp/it'\\''s configs/jiva.json'`,
  );
  assert.equal(
    resumeCommand(agentWithConversation(ID), { config: '/tmp/jiva.json' }),
    `jiva chat --resume ${ID} --config /tmp/jiva.json`,
  );
});

test('resumeCommand says nothing when no conversation has been saved', () => {
  assert.equal(resumeCommand(agentWithConversation(null)), null);
  assert.equal(resumeCommand({ getConversationManager: () => null } as unknown as IAgent), null);
});

test('chat and run parse the same session options', () => {
  const argv = ['--resume', ID, '--continue', '--model', 'm1', '-c', 'cfg.json', '-w', '/tmp', '--max-iterations', '7', '--code', '--no-lsp',
    '--add-dir', '/data/a', '--add-dir', '/data/b', '--mcp', 'browser', '--plan', '--harness', 'evaluator', '--max-tool-calls', '9', '--condensing-threshold', '12', '--quiet', '--debug'];
  const expected = {
    resume: ID, continue: true, model: 'm1', config: 'cfg.json', workspace: '/tmp', maxIterations: 7, code: true, lsp: false,
    addDir: ['/data/a', '/data/b'], mcp: 'browser', quiet: true, plan: true, harness: 'evaluator', maxToolCalls: 9, condensingThreshold: 12, debug: true,
  };

  const chat = addSessionOptions(new Command('chat').exitOverride());
  chat.parse(argv, { from: 'user' });
  assert.deepEqual(chat.opts(), expected);

  const run = addSessionOptions(new Command('run').argument('<prompt>').exitOverride());
  run.parse(['do it', ...argv], { from: 'user' });
  assert.deepEqual(run.opts(), expected);
  assert.deepEqual(run.args, ['do it']);
});

test('--add-dir: resolves against the base, drops repeats, and accepts none', () => {
  const base = mkdtempSync(join(tmpdir(), 'jiva-adddir-'));
  try {
    mkdirSync(join(base, 'a'));
    mkdirSync(join(base, 'b'));
    assert.deepEqual(resolveAddDirs(undefined, base), []);
    assert.deepEqual(resolveAddDirs(['a', join(base, 'b'), './a'], base), [join(base, 'a'), join(base, 'b')]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('--add-dir: a missing path, a file and the filesystem root are refused with a one-line message', () => {
  const base = mkdtempSync(join(tmpdir(), 'jiva-adddir-'));
  try {
    writeFileSync(join(base, 'f.txt'), 'x');
    assert.throws(() => resolveAddDirs(['nope'], base), (e: unknown) => e instanceof CliUsageError && /--add-dir nope: no such directory/.test(e.message));
    assert.throws(() => resolveAddDirs(['f.txt'], base), (e: unknown) => e instanceof CliUsageError && /not a directory/.test(e.message));
    assert.throws(() => resolveAddDirs([parse(base).root], base), (e: unknown) => e instanceof CliUsageError && /filesystem root is not allowed/.test(e.message));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('--add-dir: the extra directories reach the filesystem server, after the user folder and the workspace', () => {
  const servers: Record<string, any> = {};
  addDefaultMcpServers(servers, '/work/proj', ['/data/a', '/data/b']);
  const args: string[] = servers.filesystem.args;
  assert.equal(args[0], '-y');
  assert.match(args[1], /^@modelcontextprotocol\/server-filesystem@2$/);
  assert.deepEqual(args.slice(-3), ['/work/proj', '/data/a', '/data/b']);

  const again: Record<string, any> = { filesystem: { command: 'npx', args: ['old'], enabled: true } };
  addDefaultMcpServers(again, '/work/proj', ['/data/a']);
  assert.ok(again.filesystem.args.includes('/data/a'));
});

test('--resume without an id offers this folder first, and resumes the one picked', async () => {
  const base = mkdtempSync(join(tmpdir(), 'jiva-pick-'));
  try {
    const storage = new LocalStorageProvider({ basePath: base });
    await storage.initialize();
    await assert.rejects(pickSavedConversation(storage, '/work/a', async () => assert.fail('nothing to ask about')), /No saved conversations/);

    const save = (id: string, day: string, workspace: string, title: string, type: 'chat' | 'code') =>
      storage.saveConversation({
        metadata: { id, title, created: `2026-12-${day}T00:00:00Z`, updated: `2026-12-${day}T00:00:00Z`, messageCount: 2, type, workspace },
        messages: [{ role: 'user', content: 'hi' }],
      });
    await save('conv-here-old', '01', '/work/a', 'Older here', 'chat');
    await save('conv-elsewhere', '03', '/work/b', 'Else\u001b[2Jwhere\nsecond line', 'code');
    await save('conv-here-new', '02', '/work/a', 'x'.repeat(80), 'chat');

    const choices = await conversationChoices(storage, '/work/a');
    assert.deepEqual(choices.map((c) => c.value), ['conv-here-new', 'conv-here-old', 'conv-elsewhere']);
    assert.match(choices[0].name, /^x{49}… \(/);
    assert.doesNotMatch(choices[1].name, / in /);
    assert.match(choices[2].name, /^Else \[2Jwhere second line \[code\] \(.*, 2 messages\) in /);

    const picked = await pickSavedConversation(storage, '/work/a', async (offered) => {
      assert.equal(offered.at(-1)?.name, 'Cancel');
      return offered[2].value;
    });
    assert.equal(picked.metadata.id, 'conv-elsewhere');
    await assert.rejects(pickSavedConversation(storage, '/work/a', async () => ''), /No conversation picked/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('--resume parses with and without an id', () => {
  const parse = (args: string[]) => addSessionOptions(new Command()).exitOverride().parse(args, { from: 'user' }).opts();
  assert.equal(parse(['--resume']).resume, true);
  assert.equal(parse(['--resume', '--quiet']).resume, true);
  assert.equal(parse(['--resume', ID]).resume, ID);
});
