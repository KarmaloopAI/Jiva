import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { ChatInput } from './chat-input.js';
import { PASTE_GAP_MS, readMessage } from './input.js';

function terminal({ isTTY = true, columns = 80, term = 'xterm' } = {}) {
  const raw: boolean[] = [];
  const stdin = Object.assign(new PassThrough(), { isTTY, setRawMode: (on: boolean) => { raw.push(on); } });
  let written = '';
  const stdout = Object.assign(new PassThrough(), { isTTY, columns });
  stdout.on('data', chunk => { written += chunk; });
  const input = new ChatInput(stdin, stdout, term);
  const isRaw = () => raw[raw.length - 1] ?? false;
  const type = async (keys: string) => {
    stdin.write(keys);
    await sleep(PASTE_GAP_MS * 3);
  };
  return { input, stdin, type, isRaw, written: () => written };
}

/** One message, read the way the chat loop does it. */
function ask(input: ChatInput, onHold: (drop: () => void) => void = () => {}) {
  input.prompt('You: ');
  return readMessage(input, { paste: true, onHold }).then(message => {
    input.release();
    if (message !== null) input.addHistory(message);
    return message;
  });
}

test('a line can be edited, and the terminal is raw only while it is typed', async () => {
  const t = terminal();
  assert.equal(t.isRaw(), false);
  const message = ask(t.input);
  assert.equal(t.isRaw(), true);
  await t.type('helo\x1b[Dl\r');
  assert.equal(await message, 'hello');
  assert.equal(t.isRaw(), false);
  assert.match(t.written(), /\x1b\[\?2004h[\s\S]*\x1b\[\?2004l/);
  t.input.close();
});

test('the up arrow brings back an earlier message', async () => {
  const t = terminal();
  const first = ask(t.input);
  await t.type('hello\r');
  await first;
  const second = ask(t.input);
  await t.type('\x1b[A again\r');
  assert.equal(await second, 'hello again');
  t.input.close();
});

test('a bracketed paste without a final newline waits for Enter and is sent whole', async () => {
  const t = terminal();
  let holds = 0;
  let sent: string | null | undefined;
  const message = ask(t.input, () => { holds++; }).then(m => (sent = m));
  await t.type('\x1b[200~one\rtwo\x1b[201~');
  assert.equal(holds, 1);
  assert.equal(sent, undefined);
  await t.type(' and a half\r');
  assert.equal(await message, 'one\ntwo and a half');
  t.input.close();
});

test('a pasted line with a newline is not sent by itself', async () => {
  const t = terminal();
  const message = ask(t.input);
  await t.type('\x1b[200~ls -la\r\x1b[201~');
  await t.type('\r');
  assert.equal(await message, 'ls -la');
  t.input.close();
});

test('Ctrl+C is reported, empties the line, and a second one finds nothing to empty', async () => {
  const t = terminal();
  const cleared: boolean[] = [];
  t.input.on('interrupt', () => cleared.push(t.input.clearLine()));
  const message = ask(t.input);
  await t.type('oops\x03');
  await t.type('\x03');
  await t.type('fine\r');
  assert.deepEqual(cleared, [true, false]);
  assert.equal(await message, 'fine');
  t.input.close();
});

test('Ctrl+D on an empty line ends input and restores the terminal', async () => {
  const t = terminal();
  const message = ask(t.input);
  await t.type('\x04');
  assert.equal(await message, null);
  assert.equal(t.isRaw(), false);
});

test('close ends input once, whichever mode it is in', () => {
  for (const editing of [true, false]) {
    const t = terminal();
    let closes = 0;
    t.input.on('close', () => closes++);
    if (editing) t.input.prompt('You: ');
    t.input.close();
    t.input.close();
    assert.equal(closes, 1);
    assert.equal(t.isRaw(), false);
  }
});

test('without a terminal that can redraw, the terminal is left alone', async () => {
  for (const options of [{ isTTY: false }, { columns: 0 }, { term: 'dumb' }]) {
    const t = terminal(options);
    assert.equal(t.input.canEdit, false);
    const message = ask(t.input);
    await t.type('plain\n');
    assert.equal(await message, 'plain');
    assert.equal(t.isRaw(), false);
    assert.doesNotMatch(t.written(), /\x1b\[\?2004/);
    t.input.close();
  }
});
