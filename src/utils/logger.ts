import chalk from 'chalk';

export enum LogLevel {
  DEBUG = 'DEBUG',
  INFO = 'INFO',
  WARN = 'WARN',
  ERROR = 'ERROR',
  SUCCESS = 'SUCCESS'
}

export type ToolListener = (name: string, args: Record<string, unknown>) => void;
export type ProblemPrinter = (print: () => void) => void;

class Logger {
  private static instance: Logger;
  private logLevel: LogLevel = LogLevel.INFO;
  private silent = false;
  private quiet = false;
  private toolListener: ToolListener | null = null;
  private personaContext: string | null = null;
  private problemPrinter: ProblemPrinter | null = null;
  
  // Session-scoped persona contexts for concurrent HTTP sessions
  // Key: sessionId, Value: persona name
  private sessionContexts: Map<string, string | null> = new Map();
  private currentSessionId: string | null = null;

  private constructor() {}

  static getInstance(): Logger {
    if (!Logger.instance) {
      Logger.instance = new Logger();
    }
    return Logger.instance;
  }

  setLogLevel(level: LogLevel) {
    this.logLevel = level;
  }

  /** Show warnings and errors only: no INFO, DEBUG or SUCCESS lines (`--quiet`). */
  setQuiet(quiet: boolean) {
    this.quiet = quiet;
  }

  /** Who to tell about tool calls while the progress log is off (`jiva chat`). */
  setToolListener(listener: ToolListener | null) {
    this.toolListener = listener;
  }

  /**
   * Who prints warnings and errors while the progress log is off (`jiva chat`,
   * which has a spinner to move out of the way). Those lines carry no timestamp.
   */
  setProblemPrinter(printer: ProblemPrinter | null) {
    this.problemPrinter = printer;
  }

  /** One tool call: `logLine` while the progress log is on, otherwise the listener's. */
  tool(logLine: string, name: string, args: Record<string, unknown>) {
    if (this.quiet) this.toolListener?.(name, args);
    else this.info(logLine);
  }

  /** Drop every log line (commands that print their own report, like `jiva doctor`). */
  setSilent(silent: boolean) {
    this.silent = silent;
  }

  /**
   * Set current session ID for multi-session environments (HTTP/Cloud)
   */
  setSessionId(sessionId: string | null) {
    this.currentSessionId = sessionId;
  }

  /**
   * Set persona context for the current session or global
   */
  setPersonaContext(persona: string | null) {
    if (this.currentSessionId) {
      // Multi-session mode: store per-session context
      this.sessionContexts.set(this.currentSessionId, persona);
    } else {
      // Single-session mode (CLI): use global context
      this.personaContext = persona;
    }
  }

  /**
   * Get persona context for the current session or global
   */
  getPersonaContext(): string | null {
    if (this.currentSessionId) {
      // Multi-session mode: get per-session context
      return this.sessionContexts.get(this.currentSessionId) || null;
    } else {
      // Single-session mode (CLI): use global context
      return this.personaContext;
    }
  }

  /**
   * Clear session-specific context when session ends
   */
  clearSessionContext(sessionId: string) {
    this.sessionContexts.delete(sessionId);
  }

  debug(message: string, ...args: any[]) {
    this.log(LogLevel.DEBUG, message, ...args);
  }

  info(message: string, ...args: any[]) {
    this.log(LogLevel.INFO, message, ...args);
  }

  warn(message: string, ...args: any[]) {
    this.log(LogLevel.WARN, message, ...args);
  }

  error(message: string, error?: Error | unknown, ...args: any[]) {
    this.log(LogLevel.ERROR, message, ...args);
    if (error instanceof Error) {
      this.printProblem(() => console.error(chalk.red(error.stack || error.message)));
    } else if (error) {
      this.printProblem(() => console.error(chalk.red(JSON.stringify(error, null, 2))));
    }
  }

  success(message: string, ...args: any[]) {
    this.log(LogLevel.SUCCESS, message, ...args);
  }

  private printProblem(print: () => void) {
    if (this.quiet && this.problemPrinter) this.problemPrinter(print);
    else print();
  }

