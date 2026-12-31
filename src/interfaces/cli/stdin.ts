/**
 * Input piped into `jiva run`, as in `git diff | jiva run "review this"`.
 */
import { fstatSync } from 'node:fs';
import { isatty } from 'node:tty';
import type { Readable } from 'node:stream';
import { CliUsageError } from './session.js';

export const MAX_STDIN_BYTES = 500 * 1024;

export type StdinKind = 'file' | 'pipe' | 'socket' | 'none';

/** What stdin is connected to. A terminal and /dev/null are 'none'. */
export function stdinKind(fd = 0): StdinKind {
  if (isatty(fd)) return 'none';
  try {
    const stat = fstatSync(fd);
    if (stat.isFile()) return 'file';
    if (stat.isFIFO()) return 'pipe';
    if (stat.isSocket()) return 'socket';
  } catch {
    // stdin is closed
  }
  return 'none';
}

/**
 * How long to wait for the first byte. A program that spawns Jiva may leave a
 * pipe or socket open and never write to it. A shell pipeline can be quiet for a
 * while (a slow command), so a pipe gets longer than a socket.
 */
export function firstByteTimeoutMs(kind: StdinKind): number | undefined {
  if (kind === 'pipe') return 30_000;
  if (kind === 'socket') return 3_000;
  return undefined;
}

export interface ReadOptions {
  firstByteMs?: number;
  noticeMs?: number;
  maxBytes?: number;
  warn: (message: string) => void;
}

/** Read the stream to its end. Returns '' when nothing was sent. */
export function readPipedInput(stream: Readable, options: ReadOptions): Promise<string> {
  const { firstByteMs, noticeMs = 3_000, maxBytes = MAX_STDIN_BYTES, warn } = options;
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const timers: NodeJS.Timeout[] = [];
    const clearTimers = () => timers.splice(0).forEach(clearTimeout);
    const finish = (error?: Error) => {
      clearTimers();
      stream.removeAllListeners('data').removeAllListeners('end');
      if (error) {
        stream.destroy();
        reject(error);
      } else {
        resolve(Buffer.concat(chunks).toString('utf8'));
      }
    };

    if (firstByteMs !== undefined) {
      if (noticeMs < firstByteMs) {
        timers.push(setTimeout(() => warn('Waiting for input on stdin (add </dev/null to run without it)...'), noticeMs));
      }
      timers.push(setTimeout(() => {
        warn(`Nothing arrived on stdin in ${Math.round(firstByteMs / 1000)}s; running without it.`);
        finish();
        stream.destroy();
      }, firstByteMs));
    }

    stream.on('data', (chunk: Buffer | string) => {
      clearTimers();
      const buffer = Buffer.from(chunk);
      size += buffer.length;
      if (size > maxBytes) {
        finish(new CliUsageError(
          `Piped input is larger than ${Math.round(maxBytes / 1024)} KB. Save it to a file in the workspace and ask Jiva to read it.`,
        ));
        return;
      }
      chunks.push(buffer);
    });
    stream.on('end', () => finish());
    stream.on('error', (error) => finish(error));
  });
}

/** The message sent to the model: the prompt, then the piped input. */
export function promptWithInput(prompt: string | undefined, input: string): string {
  const request = prompt?.trim() ? prompt : '';
  if (!input.trim()) {
    if (!request) throw new CliUsageError('Nothing to run. Pass a prompt: jiva run "<prompt>"');
    return request;
  }
  if (!request) return input;
  return `${request}\n\nInput piped on stdin:\n<stdin>\n${input.replace(/\n$/, '')}\n</stdin>`;
}
