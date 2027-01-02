/**
 * Asking before a tool call that can change something (`jiva chat --ask`).
 *
 * The call sites (MCPClient, code mode's write tools) ask `approve`; the host
 * application supplies the user interface with `setPrompt`.
 */

import { currentAbortSignal, settleOrAbandon, throwIfAborted } from './abort.js';
import { matchesRule } from './permissions.js';

export interface ApprovalRequest {
  tool: string;
  args: Record<string, unknown>;
}

export type ApprovalAnswer = 'yes' | 'always' | 'no';

export type ApprovalPrompt = (request: ApprovalRequest, signal?: AbortSignal) => Promise<ApprovalAnswer>;

/** Resolves to whether the call may run. Rejects if the turn is stopped. */
export type Approver = (request: ApprovalRequest, signal?: AbortSignal) => Promise<boolean>;

export function declinedMessage(tool: string): string {
  return `The user declined this ${tool} call, so it did not run. Do not retry it or do the same thing another way: continue without it, or say what you wanted to do and why.`;
}

export function deniedMessage(tool: string): string {
  return `${tool} is blocked by the user's permission rules, so it did not run. Do not do the same thing another way: continue without it, or say what you wanted to do and why.`;
}

export class Approvals {
  private readonly allowed = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();
  private prompt?: ApprovalPrompt;

  /** @param allow permission rules for tools that run without a question */
  constructor(private readonly allow: readonly string[] = []) {}

  setPrompt(prompt: ApprovalPrompt): void {
    this.prompt = prompt;
  }

  /** Questions are asked one at a time; with nobody to ask, the answer is no. */
  readonly approve: Approver = (request, signal = currentAbortSignal()) => {
    const next = this.queue.then(async () => {
      throwIfAborted(signal);
      if (this.allowed.has(request.tool) || matchesRule(this.allow, request.tool)) return true;
      if (!this.prompt) return false;
      const answer = await settleOrAbandon(this.prompt(request, signal), signal);
      if (answer === 'always') this.allowed.add(request.tool);
      return answer !== 'no';
    });
    this.queue = next.catch(() => {});
    return next;
  };
}

// Control, zero-width and direction-override characters: the model writes the
// arguments, and they must not be able to change what the person reads.
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

export function visible(text: string): string {
  return text.replace(HIDDEN, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** File bodies, shortened in the question. Everything else is shown in full. */
const BODY_ARGS = new Set(['content', 'old_string', 'new_string', 'edits']);
const MAX_BODY = 400;

/** The arguments of a call, one per line, as the person sees them before answering. */
export function describeArgs(args: Record<string, unknown>): string {
  return Object.entries(args ?? {})
    .map(([key, value]) => {
      let text = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
      if (BODY_ARGS.has(key) && text.length > MAX_BODY) {
        text = `${text.slice(0, MAX_BODY)}… (${text.length - MAX_BODY} more characters)`;
      }
      return `  ${visible(key)}: ${visible(text).replace(/\n/g, '\n    ')}`;
    })
    .join('\n');
}
