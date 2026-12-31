import type { EventEmitter } from 'node:events';

/** Lines closer together than this were pasted: nobody types two that fast. */
export const PASTE_GAP_MS = 50;

export interface ReadMessageOptions {
  /** True on a terminal. Piped input is read a line at a time. */
  paste: boolean;
  /** A paste is waiting for Enter; `drop` throws it away. */
  onHold: (drop: () => void) => void;
}

/**
 * The next message from readline, or null when input ends.
 *
 * A pasted block arrives as several 'line' events at once, and is held until a
 * line arrives on its own: that is the Enter, which also delivers a last pasted
 * line that had no newline.
 */
export function readMessage(input: EventEmitter, { paste, onHold }: ReadMessageOptions): Promise<string | null> {
  return new Promise(resolve => {
    const lines: string[] = [];
    let burst = 0;
    let holding = false;
    let timer: NodeJS.Timeout | undefined;

    const done = (message: string | null) => {
      clearTimeout(timer);
      input.removeListener('line', onLine);
      input.removeListener('close', onClose);
      resolve(message);
    };
    const onClose = () => done(null);
    const settle = () => {
      const count = burst;
      burst = 0;
      if (count > 1) {
        holding = true;
        onHold(() => done(''));
        return;
      }
      if (holding && !lines[lines.length - 1]) lines.pop();
      done(lines.join('\n'));
    };
    const onLine = (line: string) => {
      if (!paste) return done(line);
      lines.push(line);
      burst++;
      clearTimeout(timer);
      timer = setTimeout(settle, PASTE_GAP_MS);
    };

    input.on('line', onLine);
    input.on('close', onClose);
  });
}
