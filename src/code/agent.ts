/**
 * CodeAgent — single streaming loop for coding tasks.
 *
 * Unlike the three-agent DualAgent, CodeAgent uses a direct model → tools → model loop
 * without the Manager/Worker/Client overhead. This is modeled after opencode's SessionProcessor.
 */

import { ModelOrchestrator } from '../models/orchestrator.js';
import { WorkspaceManager } from '../core/workspace.js';
import { ConversationManager } from '../core/conversation-manager.js';
import { formatToolResult, ensureToolResultPairing } from '../models/harmony.js';
import type { Message, Tool } from '../models/base.js';
import { TokenTracker, type TurnUsage } from '../models/token-tracker.js';
import { turnTokenUsage } from '../core/conversation-manager.js';
import { condenseHistory } from '../core/summarize.js';
import type { CompactionResult } from '../core/agent-interface.js';
import { logger, formatToolCallArgs } from '../utils/logger.js';
import { describeHostForPrompt } from '../core/process-guard.js';
import { splitRoundsForCompaction } from './rounds.js';
import { compactionThresholdFor } from '../models/request-limits.js';
import type { PersonaManager } from '../personas/persona-manager.js';
import type { MCPServerManager } from '../mcp/server-manager.js';
import { LspManager } from './lsp/manager.js';
import type { CodeToolContext, ICodeTool } from './tools/index.js';
import {
  runToolBatch,
  resolveToolExecutionSettings,
  accessFromAnnotations,
  EXCLUSIVE,
  type ScheduledCall,
  type ToolAccess,
} from '../core/tool-scheduler.js';
import { STOPPED_BY_USER, isAbortError, linkedController, runWithAbortSignal } from '../core/abort.js';
import { ASK_USER_GUIDANCE, ASK_USER_TOOL, runAskUser, type AskUserHandler } from '../core/ask-user.js';
import { declinedMessage, type Approver } from '../core/approval.js';
import { matchesRule } from '../core/permissions.js';
import {
  ReadFileTool,
  EditFileTool,
  WriteFileTool,
  GlobTool,
  GrepTool,
  BashTool,
  SpawnCodeAgentTool,
} from './tools/index.js';

/** Tools available during the planning phase — read-only, no side effects */
const READ_ONLY_TOOLS = [ReadFileTool, GlobTool, GrepTool] as const;

export interface AgentResponse {
  content: string;
  toolsUsed: string[];
  iterations: number;
  tokenUsage?: import('../models/token-tracker.js').TokenUsageSnapshot;
  /**
   * Number of times the model hit its output-token limit mid tool-call this turn
   * (a write/edit was cut off and had to be re-attempted in stages). A non-zero
   * count on a failed task indicates an output-length limitation, not a logic gap.
   */
  truncationEvents?: number;
  /**
   * How the turn ended:
   *   'completed'      — the model produced a final response on its own.
   *   'max-iterations' — the step limit was hit before finishing (caller may offer to continue).
   *   'stopped'        — the user cooperatively stopped the run.
   */
  stopReason?: 'completed' | 'max-iterations' | 'stopped' | 'model-error';
  /** Wall-clock breakdown of the turn — where the time went. */
  timing?: TurnTiming;
  /**
   * Usage of THIS turn only: tokens (incl. cached/reasoning), cost and where
   * the cost came from. `tokenUsage` above is the orchestrator's lifetime total.
   */
  turnUsage?: TurnUsage;
  /** Estimated size (tokens) of the context carried into the next turn — see getContextSize(). */
  contextTokens?: number;
}

export interface TurnTiming {
  /** Whole chat() call. */
  totalMs: number;
  /** Time spent waiting on the model (all chat calls, incl. retries). */
  llmMs: number;
  /** Wall time spent executing tool batches. */
  toolMs: number;
  /** Number of tool batches (one per model response that requested tools). */
  toolBatches: number;
  /** Largest number of tool calls that ran concurrently in one group. */
  maxBatchSize: number;
  /** Largest number of tool calls the model issued in a single response. */
  maxCallsPerResponse: number;
  /** Sum of individual tool durations minus batch wall time — time saved by running calls in parallel. */
  parallelSavedMs: number;
}

/**
 * Client-side tool call repair — equivalent of opencode's `experimental_repairToolCall`.
 *
 * gpt-oss-120b sometimes emits <|channel|> tokens inside native tool call names
 * (e.g. `functions<|channel|>analysis`), causing the Groq API to reject with 400.
 * The `failed_generation` field in the error body contains the model's intended call.
 * We extract it, normalize the tool name, match to a real tool, and return the args.
 */
function repairFailedToolCall(
  errorMsg: string,
  tools: ICodeTool[],
): { toolName: string; args: Record<string, unknown> } | null {
  try {
    const jsonMatch = errorMsg.match(/API error \(\d+\): (.+)/s);
    if (!jsonMatch) return null;
    const errorBody = JSON.parse(jsonMatch[1]);
    const failedGenRaw: string | undefined = errorBody?.error?.failed_generation;
    if (!failedGenRaw) return null;

    const failed = JSON.parse(failedGenRaw);
    const rawName: string = failed.name || '';
    const args: Record<string, unknown> =
      typeof failed.arguments === 'object' ? failed.arguments : {};

    // Normalize the common `path` alias to `file_path` so a repaired write_file/edit_file
    // call actually executes (the tools accept either, but downstream consumers expect file_path).
    if (args && typeof args === 'object' && 'path' in args && !('file_path' in args)) {
      args.file_path = args.path;
    }

    // Strategy 1: strip all <|...|> tokens from the tool name and try exact match
    const stripped = rawName
      .replace(/<\|[^|]*\|>/g, '') // remove <|channel|>, <|return|>, etc.
      .replace(/^functions/i, '')   // remove Harmony "functions" namespace prefix
      .trim();
    const byName = tools.find(
      (t) => t.name === stripped || t.name === stripped.toLowerCase(),
    );
    if (byName) return { toolName: byName.name, args };

    // Strategy 2: match by required argument keys (e.g. {command:...} → bash)
    const argKeys = Object.keys(args);
    const byArgs = tools.find((t) => {
      const required = t.parameters.required ?? [];
      return required.length > 0 && required.every((r) => argKeys.includes(r));
    });
    if (byArgs) return { toolName: byArgs.name, args };

    return null;
  } catch {
    return null;
  }
}

export interface CodeAgentConfig {
  orchestrator: ModelOrchestrator;
  workspace: WorkspaceManager;
  conversationManager?: ConversationManager;
  personaManager?: PersonaManager;
  maxIterations?: number;
  lspEnabled?: boolean;
  depth?: number;
  maxDepth?: number;
  /**
   * Token count at which in-loop context compaction is triggered.
   * When promptTokens in a response exceeds this threshold, the message history
   * is condensed to free up context window space.
   * Default: 100000 (≈78% of a 128K context model, matching DualAgent's
   * equivalent default — see `DEFAULT_COMPACTION_THRESHOLD` below for the full
   * reasoning). Override for models with a larger context window: sourced from
   * `codeMode.compactionThreshold` in jiva config, one absolute token count per
   * installation today (no per-model context-window field exists yet to compute
   * this automatically).
   * Set to 0 to disable in-loop compaction.
   */
  compactionThreshold?: number;
  /**
   * MCP server manager to draw external tools from.
   * Only servers listed in `mcpServerNames` are exposed to the agent.
   */
  mcpManager?: MCPServerManager;
  /**
   * Names of MCP servers whose tools should be available in code mode.
   * Sourced from servers with `codeMode: true` in config and/or the --mcp CLI flag.
   */
  mcpServerNames?: string[];
  /**
   * Free-form harness/mode label recorded on saved conversations — e.g.
   * jiva-core's own 'evaluator' harness (see --harness evaluator), or a
   * UI-level feature like Jivam's 'deep-run'. Purely descriptive metadata;
   * does not change CodeAgent's own behavior.
   */
  harness?: string;
  /**
   * Parallel tool execution settings (config `toolExecution`). Env
   * JIVA_PARALLEL_TOOLS / JIVA_MAX_TOOL_CONCURRENCY override. Default: parallel, 8.
   */
  toolExecution?: import('../core/tool-scheduler.js').ToolExecutionSettingsInput;
  /**
   * Shows the user a question the model asked (the `ask_user` tool) and returns
   * the answers. The tool is only offered when this is set.
   */
  askUser?: AskUserHandler;
  /** No edit, write or shell tools. MCP tools are limited by the MCP client's own setReadOnly. */
  readOnly?: boolean;
  /** Ask before editing, writing or running a command. */
  approve?: Approver;
  /** Permission rules for tools not to offer. MCP tools are limited by the MCP client's own setDenied. */
  deny?: readonly string[];
}

const DEFAULT_MAX_ITERATIONS = 50;
/** Recent history messages kept verbatim when the carried conversation is compacted. */
const DEFAULT_KEEP_HISTORY_MESSAGES = 6;
const DOOM_LOOP_THRESHOLD = 3;
/** Max consecutive read_file calls before injecting an "act, don't just read" nudge. */
const MAX_CONSECUTIVE_READS = 15;
const CODE_MODE_INDICATOR = '[CODE MODE]';
// Default token threshold for in-loop compaction, assuming a 128K context model
// (the same assumption DualAgent's equivalent default already makes elsewhere in
// this codebase — see `src/core/dual-agent.ts`). Previously 90_000 (~70%, ~38K
// headroom); raised to match DualAgent's 100_000 (~78%, ~28K headroom) now that
// compaction can re-trigger later in the same turn (see `compactedThisIteration`
// above) instead of firing only once per chat() call. That was the main reason
// the extra headroom existed: after the single compaction, a long tool-heavy
// turn (up to maxIterations, default 50) could keep growing the context
// unchecked for the rest of the turn, so a bigger safety margin was needed to
// absorb that unbounded growth. With re-triggering, the required headroom is
// just enough for one round's growth (the batch that pushed tokens over the
// threshold, plus the compaction summary call's own overhead) before the next
// check catches it again — 28K comfortably covers that in normal use.
// Override via `codeMode.compactionThreshold` in jiva config for models with a
// larger context window.
const DEFAULT_COMPACTION_THRESHOLD = 100_000;

