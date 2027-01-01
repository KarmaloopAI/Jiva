/**
 * Input for `jiva chat`.
 *
 * On a terminal, the message is typed into readline's editor (arrow keys,
 * history). Raw mode is on only for that: otherwise the terminal is left alone,
 * so Ctrl+C is a process SIGINT and nothing is left behind after exit.
 *
 * Events: 'line', 'close' (input ended), 'interrupt' (Ctrl+C in the editor),
 * 'paste-start' and 'paste-end'.
 */
import { EventEmitter } from 'node:events';
import * as readline from 'node:readline';

const PASTE_MODE_ON = '\x1b[?2004h';
const PASTE_MODE_OFF = '\x1b[?2004l';
const HISTORY_SIZE = 100;

type Input = NodeJS.ReadableStream & { isTTY?: boolean };
type Output = NodeJS.WritableStream & { isTTY?: boolean; columns?: number };

export class ChatInput extends EventEmitter {
  /** False for piped input and on terminals that cannot redraw a line. */
  readonly canEdit: boolean;
  private rl: readline.Interface | null = null;
  private editing = false;
  private closed = false;
  private history: string[] = [];
  private readonly restoreTerminal = () => { this.output.write(PASTE_MODE_OFF); };

  constructor(private readonly input: Input, private readonly output: Output, term = process.env.TERM) {
    super();
    this.canEdit = Boolean(input.isTTY && output.isTTY && (output.columns ?? 0) > 0 && term !== 'dumb');
    this.open(false);
  }

  /** Show the prompt and, on a terminal, start the editor. */
  prompt(text: string): void {
    if (this.closed) return;
    if (!this.canEdit) {
      this.output.write(text);
      return;
    }
    this.open(true);
    this.output.write(PASTE_MODE_ON);
    process.once('exit', this.restoreTerminal);
    this.rl!.setPrompt(text);
    this.rl!.prompt();
  }

  /** Leave the editor. Lines typed from now on are read as the terminal sends them. */
  release(): void {
    if (this.editing && !this.closed) this.open(false);
  }

  /** Print a line above what is being typed. */
  notice(text: string): void {
    if (!this.editing) {
      this.output.write(`\n${text}\n`);
      return;
    }
    readline.moveCursor(this.output, 0, -this.rl!.getCursorPos().rows);
    readline.cursorTo(this.output, 0);
    readline.clearScreenDown(this.output);
    this.output.write(`${text}\n`);
    // What is left to type continues a paste, so it gets no "You:" of its own.
    this.rl!.setPrompt('');
    this.rl!.prompt(true);
  }

  /** Empty the line being typed. False when there was nothing to empty. */
  clearLine(): boolean {
    if (!this.editing || !this.rl!.line) return false;
    this.rl!.write(null, { ctrl: true, name: 'e' });
    this.rl!.write(null, { ctrl: true, name: 'u' });
    return true;
  }

  /** Make a sent message available with the up arrow. Pasted blocks are left out. */
  addHistory(message: string): void {
    if (!message.trim() || message.includes('\n') || message === this.history[0]) return;
    this.history = [message, ...this.history].slice(0, HISTORY_SIZE);
  }

  pause(): void {
    this.rl?.pause();
  }

  resume(): void {
    this.rl?.resume();
  }

  close(): void {
    if (this.closed) return;
    this.rl?.close();
  }

  private open(editing: boolean): void {
    const previous = this.rl;
    this.rl = null;
    if (previous) {
      previous.close();
      this.leaveEditor();
    }

    const rl = readline.createInterface({
      input: this.input,
      output: this.output,
      terminal: editing,
      ...(editing ? { history: [...this.history], historySize: HISTORY_SIZE } : {}),
    });
    this.rl = rl;
    this.editing = editing;

    // Registered after readline's own keypress handler, so lines stay in order.
    const onKeypress = (_: string, key?: { name?: string }) => {
      if (key?.name === 'paste-start' || key?.name === 'paste-end') this.emit(key.name);
    };
    if (editing) this.input.on('keypress', onKeypress);

    rl.on('line', line => this.emit('line', line));
    rl.on('SIGINT', () => this.emit('interrupt'));
    rl.once('close', () => {
      this.input.removeListener('keypress', onKeypress);
      // Closed here to swap modes, not because input ended.
      if (this.rl !== rl) return;
      this.closed = true;
      this.leaveEditor();
      this.emit('close');
    });
  }

  private leaveEditor(): void {
    if (!this.editing) return;
    this.editing = false;
    this.restoreTerminal();
    process.removeListener('exit', this.restoreTerminal);
  }
}