  private log(level: LogLevel, message: string, ...args: any[]) {
    if (this.silent) return;
    if (this.quiet && (level === LogLevel.INFO || level === LogLevel.DEBUG || level === LogLevel.SUCCESS)) return;
    const levelOrder = [LogLevel.DEBUG, LogLevel.INFO, LogLevel.WARN, LogLevel.ERROR, LogLevel.SUCCESS];
    const currentLevelIndex = levelOrder.indexOf(this.logLevel);
    const messageLevelIndex = levelOrder.indexOf(level);

    if (messageLevelIndex < currentLevelIndex && level !== LogLevel.SUCCESS) {
      return;
    }

    const timestamp = new Date().toISOString();
    const prefix = this.getPrefix(level);
    
    // Get persona context for current session (supports concurrent sessions)
    const personaCtx = this.getPersonaContext();
    const personaPrefix = personaCtx ? chalk.magenta(`[${personaCtx}]`) + ' ' : '';
    
    // Add session ID prefix in multi-session mode
    const sessionPrefix = this.currentSessionId ? chalk.cyan(`[${this.currentSessionId.substring(0, 8)}]`) + ' ' : '';
    
    const problem = level === LogLevel.WARN || level === LogLevel.ERROR;
    const time = problem && this.quiet && this.problemPrinter ? '' : `${chalk.gray(timestamp)} `;
    const formattedMessage = `${time}${prefix} ${sessionPrefix}${personaPrefix}${message}`;

    if (problem) this.printProblem(() => console.error(formattedMessage, ...args));
    else console.log(formattedMessage, ...args);
  }

  private getPrefix(level: LogLevel): string {
    switch (level) {
      case LogLevel.DEBUG:
        return chalk.gray('[DEBUG]');
      case LogLevel.INFO:
        return chalk.blue('[INFO]');
      case LogLevel.WARN:
        return chalk.yellow('[WARN]');
      case LogLevel.ERROR:
        return chalk.red('[ERROR]');
      case LogLevel.SUCCESS:
        return chalk.green('[SUCCESS]');
      default:
        return '';
    }
  }
}

export const logger = Logger.getInstance();

const MAX_STRING_VALUE_LEN = 500;
const MAX_ARRAY_LEN = 20;
const MAX_OBJECT_KEYS = 50;
const MAX_DEPTH = 10;

/**
 * Truncates string leaves wherever they occur in a value — at any nesting
 * depth, not just the top level — and caps array/object sizes, so the
 * result always serializes to valid JSON. A shallow, top-level-only
 * truncation followed by slicing the final JSON *string* (the original
 * approach here) can cut a nested structure mid-token and produce
 * unparseable output — harmless for today's flat built-in tools, but not
 * safe once MCP tools (arbitrary, possibly deeply-nested JSON-Schema args)
 * go through the same formatter.
 */
function truncateValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return '[max depth exceeded]';
  if (typeof value === 'string') {
    return value.length > MAX_STRING_VALUE_LEN
      ? `${value.slice(0, MAX_STRING_VALUE_LEN)}...(${value.length - MAX_STRING_VALUE_LEN} more chars)`
      : value;
  }
  if (Array.isArray(value)) {
    const truncated = value.slice(0, MAX_ARRAY_LEN).map((v) => truncateValue(v, depth + 1));
    if (value.length > MAX_ARRAY_LEN) truncated.push(`...(${value.length - MAX_ARRAY_LEN} more items)`);
    return truncated;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    const result: Record<string, unknown> = {};
    for (const [k, v] of entries.slice(0, MAX_OBJECT_KEYS)) {
      result[k] = truncateValue(v, depth + 1);
    }
    if (entries.length > MAX_OBJECT_KEYS) result['...'] = `(${entries.length - MAX_OBJECT_KEYS} more keys)`;
    return result;
  }
  return value; // number, boolean, null, undefined
}

/**
 * Renders tool-call arguments for a log line — a single-line JSON blob,
 * safe to append after a "Tool: <name>" message. Per-string-value
 * truncation (500 chars) is deliberately more generous than the 200-char
 * precedent used elsewhere for token-budget-constrained summaries (see
 * code/agent.ts) since this is a human-inspects-on-demand view, not a
 * context-compaction one.
 */
export function formatToolCallArgs(args: Record<string, unknown>): string {
  try {
    return JSON.stringify(truncateValue(args));
  } catch {
    return '{}';
  }
}