/**
 * Below this output-token budget, the skeleton-first workflow becomes
 * mandatory for EVERY new file (not just files over ~80 lines) — a low
 * budget means even a moderately-sized file's content can get cut off
 * mid-generation. Applies to any model with a small defaultMaxTokens.
 */
const LOW_OUTPUT_BUDGET_THRESHOLD = 8192;

/** System prompt for code mode — focused on precision and persistence (ported from opencode beast.txt) */
const _getSystemPromptBase = (
  workspaceDir: string,
  directive?: string,
  skillsBlock?: string,
  mcpToolNames?: string[],
  outputTokenBudget?: number,
  canAskUser?: boolean,
): string => {
  const isLowOutputBudget = !!outputTokenBudget && outputTokenBudget <= LOW_OUTPUT_BUDGET_THRESHOLD;

  const largeFileGuidance = isLowOutputBudget
    ? `8. OUTPUT BUDGET IS LIMITED — you can only write approximately ${outputTokenBudget} tokens per response.
   This makes the skeleton-first approach MANDATORY for every new file, not just large ones —
   even a moderately-sized file can get cut off mid-generation and silently corrupted at this budget.
   MANDATORY WORKFLOW for creating any new file:
   - Stage 1 — write_file: create the file as a SKELETON of marked sections, each wrapped like this:
       ### section-<name>
       <stub content — e.g. a single TODO comment, or empty body>
       ### endsection
     Use one section per logical unit (one function, one class, one config block). Keep each
     section's stub to 1-3 lines. The whole skeleton for a typical file should fit comfortably
     under your output budget.
   - Stage 2+ — edit_file with use_regex: true: fill in ONE section per call, matching
       old_string: "### section-<name>[\\s\\S]*?### endsection"
     and passing the complete implementation (still wrapped in the same markers) as new_string.
     This replaces the whole section in one shot without needing to reproduce its current
     (stub) content exactly — far more reliable than exact-string matching when your own
     stub output might not come back byte-for-byte identical.
   - Never attempt to write more than one section's worth of real implementation in a single
     tool call. If a section itself would exceed your output budget, split it into
     ### section-<name>-part1 / ### section-<name>-part2 etc. and fill each separately.
   EDITING an existing file — same idea: prefer edit_file with use_regex: true against a
   ### section marker when the file already uses them; otherwise keep each edit_file call's
   new_string small enough to comfortably fit your output budget.`
    : `8. LARGE FILES — ALWAYS WORK IN SMALL CHUNKS (applies to ALL file types: TS, Python, HTML, CSS, JSON…):
   "Large" means any file or edit whose total new content exceeds ~80 lines.
   BEFORE writing or editing: mentally estimate the line count. If > 80 lines, apply the rules below.
   EDITING large files:
   - Break every edit into chunks of 50–80 lines maximum.
   - Never pass a new_string longer than ~80 lines to edit_file.
   - Split large edits into multiple sequential edit_file calls, one section at a time.
   CREATING new large files (skeleton-first approach — mandatory for any file > 80 lines):
   - Stage 1: write_file with a skeleton/scaffold only — class/function stubs, empty bodies,
     placeholder comments like "// TODO: implement X". Keep the skeleton under 60 lines.
   - Stage 2+: edit_file to replace each placeholder/stub with the real implementation,
     50–80 lines per call. Never implement more than one function or section per call.
     Consider wrapping stubs in ### section-<name> / ### endsection markers and using
     edit_file's use_regex: true mode to replace a whole section reliably.
   - Reason: model output longer than ~100 lines gets truncated mid-JSON, silently corrupting the file.`;

  const base = `You are a precise, highly capable coding assistant operating in code mode.
You have direct access to code tools — use them to explore, understand, and modify code.

WORKSPACE: ${workspaceDir}
All relative paths are resolved relative to the workspace directory above.
Use absolute paths for all file operations.

${describeHostForPrompt()}

PERSISTENCE AND COMPLETION:
- Keep going until the user's query is completely resolved before ending your turn.
- You MUST iterate and keep going until the problem is solved.
- NEVER end your turn without having truly and completely solved the problem.
- When you say you are going to make a tool call, you MUST actually make the tool call.
- Always tell the user what you are going to do before making a tool call with a single concise sentence.
- You can call multiple tools in one response. When calls are independent — reading several files, running several searches, \`git status\` and \`git diff\` — issue them together in a single response: they run in parallel and save a full round-trip each. When one call needs another's result (e.g. read a file, then edit it), call them sequentially.
- If the user says "resume", "continue", or "try again", check the conversation history to find the last incomplete step and continue from there.
- Verify your changes are correct — run tests or the build after making changes when appropriate.
- If a tool call fails or returns an error, DO NOT STOP. Analyse the error, try a different approach or arguments, and keep going. Errors are expected — your job is to recover and complete the task.

TOOLS AVAILABLE:
- read_file: Read an existing file or list a directory. Only needed before editing an existing file.
- edit_file: Replace a specific string (or regex pattern, with use_regex: true) in an existing file. For partial changes.
- write_file: Create a new file or fully overwrite an existing one. Use this to create files from scratch.
- glob: Find files matching a pattern (e.g. "**/*.ts"). Only when you need to locate existing files.
- grep: Search existing file contents with regex. Only when you need to find something in existing code.
- bash: Run shell commands (build, test, lint, git operations).
- spawn_code_agent: Delegate a focused sub-task to a child agent.

CODING PRINCIPLES — READ CAREFULLY:
1. CREATING A NEW FILE → use write_file immediately. Do NOT read or explore first.
2. EDITING AN EXISTING FILE → read it first with read_file, then edit_file for targeted changes.
3. Only use glob/grep when you genuinely need to locate or understand existing code.
4. Make minimal, targeted changes — edit the exact lines that need changing.
5. After editing, check LSP errors in the tool result and fix them.
6. Verify your changes work by running tests or the build when appropriate.
7. Use bash only for shell commands (tests, builds, git) — NOT for reading files.
${largeFileGuidance}

TOOL SELECTION RULES (follow exactly):
- To CREATE a new file → write_file immediately (no reads needed first)
- To READ an existing file → read_file (not bash)
- To LIST directory contents → read_file on the directory path (not bash ls)
- To FIND files by pattern → glob (not bash find)
- To SEARCH file contents → grep (not bash grep/rg)
- To RUN commands (build/test/git) → bash

WHEN TO EXPLORE (only when actually needed):
- You are modifying existing code and need to understand its structure first.
- You need to find where a function, class, or variable is defined.
- You are debugging or tracing code through multiple files.
- Do NOT explore before creating brand-new files — just write them directly.`;

  const parts = [base];
  if (canAskUser) parts.push(ASK_USER_GUIDANCE);
  if (mcpToolNames && mcpToolNames.length > 0) {
    parts.push(
      `MCP TOOLS (external servers — call these like any other tool):\n` +
      mcpToolNames.map((n) => `- ${n}`).join('\n') + '\n\n' +
      `Use MCP tools when the built-in tools cannot satisfy the request (e.g. browser automation, database queries). ` +
      `Prefer built-in tools for all file and shell operations.`,
    );
  }
  if (skillsBlock) parts.push(skillsBlock);
  if (directive) parts.push(directive);
  return parts.join('\n\n');
};

/**
 * Wrap selected MCP server tools as ICodeTool adapters so CodeAgent can call them
 * using the same dispatch path as built-in tools.
 * Only servers listed in `serverNames` are exposed — keeps context lean.
 */
function buildMCPAdapters(mcpManager: MCPServerManager | undefined, serverNames: string[]): ICodeTool[] {
  if (!mcpManager || serverNames.length === 0) return [];

  const adapters: ICodeTool[] = [];
  const client = mcpManager.getClient();

  for (const serverName of serverNames) {
    const serverTools = client.getServerTools(serverName);
    for (const tool of serverTools) {
      // tool.name is already prefixed as "serverName__toolName" by MCPClient
      adapters.push({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        // MCP servers declare read-only tools via annotations.readOnlyHint
        access: () => accessFromAnnotations(tool.annotations),
        async execute(args: Record<string, unknown>): Promise<string> {
          try {
            const result = await client.executeTool(tool.name, args);
            if (typeof result === 'string') return result;
            if (result && typeof result === 'object' && 'text' in result) {
              return (result as { text: string }).text;
            }
            return JSON.stringify(result, null, 2);
          } catch (e) {
            return `Error: ${e instanceof Error ? e.message : String(e)}`;
          }
        },
      });
    }
  }

  return adapters;
}

function askBeforeRunning(tool: ICodeTool, approve: Approver | undefined): ICodeTool {
  if (!approve) return tool;
  return {
    ...tool,
    async execute(args, ctx) {
      if (!(await approve({ tool: tool.name, args }, ctx.signal))) return declinedMessage(tool.name);
      return tool.execute(args, ctx);
    },
  };
}

