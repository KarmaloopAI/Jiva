/**
 * Skill packaging must keep working, and the archiver dependency chain must
 * not resolve glob or minimatch into the ranges Dependabot still flags
 * (glob 9.0.0–15.0.13 and minimatch 7.0.0–11.0.7, via archiver-utils).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import unzipper from 'unzipper';
import { packageSkill } from './skill-packager.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function compareVersions(left: string, right: string): number {
  const a = left.split('.').map((part) => Number.parseInt(part, 10));
  const b = right.split('.').map((part) => Number.parseInt(part, 10));
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function inInclusiveRange(version: string, min: string, max: string): boolean {
  return compareVersions(version, min) >= 0 && compareVersions(version, max) <= 0;
}

test('lockfile keeps glob and minimatch out of the known vulnerable ranges', () => {
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8')) as {
    packages?: Record<string, { version?: string }>;
  };
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
    overrides?: { glob?: string };
  };
  const globOverride = pkg.overrides?.glob ?? '';
  const overrideMatch = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(globOverride);
  assert.ok(
    overrideMatch,
    `glob override must be a caret range at or above 15.0.14, got ${globOverride}`
  );
  const [, major, minor, patch] = overrideMatch.map(Number);
  assert.ok(
    major > 15 || (major === 15 && (minor > 0 || patch >= 14)),
    `glob override ${globOverride} still allows a vulnerable glob`
  );

  const vulnerable: string[] = [];
  for (const [pkgPath, meta] of Object.entries(lock.packages ?? {})) {
    const name = pkgPath.split('node_modules/').pop();
    const version = meta?.version;
    if (!version) continue;
    if (name === 'glob' && inInclusiveRange(version, '9.0.0', '15.0.13')) {
      vulnerable.push(`${pkgPath}@${version}`);
    }
    if (name === 'minimatch' && inInclusiveRange(version, '7.0.0', '11.0.7')) {
      vulnerable.push(`${pkgPath}@${version}`);
    }
  }
  assert.deepEqual(vulnerable, []);
});

test('packageSkill writes a zip with the skill prefix and skips ignored files', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'jiva-skill-pack-'));
  const skillDir = path.join(work, 'demo-skill');
  fs.mkdirSync(path.join(skillDir, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(skillDir, 'node_modules', 'left-pad'), { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    '---\nname: demo-skill\ndescription: Packaging regression fixture.\n---\n\n# Demo\n'
  );
  fs.writeFileSync(path.join(skillDir, 'scripts', 'example.sh'), 'echo demo\n');
  fs.writeFileSync(path.join(skillDir, '.env'), 'SECRET=1\n');
  fs.writeFileSync(path.join(skillDir, 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1;\n');

  const zipPath = path.join(work, 'demo-skill.skill');
  const packaged = await packageSkill(skillDir, zipPath);
  assert.equal(packaged, zipPath);

  const directory = await unzipper.Open.file(zipPath);
  const names = directory.files.map((entry) => entry.path).sort();
  assert.ok(names.some((name) => name === 'demo-skill/SKILL.md' || name === 'demo-skill/SKILL.md/'));
  assert.ok(names.includes('demo-skill/scripts/example.sh'));
  assert.equal(names.some((name) => name.includes('.env') || name.includes('node_modules')), false);

  fs.rmSync(work, { recursive: true, force: true });
});
