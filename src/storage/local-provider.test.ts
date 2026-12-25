import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalStorageProvider } from './local-provider.js';

async function withConfig(content: string, check: (scoped: LocalStorageProvider, read: () => string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'jiva-config-'));
  try {
    const file = join(dir, 'config.json');
    writeFileSync(file, content);
    const provider = new LocalStorageProvider({ basePath: dir });
    await provider.initialize();
    const scoped = provider.createSessionScoped({ tenantId: 't', sessionId: 's' });
    await check(scoped, () => readFileSync(file, 'utf8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a session changing one setting keeps the rest of config.json', async () => {
  const stored = { models: { reasoning: { apiKey: 'mine' } }, mcpServers: { a: { command: 'x' } } };
  await withConfig(JSON.stringify(stored), async (scoped, read) => {
    await scoped.setConfig('personas', { activePersona: 'p' });
    assert.deepEqual(JSON.parse(read()), { ...stored, personas: { activePersona: 'p' } });
  });
});

test('a config.json that cannot be parsed is not overwritten', async () => {
  await withConfig('{"models": ', async (scoped, read) => {
    await assert.rejects(scoped.setConfig('personas', { activePersona: 'p' }), SyntaxError);
    assert.equal(read(), '{"models": ');
  });
});
