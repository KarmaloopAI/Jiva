/**
 * Machine-readable output for `jiva run --output-format json`.
 *
 * stdout carries exactly one JSON document; everything else the session prints
 * (progress, warnings) is sent to stderr while it runs.
 */
import type { AgentChatResponse } from '../../core/agent-interface.js';
import type { HarnessResult } from '../../evaluator/types.js';
import { CliUsageError } from './session.js';

export type OutputFormat = 'text' | 'json';

export function parseOutputFormat(value: string | undefined): OutputFormat {
  const format = (value ?? 'text').toLowerCase();
  if (format === 'text' || format === 'json') return format;
  throw new CliUsageError(`Unknown --output-format "${value}". Use "text" or "json".`);
}

export interface RunResult {
  /** false when the run failed; `error` then says why. */
  ok: boolean;
  /** The final answer (empty on failure, and when --plan was not carried out). */
  result: string;
  error?: string;
  /** Conversation id: pass it to `--resume` to continue. */
  sessionId: string | null;
  toolsUsed: string[];
  iterations: number;
  stopReason?: string;
  /** Token counts and cost of this turn, when the model reported them. */
  usage?: AgentChatResponse['turnUsage'];
  /** Present when the evaluator harness ran. */
  evaluation?: { passed: boolean; nudgesSent: number; cyclesRan: number };
}

export function runResultFromChat(response: AgentChatResponse, sessionId: string | null): RunResult {
  return {
    ok: true,
    result: response.content,
    sessionId,
    toolsUsed: response.toolsUsed,
    iterations: response.iterations,
    stopReason: response.stopReason,
    usage: response.turnUsage,
  };
}

export function runResultFromHarness(harness: HarnessResult, sessionId: string | null): RunResult {
  const ev = harness.evaluation;
  return {
    ok: true,
    result: harness.mainAgentResponse,
    sessionId,
    toolsUsed: [],
    iterations: harness.mainAgentIterations,
    evaluation: { passed: ev.passed, nudgesSent: ev.nudgesSent, cyclesRan: ev.cyclesRan },
  };
}

export function runResultFromError(error: unknown, sessionId: string | null = null): RunResult {
  return {
    ok: false,
    result: '',
    error: error instanceof Error ? error.message : String(error),
    sessionId,
    toolsUsed: [],
    iterations: 0,
  };
}

export function formatRunResult(result: RunResult): string {
  return JSON.stringify(result) + '\n';
}