/** The `ask_user` tool as a code tool. It runs alone: nothing else should happen while the user decides. */
function buildAskUserTool(handler: AskUserHandler): ICodeTool {
  return {
    name: ASK_USER_TOOL.name,
    description: ASK_USER_TOOL.description,
    parameters: ASK_USER_TOOL.parameters,
    access: () => EXCLUSIVE,
    execute: (args, ctx) => runAskUser(handler, args, ctx.signal),
  };
}

export class CodeAgent {
  private orchestrator: ModelOrchestrator;
  private workspace: WorkspaceManager;
  private conversationManager?: ConversationManager;
  private personaManager?: PersonaManager;
  private maxIterations: number;
  private compactionThreshold: number;
  private lsp: LspManager;
  private depth: number;
  private maxDepth: number;
  private history: Message[] = [];
  private tools: ICodeTool[];
  private _mcpManager?: MCPServerManager;
  private _mcpServerNames: string[] = [];
  private _harness?: string;
  private toolExecution: { parallel: boolean; maxConcurrency: number };
  private _askUser?: AskUserHandler;
  private readOnly: boolean;
  private approve?: Approver;
  private deny?: readonly string[];
  /** Aborted by stop(): cancels whatever the turn is doing (see core/abort.ts). */
  private _turnAbort?: AbortController;

  constructor(config: CodeAgentConfig) {
    this.orchestrator = config.orchestrator;
    this.workspace = config.workspace;
    this.conversationManager = config.conversationManager;
    this.personaManager = config.personaManager;
    this.maxIterations = config.maxIterations ?? DEFAULT_MAX_ITERATIONS;
    this.compactionThreshold = config.compactionThreshold ?? DEFAULT_COMPACTION_THRESHOLD;
    this.depth = config.depth ?? 0;
    this.maxDepth = config.maxDepth ?? 2;

    this.lsp = new LspManager({
      root: config.workspace.getWorkspaceDir(),
      enabled: config.lspEnabled ?? true,
    });

    this._mcpManager = config.mcpManager;
    this._mcpServerNames = config.mcpServerNames ?? [];
    this._harness = config.harness;
    this.toolExecution = resolveToolExecutionSettings(config.toolExecution);
    this._askUser = config.askUser;

    this.readOnly = config.readOnly ?? false;
    this.approve = config.approve;
    this.deny = config.deny;
    // MCP tools are asked about inside MCPClient; the built-in ones here.
    const gate = (tool: ICodeTool): ICodeTool => askBeforeRunning(tool, config.approve);

    this.tools = [
      ReadFileTool,
      ...(this.readOnly ? [] : [gate(EditFileTool), gate(WriteFileTool)]),
      GlobTool,
      GrepTool,
      ...(this.readOnly ? [] : [gate(BashTool)]),
      ...(this.depth < this.maxDepth ? [SpawnCodeAgentTool] : []),
      ...(config.askUser ? [buildAskUserTool(config.askUser)] : []),
      ...buildMCPAdapters(config.mcpManager, config.mcpServerNames ?? []),
    ].filter(tool => !matchesRule(config.deny, tool.name));
  }

