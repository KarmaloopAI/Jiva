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

test('a tool call is logged, or handed to the listener when the log is off', () => {
  const { log } = console;
  let out = '';
  const heard: string[] = [];
  console.log = (line: unknown) => { out += `${line}\n`; };
  logger.setToolListener(name => heard.push(name));
  try {
    logger.tool('logged line', 'first', {});
    logger.setQuiet(true);
    logger.tool('hidden line', 'second', {});
  } finally {
    logger.setQuiet(false);
    logger.setToolListener(null);
    console.log = log;
  }
  assert.match(out, /logged line/);
  assert.doesNotMatch(out, /hidden line/);
  assert.deepEqual(heard, ['second']);
});

test('with the log off, chat prints warnings and errors itself, without timestamps', () => {
  const { error } = console;
  const lines: string[] = [];
  console.error = (line: unknown) => { lines.push(String(line)); };
  logger.setQuiet(true);
  logger.setProblemPrinter(print => { lines.push('(pause)'); print(); lines.push('(resume)'); });
  try {
    logger.warn('careful');
    logger.error('broken', new Error('why'));
  } finally {
    logger.setProblemPrinter(null);
    logger.setQuiet(false);
    console.error = error;
  }
  const time = /\d{4}-\d{2}-\d{2}T/;
  assert.equal(lines.filter(line => line === '(pause)').length, 3);
  assert.equal(lines.filter(line => time.test(line)).length, 0);
  assert.match(lines[1], /careful/);
  assert.match(lines[4], /broken/);
  assert.match(lines[7], /why/);
});
