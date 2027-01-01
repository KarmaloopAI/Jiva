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
 * line that had no newline. A terminal with bracketed paste also says where a
 * paste starts and ends ('paste-start', 'paste-end'), so no timing is needed.
 */
export function readMessage(input: EventEmitter, { paste, onHold }: ReadMessageOptions): Promise<string | null> {
  return new Promise(resolve => {
    const lines: string[] = [];
    let burst = 0;
    let holding = false;
    let pasting = false;
    let pasted = 0;
    let timer: NodeJS.Timeout | undefined;

    const done = (message: string | null) => {
      clearTimeout(timer);
      input.removeListener('line', onLine);
      input.removeListener('close', onClose);
      input.removeListener('paste-start', onPasteStart);
      input.removeListener('paste-end', onPasteEnd);
      resolve(message);
    };
    const onClose = () => done(null);
    const hold = () => {
      holding = true;
      onHold(() => done(''));
    };
    const settle = () => {
      const count = burst;
      burst = 0;
      if (count > 1) {
        hold();
        return;
      }
      if (holding && !lines[lines.length - 1]) lines.pop();
      done(lines.join('\n'));
    };
    const onLine = (line: string) => {
      if (!paste) return done(line);
      lines.push(line);
      if (pasting) {
        pasted++;
        return;
      }
      burst++;
      clearTimeout(timer);
      timer = setTimeout(settle, PASTE_GAP_MS);
    };

    const onPasteStart = () => {
      pasting = true;
      pasted = 0;
    };
    const onPasteEnd = () => {
      pasting = false;
      if (pasted) hold();
    };

    input.on('line', onLine);
    input.on('close', onClose);
    input.on('paste-start', onPasteStart);
    input.on('paste-end', onPasteEnd);
  });
}
