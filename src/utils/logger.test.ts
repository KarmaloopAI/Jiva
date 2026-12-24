import { test } from 'node:test';
import assert from 'node:assert/strict';
import { logger } from './logger.js';

test('warnings and errors go to stderr, progress to stdout', () => {
  const { log, error } = console;
  let out = '';
  let err = '';
  console.log = (line: unknown) => { out += `${line}\n`; };
  console.error = (line: unknown) => { err += `${line}\n`; };
  try {
    logger.info('progress');
    logger.warn('careful');
    logger.error('broken');
  } finally {
    console.log = log;
    console.error = error;
  }
  assert.match(out, /progress/);
  assert.doesNotMatch(out, /careful|broken/);
  assert.match(err, /careful/);
  assert.match(err, /broken/);
});
