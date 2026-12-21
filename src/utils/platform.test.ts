import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getDefaultFilesystemAllowedPath } from './platform.js';

function withPlatform<T>(platform: NodeJS.Platform, fn: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
}

test('default filesystem path is the user folder of each platform', () => {
  assert.equal(withPlatform('win32', getDefaultFilesystemAllowedPath), 'C:\\Users');
  assert.equal(withPlatform('darwin', getDefaultFilesystemAllowedPath), '/Users');
  assert.equal(withPlatform('linux', getDefaultFilesystemAllowedPath), '/home');
});
