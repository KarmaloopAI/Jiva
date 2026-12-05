/**
 * Cancellation of a running agent turn.
 *
 * `agent.stop()` has to reach whatever the turn is doing at that moment: a model
 * call waiting on the network, a retry back-off, a shell command, an MCP call,
 * or a sub-agent doing any of those. Passing a signal through every one of those
 * call sites invites one of them being missed, so each turn runs inside an async
 * scope that carries its AbortSignal. The model client, the MCP client and the
 * tool scheduler read it from there; sub-agents started inside the turn link
 * their own controller to it, so stopping a parent stops its children.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { JivaError } from '../utils/errors.js';

/** The history entry (and returned content) of a turn the user stopped. */
export const STOPPED_BY_USER = '[Task stopped by user]';

export class AbortedError extends JivaError {
  constructor(message = 'Stopped by user') {
    super(message, 'ABORTED');
    this.name = 'AbortError';
  }
}

const turnScope = new AsyncLocalStorage<AbortSignal>();

/** The signal of the agent turn this code is running inside, if any. */
export function currentAbortSignal(): AbortSignal | undefined {
  return turnScope.getStore();
}

/** Run `fn` so that the model calls, MCP calls and tool batches it makes are cancelled by `signal`. */
export function runWithAbortSignal<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  return turnScope.run(signal, fn);
}

export function throwIfAborted(signal: AbortSignal | undefined = currentAbortSignal()): void {
  if (signal?.aborted) throw new AbortedError();
}

/** True for any error that only means "the turn was stopped". */
export function isAbortError(error: unknown): boolean {
  return error instanceof AbortedError || (error as { name?: unknown } | null)?.name === 'AbortError';
}

export interface LinkedController {
  controller: AbortController;
  signal: AbortSignal;
  /** Detach from the parent signal. Call when the work is over, or listeners pile up on long turns. */
  dispose(): void;
}

/**
 * A controller that also aborts when `parent` does. Defaults to the enclosing
 * turn's signal, so a sub-agent's turn is stopped with its parent's.
 */
export function linkedController(parent: AbortSignal | undefined = currentAbortSignal()): LinkedController {
  const controller = new AbortController();
  if (!parent) return { controller, signal: controller.signal, dispose: () => {} };
  const forward = () => controller.abort();
  if (parent.aborted) forward();
  else parent.addEventListener('abort', forward, { once: true });
  return { controller, signal: controller.signal, dispose: () => parent.removeEventListener('abort', forward) };
}

/** setTimeout as a promise that rejects as soon as the turn is stopped. */
export function sleep(ms: number, signal: AbortSignal | undefined = currentAbortSignal()): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AbortedError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AbortedError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Settle with `promise`, or reject with AbortedError once `signal` has been
 * aborted for `graceMs` without it settling. For work that may not honour the
 * signal itself: it can no longer hold a stopped turn open.
 */
export function settleOrAbandon<T>(promise: Promise<T>, signal: AbortSignal | undefined, graceMs = 0): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abandon = () => {
      if (graceMs <= 0) reject(new AbortedError());
      else timer = setTimeout(() => reject(new AbortedError()), graceMs);
    };
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abandon);
    };
    promise.then(
      (value) => { done(); resolve(value); },
      (error) => { done(); reject(error); },
    );
    if (signal.aborted) abandon();
    else signal.addEventListener('abort', abandon, { once: true });
  });
}
