import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { packageSkill, installSkillFile } from './skill-packager.js';

const files = async (dir: string) =>
  (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .sort();

test('a packaged skill installs complete, without the excluded files', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'jiva-pkg-test-'));
  try {
    const skill = path.join(root, 'sample-skill');
    const kept = ['SKILL.md', 'scripts/run.sh'];
    for (let i = 0; i < 40; i++) kept.push(`references/${i}.md`);
    const excluded = ['.env', 'node_modules/x/index.js', 'evals/e.json', 'scripts/a.pyc'];
    for (const file of [...kept, ...excluded]) {
      await mkdir(path.join(skill, path.dirname(file)), { recursive: true });
      await writeFile(
        path.join(skill, file),
        file === 'SKILL.md' ? '---\nname: sample-skill\ndescription: A sample\n---\nBody\n' : file.repeat(2000),
      );
    }

    const archive = await packageSkill(skill, path.join(root, 'sample.skill'));
    const installed = await installSkillFile(archive, 'p', path.join(root, 'persona'));

    assert.deepEqual(await files(installed), kept.sort());
    for (const file of kept) {
      assert.equal(await readFile(path.join(installed, file), 'utf-8'), await readFile(path.join(skill, file), 'utf-8'));
    }
    await assert.rejects(installSkillFile(archive, 'p', path.join(root, 'persona')), /already exists/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
