import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import {
  addSessionOptions,
  CliUsageError,
  findLatestConversation,
  findSavedConversation,
  resumeCommand,
  resumeIdCandidates,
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

function agentWithConversation(id: string | null): IAgent {
  return { getConversationManager: () => ({ getCurrentConversationId: () => id }) } as unknown as IAgent;
}

test('resumeCommand names the current conversation, and repeats --config as an absolute, quoted path', () => {
  assert.equal(resumeCommand(agentWithConversation(ID)), `jiva chat --resume ${ID}`);
  assert.equal(resumeCommand(agentWithConversation(ID), {}, 'run'), `jiva run --resume ${ID} "<next prompt>"`);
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
  const argv = ['--resume', ID, '--continue', '-c', 'cfg.json', '-w', '/tmp', '--max-iterations', '7', '--code', '--no-lsp',
    '--mcp', 'browser', '--plan', '--harness', 'evaluator', '--max-tool-calls', '9', '--condensing-threshold', '12', '--debug'];
  const expected = {
    resume: ID, continue: true, config: 'cfg.json', workspace: '/tmp', maxIterations: 7, code: true, lsp: false,
    mcp: 'browser', plan: true, harness: 'evaluator', maxToolCalls: 9, condensingThreshold: 12, debug: true,
  };

  const chat = addSessionOptions(new Command('chat').exitOverride());
  chat.parse(argv, { from: 'user' });
  assert.deepEqual(chat.opts(), expected);

  const run = addSessionOptions(new Command('run').argument('<prompt>').exitOverride());
  run.parse(['do it', ...argv], { from: 'user' });
  assert.deepEqual(run.opts(), expected);
  assert.deepEqual(run.args, ['do it']);
});