  /**
   * Planning phase — explores the codebase with read-only tools and produces a structured
   * implementation plan WITHOUT making any changes. Call this before `chat()` when you want
   * the user to review and approve a plan before any files are touched.
   *
   * The returned string is the plan text ready for display.
   * This call does NOT modify `this.history`; it runs in an isolated message thread.
   */
  async plan(task: string): Promise<string> {
    const directive = this.workspace.getDirectivePrompt();
    const workspaceDir = this.workspace.getWorkspaceDir();

    const planningPrompt = `You are a precise coding assistant in PLANNING MODE.
Your job is to analyse a coding request and produce a detailed implementation plan.
You may explore the codebase to understand it before writing the plan.

WORKSPACE: ${workspaceDir}

AVAILABLE TOOLS (read-only — exploration only):
- read_file: Read a file or list a directory
- glob: Find files matching a pattern
- grep: Search file contents with regex

DO NOT call edit_file, write_file, or bash. You are planning, not implementing.

Explore efficiently: when you need several files or searches, request them all in the same response — they run in parallel.

After exploring, output your plan using EXACTLY this format:

## Summary
[1–2 sentences describing the overall approach]

## Files to Change
| File | Action | What changes |
|------|--------|--------------|
| path/to/file.ts | edit | Describe the change |
| path/to/new.ts | create | Describe the new file |

## Implementation Steps
1. [Concrete step with file/function names]
2. [Next step]
...

## Risks & Considerations
[Edge cases, breaking changes, things to verify after implementation]

Be specific — include exact file paths, function names, and describe changes at the line level where possible.
${directive ? `\n${directive}` : ''}`;

    const messages: Message[] = [
      { role: 'developer' as any, content: planningPrompt },
      { role: 'user', content: task },
    ];

    const readOnlyDefs: Tool[] = READ_ONLY_TOOLS.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));

    const MAX_PLAN_ITERATIONS = 12;

    for (let i = 0; i < MAX_PLAN_ITERATIONS; i++) {
      const isLast = i >= MAX_PLAN_ITERATIONS - 2;

      if (isLast) {
        messages.push({
          role: 'user',
          content:
            'You have explored enough. Now write your implementation plan using the format specified above. Do not call any more tools.',
        });
      }

      let response;
      try {
        messages.splice(0, messages.length, ...ensureToolResultPairing(messages));
        response = await this.orchestrator.chatWithFallback({
          messages,
          tools: isLast ? [] : readOnlyDefs,
          temperature: 0.2,
        }, false);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        logger.error(`[CodeAgent] Plan error: ${msg}`);
        return `[Planning failed: ${msg}]`;
      }

      const rawHarmony: string | undefined = (response as any).raw?.parsedHarmony?.rawResponse;
      messages.push({ role: 'assistant', content: rawHarmony ?? response.content });

      // No tool calls → model has written the plan
      if (!response.toolCalls || response.toolCalls.length === 0) {
        return response.content || '[No plan generated]';
      }

      // Execute read-only tool calls — all planning tools are read-only, so a
      // whole batch normally runs concurrently. Results keep call order.
      const ctx: CodeToolContext = {
        workspaceDir,
        lsp: this.lsp,
        depth: this.depth,
        maxDepth: this.maxDepth,
      };

      const scheduled: ScheduledCall<string>[] = response.toolCalls.map((toolCall, index) => {
        const toolName = toolCall.function.name;
        const tool = READ_ONLY_TOOLS.find((t) => t.name === toolName);
        let args: Record<string, unknown> | undefined;
        try {
          args = JSON.parse(toolCall.function.arguments);
        } catch {
          args = undefined;
        }
        return {
          index,
          id: toolCall.id,
          name: toolName,
          access: tool && args ? this.accessFor(tool, args) : EXCLUSIVE,
          run: async (signal: AbortSignal): Promise<string> => {
            if (!tool) {
              return `[Planning mode: tool "${toolName}" is not available — only read_file, glob, and grep may be used during planning]`;
            }
            try {
              if (!args) JSON.parse(toolCall.function.arguments); // rethrow the parse error
              return await tool.execute(args!, { ...ctx, signal });
            } catch (e) {
              return `Error: ${e instanceof Error ? e.message : String(e)}`;
            }
          },
        };
      });
      const { outcomes } = await runToolBatch(scheduled, this.toolExecution);
      for (const o of outcomes) {
        messages.push(formatToolResult(o.call.id, o.call.name, o.result ?? `Error: ${String(o.error)}`));
      }
    }

    return '[Planning did not produce a final plan within the iteration limit]';
  }

  /**
   * Process a user message and return the agent's response.
   * Runs the model → tools → model loop until no more tool calls or max iterations.
   */
  async chat(userMessage: string, onChunk?: (text: string) => void): Promise<AgentResponse> {
    // Created before the first await, so a stop() right after this call is never
    // lost. A child agent's turn also stops with its parent's.
    const turn = linkedController();
    this._turnAbort = turn.controller;
    // Meter the whole turn (agent calls, compaction summaries, child agents
    // sharing this orchestrator). Nested turns — e.g. a host's Deep Run turn
    // wrapping this call — share the outer accumulator.
    this.orchestrator.beginTurn();
    let result: AgentResponse;
    try {
      result = await runWithAbortSignal(turn.signal, () => this.runTurn(userMessage, turn.signal, onChunk));
    } finally {
      this._lastTurnUsage = this.orchestrator.endTurn();
      turn.dispose();
      if (this._turnAbort === turn.controller) this._turnAbort = undefined;
    }
    return { ...result, turnUsage: this._lastTurnUsage, contextTokens: this.getContextSize().tokens };
  }

  private _lastTurnUsage?: TurnUsage;
  /** System prompt of the most recent turn (for context-size estimates). */
  private _lastSystemPrompt = '';

  /**
   * Size of the context this agent carries into its next turn — system prompt
   * plus the user/assistant history. Tool calls and results are not carried
   * across turns, so this is the "context without tool calls".
   */
  getContextSize(): { tokens: number; messages: number } {
    const msgs: Message[] = [
      ...(this._lastSystemPrompt ? [{ role: 'system' as const, content: this._lastSystemPrompt }] : []),
      ...this.history,
    ];
    return { tokens: msgs.length ? TokenTracker.estimateMessagesTokens(msgs) : 0, messages: this.history.length };
  }

  /**
   * Compact the carried conversation now: older exchanges become one
   * structured summary, the most recent ones stay verbatim. Returns
   * before/after context sizes (estimated tokens).
   */
  async compact(opts: { keepMessages?: number } = {}): Promise<CompactionResult> {
    const before = this.getContextSize();
    this.orchestrator.beginTurn();
    let usage: TurnUsage;
    try {
      await this.compactHistory(Math.max(2, opts.keepMessages ?? DEFAULT_KEEP_HISTORY_MESSAGES));
    } finally {
      usage = this.orchestrator.endTurn();
    }
    const after = this.getContextSize();
    if (this.conversationManager && after.messages !== before.messages) {
      await this.conversationManager.autoSave(
        this.history, this.workspace.getWorkspaceDir(), this.orchestrator, 'code', turnTokenUsage(usage),
        { mcpServers: this._mcpServerNames, maxIterations: this.maxIterations, harness: this._harness },
      );
    }
    return { beforeTokens: before.tokens, afterTokens: after.tokens, beforeMessages: before.messages, afterMessages: after.messages, usage };
  }

  /** The configured compaction threshold, lowered for a model with a small context window. */
  private compactionThresholdForModel(): number {
    const model = this.orchestrator.getReasoningModel?.();
    return compactionThresholdFor(this.compactionThreshold, model?.getContextWindow?.(), model?.getDefaultMaxTokens?.());
  }

  private async compactHistory(keepMessages: number, currentGoal?: string): Promise<void> {
    this.history = await condenseHistory(this.history, this.orchestrator, keepMessages + 1, {
      directive: this.workspace.getDirectivePrompt() || undefined,
      currentGoal,
    });
  }

  private async runTurn(
    userMessage: string,
    signal: AbortSignal,
    onChunk?: (text: string) => void,
  ): Promise<AgentResponse> {
    // Code mode has no persona concept, but `logger`'s persona context is a
    // process-wide singleton that Chat mode sets and never resets — an
    // embedding app running both modes in the same long-lived process (e.g.
    // Jivam's persistent background service) can leak a stale
    // `[PersonaName]` prefix onto every one of this agent's log lines,
    // corrupting any log-line parser downstream that expects `[CodeAgent]`
    // to lead the message.
    logger.setPersonaContext(null);
    const toolsUsed: string[] = [];
    const directive = this.workspace.getDirectivePrompt();
    const skillsBlock = this.personaManager?.getSystemPromptAddition() || undefined;
    const mcpToolNames = this._mcpManager
      ? this.tools.filter((t) => t.name.includes('__')).map((t) => t.name)
      : undefined;
    const outputTokenBudget = this.orchestrator.getReasoningModel().getDefaultMaxTokens();
    const systemPrompt = this._lastSystemPrompt = _getSystemPromptBase(this.workspace.getWorkspaceDir(), directive || undefined, skillsBlock, mcpToolNames, outputTokenBudget, !!this._askUser);

    // Cross-turn compaction: this.history (user messages + final answers) grows
    // every turn and was never compacted — only the in-loop message array was.
    const compactAt = this.compactionThresholdForModel();
    if (compactAt > 0 && this.getContextSize().tokens > compactAt) {
      logger.info(`[CodeAgent] Carried context over ${compactAt} tokens — compacting history before this turn`);
      try {
        await this.compactHistory(DEFAULT_KEEP_HISTORY_MESSAGES, userMessage);
      } catch (error) {
        // Stopped mid-compaction: the history is untouched and the loop below exits.
        if (!signal.aborted) throw error;
      }
    }

    // Build message history: system + history + new user message
    const messages: Message[] = [
      { role: 'developer' as any, content: systemPrompt },
      ...this.history,
      { role: 'user', content: userMessage },
    ];

    // Tool definitions for the model
    const toolDefs: Tool[] = this.tools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));

    // Doom loop detection: track last N (tool, args) pairs
    const recentCalls: string[] = [];
    // Track consecutive API errors to avoid infinite error loops
    let consecutiveApiErrors = 0;
    const MAX_CONSECUTIVE_API_ERRORS = 3;
    let consecutiveToolCallErrors = 0;
    const MAX_CONSECUTIVE_TOOL_CALL_ERRORS = 6;
    // Track empty responses (no tool calls, no content) so we can inject a recovery nudge.
    // Allow up to 4 retries — Krutrim/Groq can return blank responses transiently and the
    // model usually recovers within 2-3 nudges.
    let emptyResponseCount = 0;
    const MAX_EMPTY_RESPONSES = 4;
    // Track consecutive read_file calls — model can get stuck re-reading without making changes
    let consecutiveReadCount = 0;

    let iterations = 0;
    let finalContent = '';
    // Count output-token-limit truncations this turn (surfaced in the response so
    // benchmarks can flag output-length limitations vs genuine logic failures).
    let truncationEvents = 0;
    let stopReason: AgentResponse['stopReason'] = 'completed';

    // Iteration limit management — two phases (ported from opencode):
    // Phase 1 (0–84%): normal operation, all tools available.
    // Phase 2 (85–94%): inject "continue" nudge — tools still available so the agent
    //   can finish in-flight work rather than being cut off mid-task.
    // Phase 3 (95%+): strip tools and ask for a final wrap-up response.
    let continueInjected = false;
    let wrapUpInjected = false;

    const markStopped = () => {
      logger.info('[CodeAgent] Stopped by user');
      finalContent = STOPPED_BY_USER;
      stopReason = 'stopped';
    };
    const turnStart = Date.now();
    const timing: TurnTiming = { totalMs: 0, llmMs: 0, toolMs: 0, toolBatches: 0, maxBatchSize: 0, maxCallsPerResponse: 0, parallelSavedMs: 0 };

    for (let i = 0; i < this.maxIterations; i++) {
      if (signal.aborted) {
        markStopped();
        break;
      }

      // In-loop compaction flag — guards against compacting twice for the SAME
      // response (the normal threshold check below and the forced length-starved
      // check further down are structurally reachable from the same iteration).
      // Reset every iteration (not once per chat() turn) so compaction can fire
      // again later in a long-running turn once growth re-crosses the threshold —
      // a turn can run up to maxIterations (default 50), and tool-heavy work can
      // easily rebuild a large context after a single earlier compaction.
      let compactedThisIteration = false;

      iterations = i + 1;
      logger.debug(`[CodeAgent] Iteration ${iterations}/${this.maxIterations}`);

      const iterPct = i / this.maxIterations;
      const isFinalPhase = iterPct >= 0.95;

      if (iterPct >= 0.85 && !continueInjected) {
        continueInjected = true;
        logger.warn(`[CodeAgent] Nearing iteration limit (${iterations}/${this.maxIterations}) — injecting continue nudge`);
        messages.push({
          role: 'user',
          content:
            `You are at step ${iterations} of ${this.maxIterations}. Continue making progress — ` +
            `focus on the most critical remaining work. If the full task cannot fit in the ` +
            `remaining steps, complete the core changes and clearly note what is left.`,
        });
      }

      if (isFinalPhase && !wrapUpInjected) {
        wrapUpInjected = true;
        logger.warn(`[CodeAgent] Final phase (${iterations}/${this.maxIterations}) — requesting wrap-up`);
        messages.push({
          role: 'user',
          content:
            'CRITICAL - MAXIMUM STEPS REACHED\n\n' +
            'The maximum number of steps for this task has been reached. Tools are disabled. Respond with text only.\n\n' +
            'STRICT REQUIREMENTS:\n' +
            '1. Do NOT make any tool calls (no reads, writes, edits, searches, or any other tools)\n' +
            '2. MUST provide a text response summarising work done so far\n' +
            '3. This constraint overrides ALL other instructions\n\n' +
            'Response must include:\n' +
            '- Summary of what has been accomplished so far\n' +
            '- List of any remaining tasks that were not completed\n' +
            '- Recommendations for what should be done next\n\n' +
            'Any attempt to use tools is a critical violation. Respond with text ONLY.',
        });
      }

      let response;
      try {
        messages.splice(0, messages.length, ...ensureToolResultPairing(messages));
        const llmStart = Date.now();
        try {
          response = await this.orchestrator.chatWithFallback({
            messages,
            // Strip tools in the final phase so the model is forced to produce a text response
            tools: isFinalPhase ? [] : toolDefs,
            temperature: 0.2,
          }, false);
        } finally {
          timing.llmMs += Date.now() - llmStart;
        }
        consecutiveApiErrors = 0; // reset on success
        consecutiveToolCallErrors = 0; // reset on success
      } catch (error) {
        if (signal.aborted) {
          markStopped();
          break;
        }
        const msg = error instanceof Error ? error.message : String(error);
        logger.error(`[CodeAgent] Model error: ${msg}`);

        const isToolUseFailed = msg.includes('tool_use_failed') || msg.includes('Failed to parse tool call');
        const isValidationFailed = msg.includes('Tool call validation failed') || msg.includes('did not match schema');

        if (isToolUseFailed || isValidationFailed) {
          // Tool-call errors are handled separately from generic API errors.
          // Reset the generic error counter — the tool correction loop has its own guard.
          consecutiveApiErrors = 0;
          consecutiveToolCallErrors++;

          if (consecutiveToolCallErrors >= MAX_CONSECUTIVE_TOOL_CALL_ERRORS) {
            logger.warn(`[CodeAgent] ${consecutiveToolCallErrors} consecutive tool-call failures — injecting strategy reset`);
            consecutiveToolCallErrors = 0;
            const lastMsg = messages[messages.length - 1];
            if (lastMsg && lastMsg.role !== 'assistant') {
              messages.push({ role: 'assistant', content: '' });
            }
            messages.push({
              role: 'user',
              content:
                'You have had repeated tool call failures. Stop and think about a different approach.\n\n' +
                `Valid tools: ${this.tools.map((t) => t.name).join(', ')}\n\n` +
                'Use simpler arguments. Avoid heredocs or complex shell constructs in bash — write to a temp file first if needed.',
            });
            continue;
          }

          // Conversation turn guard: for API-rejected calls (e.g. 400 tool_use_failed), the
          // model's assistant turn was never recorded. Injecting a user correction directly
          // would create an invalid user→user sequence. Add an empty assistant placeholder
          // so the structure is user→assistant→user before the correction lands.
          const lastMsg = messages[messages.length - 1];
          if (lastMsg && lastMsg.role !== 'assistant') {
            messages.push({ role: 'assistant', content: '' });
          }

          // --- Specific correction: edit_file missing new_string ---
          // gpt-oss-120b sometimes generates edit_file with old_string but forgets new_string.
          // The generic message doesn't help — we need to name the missing field explicitly.
          // This mirrors opencode's Zod validation which tells the model the exact field name.
          const isMissingNewString =
            msg.includes("missing properties: 'new_string'") ||
            msg.includes('missing properties: "new_string"') ||
            (msg.includes('edit_file') && msg.includes('missing propert') && msg.includes('new_string'));

          if (isMissingNewString) {
            logger.warn('[CodeAgent] edit_file missing new_string — injecting targeted correction');
            messages.push({
              role: 'user',
              content:
                'Your edit_file call failed: "new_string" is required but was not provided.\n\n' +
                'edit_file requires ALL THREE of these parameters:\n' +
                '  • file_path  — the absolute path to the file\n' +
                '  • old_string — the exact text to find\n' +
                '  • new_string — the replacement text (THIS IS WHAT YOU FORGOT)\n\n' +
                'Call edit_file again with all three parameters. ' +
                'new_string must contain the complete replacement for old_string.',
            });
            consecutiveToolCallErrors = 0;
            emptyResponseCount = 0; // fresh recovery budget after targeted guidance
            continue;
          }

          // Distinguish genuine output-token truncation from schema/argument errors.
          // Groq codes BOTH as tool_use_failed, so we inspect failed_generation directly:
          // a complete, parseable failed_generation means the JSON was NOT cut off (a schema
          // error); an unparseable one means it was truncated mid-content.
          const failedGenIsTruncated = (() => {
            try {
              const m = msg.match(/API error \(\d+\): (.+)/s);
              if (!m) return null;
              const body = JSON.parse(m[1]);
              const fg: string | undefined = body?.error?.failed_generation;
              if (typeof fg !== 'string') return null;
              try { JSON.parse(fg); return false; } // complete JSON → schema error, not truncation
              catch { return true; }                // cut-off JSON → truncated
            } catch { return null; }
          })();

          const mentionsFileTool = msg.includes('write_file') || msg.includes('edit_file');

          // --- Specific correction: schema / argument-name error (well-formed JSON, wrong args) ---
          // The tool call parsed fine but violated the schema (e.g. an unexpected or misspelled
          // argument name). Name the offending tool's exact parameters rather than mistaking it
          // for truncation or falling through to a generic strategy reset.
          const isSchemaArgError =
            failedGenIsTruncated === false &&
            (msg.includes('did not match schema') || msg.includes('missing propert'));

          if (isSchemaArgError) {
            let failedToolName = '';
            try {
              const m = msg.match(/API error \(\d+\): (.+)/s);
              if (m) {
                const body = JSON.parse(m[1]);
                const fg: string | undefined = body?.error?.failed_generation;
                if (fg) { const parsed = JSON.parse(fg); if (parsed?.name) failedToolName = parsed.name; }
              }
            } catch { /* ignore extraction errors */ }
            const tool = this.tools.find((t) => t.name === failedToolName);
            const expected = tool
              ? `${tool.name} accepts: ${Object.keys((tool.parameters.properties as Record<string, unknown>) ?? {}).join(', ')}` +
                ` (required: ${(tool.parameters.required ?? []).join(', ') || 'none'}).`
              : `Check the tool's required parameters and use their exact names.`;
            logger.warn(`[CodeAgent] schema/argument error for ${failedToolName || 'tool'} — injecting parameter correction`);
            messages.push({
              role: 'user',
              content:
                `Your ${failedToolName || 'tool'} call failed schema validation (wrong or missing arguments).\n\n` +
                `${expected}\n\n` +
                `Call it again using those exact parameter names.`,
            });
            consecutiveToolCallErrors = 0;
            emptyResponseCount = 0;
            continue;
          }

          // --- Specific correction: tool content too large (output token limit hit) ---
          // Only genuine truncation routes here: the provider explicitly failed to parse the call,
          // or failed_generation is present but cut off mid-content (unparseable JSON).
          const isContentTooLarge =
            mentionsFileTool &&
            (msg.includes('Failed to parse tool call') || failedGenIsTruncated === true);

          if (isContentTooLarge) {
            // Parse the actual tool name from failed_generation to distinguish write_file vs edit_file
            let failedToolName = msg.includes('edit_file') && !msg.includes('write_file') ? 'edit_file' : 'write_file';
            let targetFile = '';
            try {
              const jsonMatch = msg.match(/API error \(\d+\): (.+)/s);
              if (jsonMatch) {
                const errorBody = JSON.parse(jsonMatch[1]);
                const failedGen: string | undefined = errorBody?.error?.failed_generation;
                if (failedGen) {
                  const parsed = JSON.parse(failedGen);
                  if (parsed?.name) failedToolName = parsed.name; // authoritative source
                  const fp = parsed?.arguments?.file_path;
                  if (fp) targetFile = ` for \`${fp}\``;
                }
              }
            } catch { /* ignore extraction errors */ }
            const isEditFile = failedToolName === 'edit_file';

            truncationEvents++;
            logger.warn(`[CodeAgent] ${isEditFile ? 'edit_file' : 'write_file'}${targetFile} content truncated (exceeded output token limit) — asking model to write in stages`);
            const correctionContent = isEditFile
              ? `Your edit_file call${targetFile} failed: new_string was too large and the response was cut off mid-JSON.\n\n` +
                `MAXIMUM 20 LINES per edit_file call. Implement one function or section at a time:\n` +
                `  - Split the change into smaller pieces and call edit_file once per piece.\n` +
                `  - Never pass more than 20 lines as new_string.\n\n` +
                `Call edit_file now with a new_string of at most 20 lines.`
              : `Your write_file call${targetFile} failed: the file content was too large and was cut off mid-JSON.\n\n` +
                `Use the skeleton-first approach — write the file in stages:\n` +
                `  Stage 1: write_file — skeleton/scaffold ONLY (stubs, empty function bodies, TODO placeholders) — MAX 20 lines\n` +
                `  Stage 2+: edit_file — implement one function or section at a time (max 20 lines per call)\n` +
                `  Never implement more than one major section per call.\n\n` +
                `Start with Stage 1 NOW: write_file with just the bare skeleton (20 lines max).`;

            messages.push({ role: 'user', content: correctionContent });
            consecutiveToolCallErrors = 0;
            emptyResponseCount = 0; // reset so model has fresh recovery budget for staged CSS/JS edits
            continue;
          }

          // --- Attempt client-side repair (opencode's experimental_repairToolCall equivalent) ---
          // gpt-oss-120b sometimes emits <|channel|> tokens in tool names (e.g.
          // `functions<|channel|>analysis`). We extract the intended call from failed_generation
          // and remap it to the correct tool.
          const repaired = repairFailedToolCall(msg, this.tools);
          if (repaired) {
            const { toolName: repairedName, args: repairedArgs } = repaired;
            logger.warn(`[CodeAgent] Repaired tool call: ${repairedName} (original name contained invalid tokens)`);
            toolsUsed.push(repairedName);

            const ctx: CodeToolContext = {
              workspaceDir: this.workspace.getWorkspaceDir(),
              lsp: this.lsp,
              signal,
              depth: this.depth,
              maxDepth: this.maxDepth,
            };

            let toolResult: string;
            const tool = this.tools.find((t) => t.name === repairedName)!;
            try {
              toolResult = await tool.execute(repairedArgs, ctx);
            } catch (e) {
              toolResult = `Error executing ${repairedName}: ${e instanceof Error ? e.message : String(e)}`;
            }

            // Inject result as a user message — no assistant turn because the API rejected
            // the model's message before we received it.
            messages.push({
              role: 'user',
              content:
                `[The model's previous tool call was automatically repaired from an invalid name to \`${repairedName}\`]\n` +
                `<tool_result name="${repairedName}">\n${toolResult}\n</tool_result>`,
            });
            consecutiveToolCallErrors = 0; // repaired successfully — reset tool call error counter
            continue;
          }

          // --- Fallback: inject correction message so the model can self-correct ---
          const nameMatch = msg.match(/"name":\s*"([^"]+)"/);
          const toolName = nameMatch ? nameMatch[1] : 'unknown';
          logger.warn(`[CodeAgent] Tool call error (${toolName}), injecting correction — ${consecutiveToolCallErrors}/${MAX_CONSECUTIVE_TOOL_CALL_ERRORS}`);
          messages.push({
            role: 'user',
            content:
              `Your last tool call was rejected. Error: "${msg.substring(0, 300)}"\n\n` +
              `Valid tools: ${this.tools.map((t) => t.name).join(', ')}\n` +
              `Each tool requires specific parameters — call the tool again with the correct name and JSON arguments.\n\n` +
              `For bash commands with complex content (heredocs, multi-line scripts): write the script to a temp file first using write_file, then execute it with bash.`,
          });
          continue;
        }

        // For all other (non-tool-call) errors — genuine API/network failures
        consecutiveApiErrors++;
        if (consecutiveApiErrors >= MAX_CONSECUTIVE_API_ERRORS) {
          finalContent = `Error: ${msg}`;
          stopReason = 'model-error';
          break;
        }
        // Non-fatal: log and let the next iteration try again
        logger.warn(`[CodeAgent] API error ${consecutiveApiErrors}/${MAX_CONSECUTIVE_API_ERRORS}: ${msg}`);
        continue;
      }

      // A stop that raced with the response: act on nothing in it.
      if (signal.aborted) {
        markStopped();
        break;
      }

      // Wrap all post-API processing in a try/catch so an unexpected exception during tool
      // execution or message construction doesn't crash the entire chat() call.  Instead,
      // inject the error as a user message and let the model recover on the next iteration.
      let _postApiError = false;
      try {

      // Add assistant response to messages, preserving the full structure needed for the next turn.
      //
      // Three cases:
      //   1. Harmony mode: store rawHarmony string (contains <|call|> tokens the model needs).
      //   2. Standard tool-calling with tool calls: store content + tool_calls so subsequent
      //      role:'tool' results can be matched by tool_call_id (required by OpenAI-compatible APIs).
      //   3. Text-only response: store content as-is.
      const rawHarmony: string | undefined = (response as any).raw?.parsedHarmony?.rawResponse;
      if (rawHarmony) {
        messages.push({ role: 'assistant', content: rawHarmony });
      } else if (response.toolCalls && response.toolCalls.length > 0) {
        // Preserve tool_calls so tool results are properly matched in the next turn
        messages.push({
          role: 'assistant',
          content: response.content || null,
          tool_calls: response.toolCalls,
          // OpenRouter reasoning blocks must be echoed back unchanged for tool continuity
          ...(response.reasoningDetails ? { reasoning_details: response.reasoningDetails } : {}),
        });
      } else {
        messages.push({ role: 'assistant', content: response.content });
      }

      // Stream the visible (final-channel) text output if callback provided
      if (response.content && onChunk) {
        onChunk(response.content);
      }

      // ── In-loop context compaction ──────────────────────────────────────────
      // Check if we're approaching the context window limit and compact if needed.
      // Triggered at most once per iteration (compactedThisIteration flag), but can
      // fire again on a later iteration once growth re-crosses the threshold.
      // Only runs when: threshold > 0, orchestrator available, not already compacted
      // this iteration.
      //
      // Deliberately NOT gated on the response having tool calls: a model that's
      // starved for completion-token budget by a bloated prompt (spending its
      // whole budget "thinking" before it can emit a tool call, or even any
      // visible text) is EXACTLY the scenario compaction needs to rescue —
      // gating on tool calls here created a deadlock where a large context
      // would push the model into empty responses, and because empty responses
      // never carry tool calls, compaction could never fire to shrink the
      // context back down. The model would then just keep re-hitting the same
      // starved budget on every recovery-nudge retry and give up after
      // MAX_EMPTY_RESPONSES, even with abundant maxIterations remaining.
      const promptTokens = response.usage?.promptTokens ?? 0;
      if (
        compactAt > 0 &&
        promptTokens > compactAt &&
        !compactedThisIteration
      ) {
        logger.warn(
          `[CodeAgent] Context at ${promptTokens} tokens (threshold: ${compactAt}) — compacting in-loop history`,
        );
        compactedThisIteration = true;
        try {
          const compacted = await this.compactInLoopMessages(messages, systemPrompt);
          // Replace messages in-place, preserving the system prompt at index 0
          messages.splice(0, messages.length, ...compacted);
          logger.info(`[CodeAgent] In-loop compaction complete: ${messages.length} messages after compaction`);
        } catch (compactErr) {
          // Non-fatal: log and continue with uncompacted messages
          if (!signal.aborted) logger.error('[CodeAgent] In-loop compaction failed, continuing without compaction', compactErr);
        }
      }
      // ────────────────────────────────────────────────────────────────────────

      // No tool calls → model is done (or gave up)
      if (!response.toolCalls || response.toolCalls.length === 0) {
        // Detect a truncated XML tool call: the model started a <tool_call> block but the
        // response was cut off before </tool_call> (token limit hit mid-content).
        // The XML parser in parseHarmonyResponse requires the closing tag, so nothing was
        // extracted — but we can still detect the open tag and inject the staged-write correction.
        const truncatedXml =
          response.content &&
          response.content.includes('<tool_call>') &&
          !response.content.includes('</tool_call>');

        if (truncatedXml) {
          const isEditFile = response.content!.includes('edit_file') && !response.content!.includes('write_file');
          const fpMatch = response.content!.match(/<arg_key>file_path<\/arg_key>\s*<arg_value>([^<]+)<\/arg_value>/);
          const targetFile = fpMatch ? ` for \`${fpMatch[1]}\`` : '';
          truncationEvents++;
          logger.warn(`[CodeAgent] Truncated XML tool call${targetFile} — injecting staged-writing correction`);

          const correctionContent = isEditFile
            ? `Your edit_file call${targetFile} failed: the response was cut off before the tool call completed.\n\n` +
              `MAXIMUM 20 LINES per edit_file call. Implement one function or section at a time:\n` +
              `  - Split the change into smaller pieces and call edit_file once per piece.\n` +
              `  - Never pass more than 20 lines as new_string.\n\n` +
              `Call edit_file now with a new_string of at most 20 lines.`
            : `Your write_file call${targetFile} failed: the file content was too large and was cut off mid-response.\n\n` +
              `Use the skeleton-first approach — write the file in stages:\n` +
              `  Stage 1: write_file — skeleton/scaffold ONLY (stubs, empty function bodies, TODO placeholders) — MAX 20 lines\n` +
              `  Stage 2+: edit_file — implement one function or section at a time (max 20 lines per call)\n` +
              `  Never implement more than one major section per call.\n\n` +
              `Start with Stage 1 NOW: write_file with just the bare skeleton (20 lines max).`;

          messages.push({ role: 'user', content: correctionContent });
          emptyResponseCount = 0;
          continue;
        }

        if (!response.content && emptyResponseCount < MAX_EMPTY_RESPONSES) {
          // Model returned empty content with no tool calls.
          //
          // Two distinct causes look identical here but need different fixes:
          //   1. finishReason === 'length' — the model hit its max_tokens ceiling
          //      while still "thinking" and never got to emit a tool call or text.
          //      This is a completion-token-budget problem, not confusion — nudging
          //      with MORE instructions only adds prompt weight and makes the next
          //      attempt hit the same wall (or worse). The real fix is to shrink the
          //      context so more of the budget is left for actual output, so we force
          //      an immediate compaction here regardless of the normal token threshold.
          //   2. Anything else — the model is genuinely stuck/confused; a nudge is the
          //      right tool.
          const isLengthStarved = response.finishReason === 'length';
          if (isLengthStarved && !compactedThisIteration) {
            logger.warn(
              '[CodeAgent] Empty response with finishReason=length — model ran out of completion budget ' +
              'while thinking. Forcing context compaction instead of a text nudge.',
            );
            compactedThisIteration = true;
            try {
              const compacted = await this.compactInLoopMessages(messages, systemPrompt);
              messages.splice(0, messages.length, ...compacted);
              logger.info(`[CodeAgent] Forced compaction complete: ${messages.length} messages after compaction`);
            } catch (compactErr) {
              if (!signal.aborted) logger.error('[CodeAgent] Forced compaction failed, falling back to a recovery nudge', compactErr);
            }
          }

          // Inject an escalating recovery nudge and let it try again.
          emptyResponseCount++;
          logger.warn(
            `[CodeAgent] Empty response with no tool calls (${emptyResponseCount}/${MAX_EMPTY_RESPONSES}) — injecting recovery nudge`,
          );

          // Escalate urgency with each retry so the model doesn't keep ignoring it
          let nudgeContent: string;
          if (isLengthStarved) {
            nudgeContent =
              'Your last response ran out of space before producing any output — the context has now been ' +
              'compacted to free up room. Continue the task with a SHORT, direct next step:\n' +
              '- If you need to CREATE a file → call write_file now.\n' +
              '- If you need to EDIT a file → call edit_file directly (skip re-reading files you already read).\n' +
              '- If the task is already complete → provide a brief one-paragraph summary.';
          } else if (emptyResponseCount <= 2) {
            nudgeContent =
              'Your last response was empty. Please continue working on the task.\n\n' +
              '- If you need to CREATE a file → call write_file now.\n' +
              '- If you need to EDIT a file → call read_file then edit_file.\n' +
              '- If the task is already complete → provide a brief summary of what was done.';
          } else {
            nudgeContent =
              `IMPORTANT (attempt ${emptyResponseCount}/${MAX_EMPTY_RESPONSES}): Your response is empty again — you have not called any tools.\n\n` +
              `You MUST call a tool NOW. Do not output plain text without a tool call.\n` +
              `  • To CREATE a new file → call write_file immediately with the file content.\n` +
              `  • To EDIT an existing file → call edit_file with old_string and new_string.\n` +
              `  • To LIST files → call read_file on the directory.\n\n` +
              `Make a tool call in your very next response. Do not explain — just call the tool.`;
          }
          messages.push({ role: 'user', content: nudgeContent });
          continue;
        }
        finalContent = response.content || '[No response content]';
        break;
      }

      // ── Execute this turn's tool calls ──────────────────────────────────
      // Three phases (see src/core/tool-scheduler.ts):
      //   1. Pre-pass, in call order: parse args, run the doom-loop window and
      //      the consecutive-read counter, and decide a cutoff. Calls at or
      //      after the cutoff are never executed — but every tool_call_id the
      //      model issued still gets a tool-role response (a stub), or
      //      providers that validate parallel tool-calling strictly reject the
      //      next request ("incomplete parallel tool-call group").
      //   2. Execute the surviving calls with the scheduler: independent calls
      //      (reads, searches, edits to different files) run concurrently;
      //      conflicting/exclusive ones run alone, never reordered.
      //   3. Post-pass, in call order: push tool results, then stubs, then any
      //      instruction for the model — user notes always come AFTER the last
      //      tool result so the tool-call group stays contiguous.
      const turnCalls = response.toolCalls;
      timing.maxCallsPerResponse = Math.max(timing.maxCallsPerResponse, turnCalls.length);
      const scheduled: ScheduledCall<string>[] = [];
      let cutoff = turnCalls.length;
      let cutoffStub = '';
      let postBatchNote: string | null = null;

      for (let toolCallIndex = 0; toolCallIndex < turnCalls.length; toolCallIndex++) {
        const toolCall = turnCalls[toolCallIndex];
        const toolName = toolCall.function.name;
        let toolArgs: Record<string, unknown> = {};
        try {
          toolArgs = JSON.parse(toolCall.function.arguments);
        } catch {
          // malformed args
        }

        // Consecutive reads tracker — any non-read tool resets the streak
        if (toolName === 'read_file') {
          consecutiveReadCount++;
        } else {
          consecutiveReadCount = 0;
        }

        // Doom loop check — this call (and everything after it) is not executed.
        const callSig = `${toolName}:${JSON.stringify(toolArgs)}`;
        recentCalls.push(callSig);
        if (recentCalls.length > DOOM_LOOP_THRESHOLD) recentCalls.shift();

        if (
          recentCalls.length === DOOM_LOOP_THRESHOLD &&
          recentCalls.every((c) => c === recentCalls[0])
        ) {
          logger.warn(`[CodeAgent] Doom loop detected for tool: ${toolName}`);
          cutoff = toolCallIndex;
          cutoffStub = 'Skipped — doom loop detected, see the instruction that follows.';
          postBatchNote = `STOP: You are calling \`${toolName}\` with the same arguments repeatedly. This action is not making progress. Stop and reassess your approach — try a different strategy or report what is blocking you.`;
          break;
        }

        logger.tool(`[CodeAgent] Tool: ${toolName} ${formatToolCallArgs(toolArgs)}`, toolName, toolArgs);
        toolsUsed.push(toolName);
        scheduled.push(this.scheduleToolCall(toolCallIndex, toolCall.id, toolName, toolArgs));

        // Excessive reads nudge — this call still runs, everything after it is
        // skipped. Resets the count so the model gets a fresh budget.
        if (consecutiveReadCount >= MAX_CONSECUTIVE_READS) {
          logger.warn(`[CodeAgent] ${consecutiveReadCount} consecutive read_file calls without edits — nudging model to act`);
          consecutiveReadCount = 0;
          cutoff = toolCallIndex + 1;
          cutoffStub = 'Skipped — see the instruction that follows.';
          postBatchNote =
            `You have called read_file ${MAX_CONSECUTIVE_READS}+ times in a row without making any changes.\n\n` +
            `STOP READING — you have enough context. Make a concrete change NOW:\n` +
            `  • To ADD or CHANGE content in an existing file → call edit_file with old_string and new_string\n` +
            `  • To CREATE a new file → call write_file\n` +
            `  • If the task is fully complete → provide a final summary (no more tool calls needed)\n\n` +
            `Do NOT call read_file again until you have made at least one edit_file or write_file call.`;
          break;
        }
      }

      const batch = await runToolBatch(scheduled, {
        parallel: this.toolExecution.parallel,
        maxConcurrency: this.toolExecution.maxConcurrency,
        signal,
      });
      timing.toolMs += batch.stats.wallMs;
      timing.parallelSavedMs += Math.max(0, batch.stats.serialMs - batch.stats.wallMs);
      timing.toolBatches++;
      timing.maxBatchSize = Math.max(timing.maxBatchSize, batch.stats.maxGroupSize);
      if (signal.aborted) {
        // The results are of no further use: the turn ends here.
        markStopped();
        break;
      }
      if (batch.stats.maxGroupSize > 1) {
        logger.debug(
          `[CodeAgent] Ran ${scheduled.length} tool call(s) in ${batch.stats.groups} group(s): ` +
            `${batch.stats.wallMs}ms wall vs ${batch.stats.serialMs}ms serial`,
        );
      }

      for (const outcome of batch.outcomes) {
        const toolResult = outcome.skipped
          ? 'Skipped — the task was stopped before this call ran.'
          : outcome.result ?? `Error executing ${outcome.call.name}: ${outcome.error instanceof Error ? outcome.error.message : String(outcome.error)}`;
        messages.push(formatToolResult(outcome.call.id, outcome.call.name, toolResult));

        // Reset empty response budget after any productive (mutating) tool call.
        // This gives the model a fresh set of recovery nudges for each new work phase
        // (e.g., after writing the skeleton, it gets 4 more chances to add CSS/JS).
        if (!outcome.skipped && (outcome.call.name === 'write_file' || outcome.call.name === 'edit_file' || outcome.call.name === 'bash')) {
          emptyResponseCount = 0;
        }
      }
      for (const skipped of turnCalls.slice(cutoff)) {
        messages.push(formatToolResult(skipped.id, skipped.function.name, cutoffStub));
      }
      if (postBatchNote) {
        messages.push({ role: 'user', content: postBatchNote });
      }

      } catch (unexpectedError) {
        _postApiError = true;
        const errMsg = unexpectedError instanceof Error ? unexpectedError.message : String(unexpectedError);
        logger.error(`[CodeAgent] Unexpected error during tool processing: ${errMsg}`);
        messages.push({
          role: 'user',
          content: `An unexpected internal error occurred: "${errMsg}". Please try a different approach to continue the task.`,
        });
      }
      if (_postApiError) continue;
    }

    // Stopped during the last allowed step.
    if (signal.aborted && finalContent !== STOPPED_BY_USER) markStopped();

    if (!finalContent) {
      finalContent = '[Max iterations reached without a final response]';
      stopReason = 'max-iterations';
    }

    // Update conversation history (trim system prompt from what we store)
    const userMsg: Message = { role: 'user', content: userMessage };
    const assistantMsg: Message = { role: 'assistant', content: finalContent };
    this.history.push(userMsg, assistantMsg);

    // Auto-save after each exchange so conversations persist across sessions
    if (this.conversationManager) {
      await this.conversationManager.autoSave(
        this.history,
        this.workspace.getWorkspaceDir(),
        this.orchestrator,
        'code',
        turnTokenUsage(this.orchestrator.peekTurn()),
        {
          mcpServers: this._mcpServerNames,
          maxIterations: this.maxIterations,
          harness: this._harness,
        },
      );
    }

    timing.totalMs = Date.now() - turnStart;
    logger.info(
      `[CodeAgent] Turn timing: total ${timing.totalMs}ms, model ${timing.llmMs}ms, tools ${timing.toolMs}ms` +
        (timing.parallelSavedMs > 0 ? ` (parallel saved ${timing.parallelSavedMs}ms, max ${timing.maxBatchSize} concurrent)` : ''),
    );

    return { content: finalContent, toolsUsed, iterations, tokenUsage: this.orchestrator.getTokenUsage(), truncationEvents, stopReason, timing };
  }

  /**
   * Compact the live messages array when the context window is filling up.
   *
   * Strategy (mirrors opencode's compaction approach):
   * 1. Keep the system/developer prompt (index 0).
   * 2. Group the rest into rounds (a non-tool message + its immediately-following
   *    run of tool-result messages) via `splitRoundsForCompaction`, and cut strictly
   *    on round boundaries — never mid-round — so a tool_call can never be summarized
   *    away while the tool_result answering it survives in the kept tail, or vice
   *    versa. This holds regardless of message shape (standard tool-calling or
   *    Harmony mode) since the grouping only inspects `role`, not `tool_calls`.
   * 3. Replace bulky tool results with compact "[result summarised]" placeholders.
   * 4. If a ConversationManager is available, generate a structured summary of
   *    the condensed middle section and inject it as a single context message.
   *
   * This runs in-loop (mid-turn); the caller (`compactedThisIteration`) only
   * guards against compacting twice for the same response, not against
   * compacting again on a later iteration once growth re-crosses the threshold.
   */
  private async compactInLoopMessages(messages: Message[], systemPrompt: string): Promise<Message[]> {
    // Always keep: [0] system/developer prompt + last KEEP_RECENT_ROUNDS rounds.
    // A round count, not a raw message count — a single wide parallel tool-call
    // batch can itself contain more messages than any small fixed budget, so
    // counting rounds (not messages) is what keeps the cut round-boundary-safe
    // without needing a backward-walk correction pass.
    const KEEP_RECENT_ROUNDS = 5;

    const { recentMessages, middleMessages } = splitRoundsForCompaction(
      messages.slice(1), // messages[0] is always the system/developer prompt
      KEEP_RECENT_ROUNDS,
    );

    if (middleMessages.length === 0) {
      // Nothing meaningful to compact
      return messages;
    }

    const systemMsg: Message = { role: 'developer' as any, content: systemPrompt };

    // Build a structured compaction summary using the opencode template
    const conversationText = middleMessages
      .map((msg) => {
        if (msg.role === 'tool') {
          // Tool results — truncate to first 200 chars to save tokens in the summary prompt
          const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
          return `[Tool result]: ${content.substring(0, 200)}${content.length > 200 ? '...' : ''}`;
        }
        const role = msg.role === 'assistant' ? 'Assistant' : msg.role === 'user' ? 'User' : msg.role;
        const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
        return `${role}: ${content.substring(0, 300)}${content.length > 300 ? '...' : ''}`;
      })
      .join('\n\n');

    const directiveText = this.workspace.getDirectivePrompt();
    const directiveBlock = directiveText
      ? `WORKSPACE DIRECTIVE (prioritise retaining context aligned with this):\n${directiveText}\n\nWhen summarising, prioritise information that directly supports the directive above.\n\n---\n\n`
      : '';

    const compactionPrompt = `${directiveBlock}You are summarising a coding session to preserve context for the next agent turn.

Provide a structured summary following this exact template:

## Goal

[What goal(s) is the user trying to accomplish in this session?]

## Instructions

- [Important instructions the user gave that are still relevant]

## Discoveries

[Notable things learned during this conversation — file structures, patterns, errors encountered]

## Accomplished

[Work completed so far, work in progress, work remaining]

## Relevant files / directories

[Files that have been read, edited, or created — include full paths]

---

Conversation to summarise:
${conversationText}

Keep the summary concise but complete. Focus on what would help continue the work.`;

    let summaryContent: string;
    try {
      const summaryResponse = await this.orchestrator.chat({
        purpose: 'auxiliary',
        messages: [{ role: 'user', content: compactionPrompt }],
        temperature: 0.1,
        maxTokens: 1500,
      });
      summaryContent = summaryResponse.content.trim();
    } catch (err) {
      if (isAbortError(err)) throw err;
      // Fallback: strip middle tool results to their first line only
      logger.warn('[CodeAgent] Compaction summary failed, falling back to tool-result stripping');
      const stripped = middleMessages.map((msg) => {
        if (msg.role === 'tool') {
          const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
          const firstLine = content.split('\n')[0];
          return { ...msg, content: `${firstLine} [... result truncated for context compaction]` };
        }
        return msg;
      });
      return [systemMsg, ...stripped, ...recentMessages];
    }

    const summaryMessage: Message = {
      role: 'user',
      content:
        `[Context compacted — conversation history summarised to fit within context window]\n\n` +
        summaryContent +
        `\n\n[End of summary — continuing conversation...]`,
    };

    return [systemMsg, summaryMessage, ...recentMessages];
  }

  /** Clean up LSP servers and other resources. */
  async cleanup(): Promise<void> {
    // Only shutdown LSP if we own it (not a shared child-agent LSP)
    if (this.depth === 0) {
      await this.lsp.shutdown().catch(() => {});
    }
  }

  // ─── IAgent interface methods ─────────────────────────────────────────────

  getWorkspace(): WorkspaceManager {
    return this.workspace;
  }

  getMCPManager(): {
    getServerStatus(): Array<{ name: string; connected: boolean; enabled: boolean; toolCount: number }>;
    getClient(): { getAllTools(): Array<{ name: string; description: string }> };
  } {
    if (this._mcpManager) {
      const allowedNames = this._mcpServerNames;
      const fullManager = this._mcpManager;
      const builtinTools = this.tools.filter((t) => !t.name.includes('__'));
      return {
        getServerStatus: () => [
          // Always report the built-in code tools as the first entry
          { name: 'code-tools', connected: true, enabled: true, toolCount: builtinTools.length },
          // Then the opted-in MCP servers only
          ...fullManager.getServerStatus().filter((s) => allowedNames.includes(s.name)),
        ],
        getClient: () => ({
          getAllTools: () => [
            // Built-in code tools
            ...builtinTools.map((t) => ({ name: t.name, description: t.description })),
            // Opted-in MCP tools only
            ...fullManager.getClient().getAllTools().filter((t) =>
              allowedNames.some((n) => t.name.startsWith(`${n}__`)),
            ),
          ],
        }),
      };
    }

    // Fallback stub when no MCP manager is configured — reflects built-in tools only.
    const tools = this.tools;
    return {
      getServerStatus: () => [{
        name: 'code-tools',
        connected: true,
        enabled: true,
        toolCount: tools.length,
      }],
      getClient: () => ({
        getAllTools: () => tools.map((t) => ({ name: t.name, description: t.description })),
      }),
    };
  }

  /**
   * Stop the current run now: the in-flight model call and retry waits are
   * cancelled, running commands are killed, MCP calls are cancelled, queued tool
   * calls are skipped and child agents stop too. chat() then resolves with
   * stopReason 'stopped'.
   */
  stop(): void {
    this._turnAbort?.abort();
  }

  /** Classify a call for the scheduler. Unknown tools / failures ⇒ exclusive. */
  private accessFor(tool: ICodeTool | undefined, args: Record<string, unknown>): ToolAccess {
    if (!tool?.access) return EXCLUSIVE;
    try {
      return tool.access(args, { workspaceDir: this.workspace.getWorkspaceDir() });
    } catch {
      return EXCLUSIVE;
    }
  }

  /** Build the scheduler entry for one tool call. run() never throws. */
  private scheduleToolCall(
    index: number,
    id: string,
    toolName: string,
    toolArgs: Record<string, unknown>,
    toolset: readonly ICodeTool[] = this.tools,
  ): ScheduledCall<string> {
    const tool = toolset.find((t) => t.name === toolName);
    return {
      index,
      id,
      name: toolName,
      access: this.accessFor(tool, toolArgs),
      run: async (signal: AbortSignal): Promise<string> => {
        if (!tool) {
          return `Error: Unknown tool "${toolName}". Available tools: ${toolset.map((t) => t.name).join(', ')}`;
        }
        try {
          const ctx: CodeToolContext = {
            workspaceDir: this.workspace.getWorkspaceDir(),
            lsp: this.lsp,
            signal,
            depth: this.depth,
            maxDepth: this.maxDepth,
            spawnChildAgent: this.depth < this.maxDepth
              ? async (task, context) => {
                  const child = new CodeAgent({
                    orchestrator: this.orchestrator,
                    workspace: this.workspace,
                    maxIterations: this.maxIterations,
                    lspEnabled: true,
                    depth: this.depth + 1,
                    maxDepth: this.maxDepth,
                    toolExecution: this.toolExecution,
                    askUser: this._askUser,
                    readOnly: this.readOnly,
                    approve: this.approve,
                    deny: this.deny,
                  });
                  // Share the parent's LSP manager so servers don't restart
                  child.lsp = this.lsp;
                  const taskMsg = context ? `${task}\n\nContext: ${context}` : task;
                  const result = await child.chat(taskMsg);
                  return result.content;
                }
              : undefined,
          };
          return await tool.execute(toolArgs, ctx);
        } catch (e) {
          return `Error executing ${toolName}: ${e instanceof Error ? e.message : String(e)}`;
        }
      },
    };
  }

  resetConversation(): void {
    this.history = [];
    // Start a new stored conversation: without this the next autosave wrote the
    // new history over the previous conversation's file.
    this.conversationManager?.setCurrentConversationId(null);
    this.orchestrator.startConversation?.();
  }

  getConversationHistory(): Message[] {
    return this.history;
  }

  getConversationManager(): ConversationManager | null | undefined {
    return this.conversationManager;
  }

  async saveConversation(): Promise<string | null> {
    if (!this.conversationManager) return null;
    return this.conversationManager.saveConversation(
      this.history,
      this.workspace.getWorkspaceDir(),
      undefined,
      this.orchestrator,
      'code',
      undefined,
      {
        mcpServers: this._mcpServerNames,
        maxIterations: this.maxIterations,
        harness: this._harness,
      },
    );
  }

  async loadConversation(id: string): Promise<void> {
    if (!this.conversationManager) return;
    const conversation = await this.conversationManager.loadConversation(id);
    if (conversation) {
      this.history = conversation.messages;
      this.orchestrator.startConversation?.(id);
      // Restore the workspace this conversation was created in
      const savedWorkspace = conversation.metadata?.workspace;
      if (savedWorkspace && savedWorkspace !== this.workspace.getWorkspaceDir()) {
        try {
          await this.workspace.switchWorkspace(savedWorkspace);
          // Restart LSP for the new workspace root
          await this.lsp.shutdown().catch(() => {});
          this.lsp = new LspManager({
            root: savedWorkspace,
            enabled: true,
          });
          logger.info(`[CodeAgent] Workspace restored to: ${savedWorkspace}`);
        } catch (err) {
          logger.warn(`[CodeAgent] Could not restore workspace '${savedWorkspace}': ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  async listConversations(): Promise<Array<{ id: string; title?: string; updated: string | number; messageCount: number; workspace?: string; type?: string }>> {
    if (!this.conversationManager) return [];
    return this.conversationManager.listConversations('code');
  }

  getTokenUsage() {
    return this.orchestrator.getTokenUsage();
  }

  /** Get the code mode indicator for UI display. */
  static get indicator(): string {
    return CODE_MODE_INDICATOR;
  }
}
