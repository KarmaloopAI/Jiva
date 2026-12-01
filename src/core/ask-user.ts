/**
 * `ask_user` — the model asks the person a question and waits for the answer.
 *
 * jiva-core defines the tool and the shape of questions and answers; the host
 * application supplies the user interface as an `AskUserHandler`. The tool is
 * offered to the model only when a host supplies one, so the CLI and the HTTP
 * server are unchanged until they do.
 */

import type { Tool } from '../models/base.js';
import { currentAbortSignal, settleOrAbandon } from './abort.js';

export const ASK_USER_TOOL_NAME = 'ask_user';

export const MAX_QUESTIONS = 4;
export const MAX_OPTIONS = 6;

export interface UserQuestionOption {
  label: string;
  description?: string;
}

export interface UserQuestion {
  /** Stable within one request; answers refer to it. */
  id: string;
  question: string;
  /** A very short label for the question, e.g. "Database". */
  header?: string;
  /** Suggested answers. May be empty: the user can always type their own. */
  options: UserQuestionOption[];
  multiSelect: boolean;
}

export interface UserAnswer {
  id: string;
  /** Labels of the chosen options. */
  selected: string[];
  /** Free text typed by the user, instead of or as well as a choice. */
  custom?: string;
}

export interface AskUserContext {
  /** Aborted when the turn is stopped: close the question. */
  signal?: AbortSignal;
}

/** Show the questions and resolve with the answers, or null when the user declines to answer. */
export type AskUserHandler = (
  questions: UserQuestion[],
  context: AskUserContext,
) => Promise<UserAnswer[] | null>;

export const ASK_USER_TOOL: Tool = {
  name: ASK_USER_TOOL_NAME,
  description: `Ask the user one or more questions and wait for the answer. Each question is shown with your suggested options as choices, plus a text box for a different answer.

Use it only when you cannot make a good decision yourself:
- the request is ambiguous in a way that changes what you would do or build;
- there are materially different approaches and only the user can weigh the trade-off;
- you are about to do something destructive or hard to undo that the user did not clearly ask for.

Do NOT use it for anything you can find out with your other tools, for choices with an obvious default (make it, and say so), to confirm a clear instruction, or to report progress.
Ask everything you need in a single call: at most ${MAX_QUESTIONS} questions.`,
  parameters: {
    type: 'object',
    properties: {
      questions: {
        type: 'array',
        description: `1 to ${MAX_QUESTIONS} questions`,
        items: {
          type: 'object',
          properties: {
            question: { type: 'string', description: 'The full question, ending in a question mark' },
            header: { type: 'string', description: 'A label of one or two words, e.g. "Database"' },
            options: {
              type: 'array',
              description: `2 to ${MAX_OPTIONS} suggested answers, your recommendation first. Leave out only for a question that needs free text. Do not add an "Other" option: a text box is always offered.`,
              items: {
                type: 'object',
                properties: {
                  label: { type: 'string', description: 'The answer, in a few words' },
                  description: { type: 'string', description: 'What choosing it means (optional)' },
                },
                required: ['label'],
              },
            },
            multi_select: { type: 'boolean', description: 'True when several options may be chosen together' },
          },
          required: ['question'],
        },
      },
    },
    required: ['questions'],
  },
};

/** Added to an agent's system prompt when the tool is available. */
export const ASK_USER_GUIDANCE =
  'ASKING THE USER: when a decision that matters is genuinely the user\'s to make and you cannot settle it ' +
  `from the request, the workspace or a sensible default, call \`${ASK_USER_TOOL_NAME}\` with concrete options ` +
  'instead of guessing or ending your turn with a question. Most tasks need no question.';

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/**
 * Read the model's arguments leniently (a single question, options as plain
 * strings, JSON sent as a string) and throw, with a message the model can act
 * on, when there is nothing to ask.
 */
export function parseAskUserArgs(args: Record<string, unknown>): UserQuestion[] {
  let raw = parseJson(args?.questions);
  if (raw === undefined && text(args?.question)) raw = [args];
  if (raw && !Array.isArray(raw)) raw = typeof raw === 'string' ? [{ question: raw }] : [raw];

  const questions: UserQuestion[] = [];
  for (const entry of (raw as unknown[] | undefined) ?? []) {
    const item = (typeof entry === 'string' ? { question: entry } : entry) as Record<string, unknown> | null;
    const question = text(item?.question);
    if (!item || !question) continue;

    const options: UserQuestionOption[] = [];
    const rawOptions = parseJson(item.options);
    for (const o of Array.isArray(rawOptions) ? rawOptions : []) {
      const label = typeof o === 'string' ? o.trim() : text((o as Record<string, unknown>)?.label);
      if (!label || options.some((existing) => existing.label === label)) continue;
      const description = typeof o === 'string' ? '' : text((o as Record<string, unknown>)?.description);
      options.push({ label, ...(description ? { description } : {}) });
      if (options.length === MAX_OPTIONS) break;
    }

    const header = text(item.header);
    questions.push({
      id: `q${questions.length + 1}`,
      question,
      ...(header ? { header } : {}),
      options,
      multiSelect: item.multi_select === true || item.multiSelect === true,
    });
    if (questions.length === MAX_QUESTIONS) break;
  }

  if (questions.length === 0) {
    throw new Error(
      `${ASK_USER_TOOL_NAME} needs "questions": [{"question": "...", "options": [{"label": "..."}]}]`,
    );
  }
  return questions;
}

/** The tool result the model reads. */
export function formatAskUserResult(questions: UserQuestion[], answers: UserAnswer[] | null): string {
  if (!answers) {
    return (
      'The user closed the question without answering. Continue with your best judgement, ' +
      'say which assumption you made, and do not ask again unless you cannot proceed safely.'
    );
  }
  const lines = questions.map((q, i) => {
    const answer = answers.find((a) => a.id === q.id);
    const chosen = answer?.selected?.filter(Boolean) ?? [];
    const custom = answer?.custom?.trim();
    const parts = [
      ...(chosen.length ? [chosen.join(', ')] : []),
      ...(custom ? [`${chosen.length ? 'and added' : 'in their own words'}: "${custom}"`] : []),
    ];
    return `${i + 1}. ${q.question}\n   Answer: ${parts.join(' ') || '(left unanswered)'}`;
  });
  return `The user answered:\n${lines.join('\n')}`;
}

/** Run one `ask_user` tool call. Rejects with AbortedError if the turn is stopped while waiting. */
export async function runAskUser(
  handler: AskUserHandler,
  args: Record<string, unknown>,
  signal: AbortSignal | undefined = currentAbortSignal(),
): Promise<string> {
  const questions = parseAskUserArgs(args);
  const answers = await settleOrAbandon(handler(questions, { signal }), signal);
  return formatAskUserResult(questions, answers);
}
