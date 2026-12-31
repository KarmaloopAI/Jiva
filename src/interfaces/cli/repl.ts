/**
 * REPL (Read-Eval-Print Loop) for interactive chat with Jiva agent
 */

import inquirer from 'inquirer';
import * as readline from 'readline';
import chalk from 'chalk';
import { createSpinner } from './spinner.js';
import { readMessage } from './input.js';
import { toolLine } from './tool-line.js';
import { describeArgs, visible, type ApprovalAnswer, type Approvals } from '../../core/approval.js';
import { DualAgent } from '../../core/dual-agent.js';
import { logger } from '../../utils/logger.js';
import { formatForCLI } from '../../utils/markdown.js';
import type { IAgent } from '../../core/agent-interface.js';
import type { EvaluatorHarness } from '../../evaluator/harness.js';
import type { PersonaManager } from '../../personas/persona-manager.js';
import { loadSkillContent } from '../../personas/skill-loader.js';

export type { IAgent };

export interface REPLOptions {
  agent: IAgent;
  /**
   * When true (code mode + --plan flag), each user message triggers a plan-then-approve
   * flow before the agent executes. Only effective when the agent implements `plan()`.
   */
  planMode?: boolean;
  /**
   * When provided, each user message is processed through the harness instead of
   * calling agent.chat() directly. The harness runs the main agent then the evaluator.
   */
  harness?: EvaluatorHarness;
  /**
   * When provided, slash commands matching a skill name (e.g. /graphify) will load
   * that skill's SKILL.md and prepend its body to the next user message.
   */
  personaManager?: PersonaManager;
  /**
   * Called just before Ctrl+C at the prompt forces the process to exit because
   * cleanup took too long, so last words (the resume hint) still get printed.
   */
  onForcedExit?: () => void;
  /** With --ask: the questions are shown and answered here. */
  approvals?: Approvals;
  /** Print one line per tool call, for when the progress log is off. */
  toolLines?: boolean;
}

function exitRepl(rl: readline.Interface, onForcedExit?: () => void): void {
  process.stdout.write('\n');
  console.log(chalk.gray('Goodbye!\n'));
  // Close readline — fires 'close' → closeHandler → resolve(null) → loop breaks
  // → startREPL returns → index.ts runs agent.cleanup() → process.exit(0).
  rl.close();
  // Safety net: if the graceful cleanup chain doesn't reach process.exit(0) within
  // 500 ms (e.g. LSP shutdown stalls in code mode), force exit.
  // .unref() means the timer won't keep the process alive on its own.
  setTimeout(() => {
    onForcedExit?.();
    process.exit(0);
  }, 500).unref();
}

/** Anything but a clear yes is a no. */
export function parseApproval(line: string): ApprovalAnswer {
  const answer = line.trim().toLowerCase();
  if (answer === 'y' || answer === 'yes') return 'yes';
  if (answer === 'a' || answer === 'always') return 'always';
  return 'no';
}

/** Print a plan produced by agent.plan() for the user to approve. */
export function showPlan(planText: string): void {
  console.log(chalk.bold.cyan('\n── Implementation Plan ──────────────────────────────────────────\n'));
  console.log(formatForCLI(planText));
  console.log(chalk.bold.cyan('─────────────────────────────────────────────────────────────────\n'));
}

/** The message that asks the agent to carry out a plan the user approved. */
export function approvedPlanMessage(request: string, planText: string): string {
  return (
    `${request}\n\n` +
    `[The following implementation plan was reviewed and approved by the user. ` +
    `Implement it exactly as described.]\n\n${planText}`
  );
}

/** Print what an evaluator-harness run produced: the main agent's answer, then the evaluation. */
export function printHarnessResult(harnessResult: import('../../evaluator/types.js').HarnessResult, write: (...args: unknown[]) => void = console.log): void {
  write(chalk.bold.green('\nJiva:'));
  write(formatForCLI(harnessResult.mainAgentResponse));
  write(chalk.gray(`[Iterations: ${harnessResult.mainAgentIterations}]`));

  const ev = harnessResult.evaluation;
  write('');
  const inconclusive = !ev.passed && ev.gaps.length === 0;
  if (ev.passed) {
    write(
      chalk.bold.green('⚡ Evaluation: ') +
      chalk.green(`✓ Passed`) +
      chalk.gray(` — ${ev.nudgesSent} nudge(s), ${ev.cyclesRan} cycle(s)`),
    );
  } else if (inconclusive) {
    write(
      chalk.bold.yellow('⚡ Evaluation: ') +
      chalk.yellow(`~ Inconclusive`) +
      chalk.gray(` after ${ev.cyclesRan} cycle(s), ${ev.nudgesSent} nudge(s)`),
    );
  } else {
    write(
      chalk.bold.magenta('⚡ Evaluation: ') +
      chalk.red(`✗ ${ev.gaps.length} gap(s) remain`) +
      chalk.gray(` after ${ev.cyclesRan} cycle(s), ${ev.nudgesSent} nudge(s)`),
    );
    for (const gap of ev.gaps) {
      write(chalk.red(`  • ${gap}`));
    }
  }
  if (ev.summary) {
    write(chalk.gray(`  ${ev.summary}`));
  }

  if (harnessResult.mainAgentTokenUsage) {
    const mtu = harnessResult.mainAgentTokenUsage;
    write(chalk.gray(`  Main tokens: ${k(mtu.promptTokens)}p / ${k(mtu.completionTokens)}c = ${k(mtu.totalTokens)} total`));
  }
  if (harnessResult.evaluatorTokenUsage) {
    const etu = harnessResult.evaluatorTokenUsage;
    write(chalk.gray(`  Eval tokens: ${k(etu.promptTokens)}p / ${k(etu.completionTokens)}c = ${k(etu.totalTokens)} total`));
  }
  write('');
}

export async function startREPL(options: REPLOptions): Promise<void> {
  const { agent, planMode = false, harness, personaManager, onForcedExit, approvals, toolLines = false } = options;

  console.log(chalk.bold.cyan('\n∞ Jiva Agent - Interactive Mode\n'));
  console.log(chalk.gray('Type your message and press Enter. Type /help for commands or /exit to quit.\n'));

  // Show workspace info
  const workspace = agent.getWorkspace();
  console.log(chalk.gray(`Workspace: ${workspace.getWorkspaceDir()}`));

  if (workspace.hasDirective()) {
    console.log(chalk.gray('✓ Directive loaded'));
  }

  // Show MCP servers
  const mcpManager = agent.getMCPManager();
  const serverStatus = mcpManager.getServerStatus();
  const connectedServers = serverStatus.filter(s => s.connected);

  if (connectedServers.length > 0) {
    console.log(chalk.gray(`MCP Servers: ${connectedServers.map(s => s.name).join(', ')}`));

    const totalTools = connectedServers.reduce((sum, s) => sum + s.toolCount, 0);
    console.log(chalk.gray(`Available tools: ${totalTools}`));
  }

  console.log('');

  // Use readline WITHOUT terminal mode so it never calls setRawMode.
  // With terminal: false, Ctrl+C is delivered as a normal process SIGINT
  // (the OS handles it in cooked mode) instead of being intercepted by
  // readline's raw-mode key scanner.  This eliminates the "extra keypress
  // after exit" caused by readline leaving the TTY in a dirty state.
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: false,
  });

  // Track whether the agent is currently running so the SIGINT handler
  // knows whether to exit (idle) or stop the agent (busy).
  let agentRunning = false;
  // When an agent turn is in progress this is set to a function that gracefully
  // stops the running agent.  Cleared to null in the finally block.
  let stopCurrentAgent: (() => void) | null = null;

  // Set while a pasted block waits for Enter.
  let dropPaste: (() => void) | null = null;

  // With terminal: false, Ctrl+C sends process-level SIGINT (not rl 'SIGINT').
  let lastSigint = 0;
  const sigintHandler = () => {
    // The `when-exit` dependency re-sends the first SIGINT, so one Ctrl+C can
    // arrive twice; the echo must not exit after the first one dropped a paste.
    const now = Date.now();
    const echo = now - lastSigint < 100;
    lastSigint = now;
    if (echo) return;
    if (stopCurrentAgent) {
      // Agent is mid-turn — ask it to stop gracefully.
      stopCurrentAgent();
    } else if (dropPaste) {
      console.log(chalk.gray('\nPaste dropped.\n'));
      dropPaste();
    } else {
      // Idle at the prompt — exit cleanly.
      exitRepl(rl, onForcedExit);
    }
  };
  process.on('SIGINT', sigintHandler);

  // Input can end while the agent is still answering (Ctrl+D, or the end of
  // piped input). 'close' has fired by the next prompt, so waiting for it would
  // never return: Node then exited silently, skipping cleanup and the resume hint.
  let inputClosed = false;
  rl.once('close', () => { inputClosed = true; });

  async function askForInput(): Promise<string | null> {
    if (inputClosed) return null;
    process.stdout.write(chalk.bold.blue('You: '));
    let held = false;
    const message = await readMessage(rl, {
      paste: Boolean(process.stdin.isTTY),
      onHold: drop => {
        dropPaste = drop;
        if (held) return;
        held = true;
        console.log(chalk.gray('\n[Pasted text. Press Enter to send, Ctrl+C to drop]'));
      },
    });
    dropPaste = null;
    return message;
  }

  // The turn's spinner, stopped while a question is on screen.
  let turnSpinner: ReturnType<typeof createSpinner> | null = null;
  // While true, typed lines answer a question; otherwise, mid-turn, they go nowhere.
  let asking = false;
  const reportUnsent = (line: string) => {
    if (asking || !process.stdin.isTTY || !line.trim()) return;
    const wasSpinning = turnSpinner?.isSpinning ?? false;
    turnSpinner?.stop();
    const shown = visible(line.length > 60 ? `${line.slice(0, 60)}...` : line);
    console.log(chalk.yellow(`\nNot sent, Jiva was still working: ${shown}`));
    if (wasSpinning) turnSpinner?.start();
  };
  if (toolLines) {
    logger.setToolListener((name, args) => {
      const wasSpinning = turnSpinner?.isSpinning ?? false;
      turnSpinner?.stop();
      console.log(chalk.gray(toolLine(name, args, agent.getWorkspace().getWorkspaceDir(), process.stdout.columns)));
      if (wasSpinning) turnSpinner?.start();
    });
  }
  approvals?.setPrompt(async ({ tool, args }, signal) => {
    const wasSpinning = turnSpinner?.isSpinning ?? false;
    turnSpinner?.stop();
    console.log(chalk.bold.yellow(`\nJiva wants to run ${visible(tool)}`));
    console.log(describeArgs(args));
    process.stdout.write(chalk.yellow('Allow? [y]es, [a]lways for this tool, [N]o: '));
    asking = true;
    const answer = await new Promise<string>(resolve => {
      if (inputClosed) return resolve('');
      const done = (line: string) => {
        rl.removeListener('line', done);
        rl.removeListener('close', closed);
        signal?.removeEventListener('abort', closed);
        resolve(line);
      };
      const closed = () => done('');
      rl.on('line', done);
      rl.on('close', closed);
      signal?.addEventListener('abort', closed, { once: true });
    });
    asking = false;
    if (wasSpinning && !signal?.aborted) turnSpinner?.start();
    return parseApproval(answer);
  });

  // Skill body to prepend to the next user message after a /skill-name command.
  let pendingSkillBody: string | null = null;
  // When user types `/skill <request>` inline, bypass the next askForInput and use this instead.
  let pendingInlineMessage: string | null = null;

  // REPL loop
  while (true) {
    let message: string | null;
    if (pendingInlineMessage !== null) {
      message = pendingInlineMessage;
      pendingInlineMessage = null;
    } else {
      message = await askForInput();
    }

    // stdin closed (EOF / pipe ended) — exit cleanly
    if (message === null) break;

    const trimmedMessage = message.trim();

    // Handle commands with / prefix
    if (trimmedMessage.startsWith('/')) {
      const command = trimmedMessage.substring(1).toLowerCase();

      if (command === 'exit' || command === 'quit') {
        console.log(chalk.gray('\nGoodbye!\n'));
        break;
      }

      if (command === 'help') {
        showHelp();
        continue;
      }

      if (command === 'reset') {
        agent.resetConversation();
        console.log(chalk.yellow('\n✓ Conversation reset\n'));
        continue;
      }

      if (command === 'compact') {
        const spinner = createSpinner({ text: 'Compacting conversation...' }).start();
        try {
          const r = await agent.compact();
          spinner.stop();
          console.log(chalk.yellow(`\n✓ Context compacted: ${k(r.beforeTokens)} → ${k(r.afterTokens)} tokens (${r.beforeMessages} → ${r.afterMessages} messages)\n`));
        } catch (e) {
          spinner.stop();
          console.log(chalk.red(`\n✗ Compaction failed: ${e instanceof Error ? e.message : String(e)}\n`));
        }
        continue;
      }

      if (command === 'history') {
        showHistory(agent);
        continue;
      }

      if (command === 'tools') {
        showTools(agent);
        continue;
      }

      if (command === 'servers') {
        showServers(agent);
        continue;
      }

      if (command === 'save') {
        await handleSaveConversation(agent);
        continue;
      }

      if (command === 'load') {
        await handleLoadConversation(agent, rl);
        continue;
      }

      if (command === 'list') {
        await handleListConversations(agent);
        continue;
      }

      // Try to match a skill name (e.g. /graphify or /graphify <inline-request>)
      if (personaManager) {
        const [skillName] = command.split(/\s+/);
        const allSkills = [
          ...personaManager.getActiveSkills(),
          ...personaManager.getStandaloneSkills(),
        ];
        const skill = allSkills.find((s) => s.metadata.name === skillName);
        if (skill) {
          await loadSkillContent(skill);
          pendingSkillBody = skill.content ?? null;
          // From the message as typed: `command` is lower-cased.
          const inlineRequest = trimmedMessage.slice(1).replace(/^\s*\S+/, '').trim();
          if (inlineRequest) {
            pendingInlineMessage = inlineRequest;
            console.log(chalk.cyan(`\n✓ Skill "${skill.metadata.name}" loaded\n`));
          } else {
            console.log(chalk.cyan(`\n✓ Skill "${skill.metadata.name}" loaded — enter your request:\n`));
          }
          continue;
        }
      }

      // A pasted block that happens to start with "/" (a path, a log) is a message.
      if (!trimmedMessage.includes('\n')) {
        console.log(chalk.red(`\n✗ Unknown command: /${command}`));
        console.log(chalk.gray('Type /help for available commands\n'));
        continue;
      }
    }

    if (!trimmedMessage) {
      continue;
    }

    // ── Skill body injection — prepend loaded skill instructions ──────────
    let messageToSend = trimmedMessage;
    if (pendingSkillBody) {
      messageToSend = `${pendingSkillBody}\n\n---\n\n${trimmedMessage}`;
      pendingSkillBody = null;
    }

    // ── Plan-then-approve flow (code mode + --plan flag) ───────────────────

    if (planMode && typeof (agent as any).plan === 'function') {
      const planSpinner = createSpinner({ text: 'Exploring codebase and generating plan...', discardStdin: false }).start();
      turnSpinner = planSpinner;
      let planText = '';
      try {
        planText = await (agent as any).plan(trimmedMessage);
        planSpinner.stop();
      } catch (e) {
        planSpinner.stop();
        console.log(chalk.red('\n✗ Planning failed:'), e instanceof Error ? e.message : String(e));
        console.log('');
        continue;
      }

      showPlan(planText);

      rl.pause();
      const { approved } = await inquirer.prompt([{
        type: 'confirm',
        name: 'approved',
        message: chalk.bold('Implement this plan?'),
        default: true,
        prefix: '',
      }]);
      rl.resume();

      if (!approved) {
        console.log(chalk.gray('\nCancelled. Refine your request and try again.\n'));
        continue;
      }

      // Inject the approved plan so the agent knows what to implement
      messageToSend = approvedPlanMessage(trimmedMessage, planText);
      console.log('');
    }

    // ── Execute ─────────────────────────────────────────────────────────────
    const spinner = createSpinner({ text: 'Thinking...', discardStdin: false }).start();
    turnSpinner = spinner;

    // readline intercepts Ctrl+C (raw mode), so process-level SIGINT won't
    // fire — use stopCurrentAgent instead, dispatched from rl.on('SIGINT').
    agentRunning = true;
    rl.on('line', reportUnsent);
    stopCurrentAgent = () => {
      spinner.text = chalk.yellow('Stopping…');
      if (harness) {
        harness.stop();
      } else {
        agent.stop();
      }
    };

    try {
      if (harness) {
        // ── Harness mode: main agent + evaluator ─────────────────────────
        spinner.text = 'Main agent processing…';
        const harnessResult = await harness.run(messageToSend, undefined, () => {
          spinner.text = 'Evaluator checking…';
        });

        spinner.stop();
        printHarnessResult(harnessResult);
      } else {
        // ── Standard mode ────────────────────────────────────────────────
        // The agent may hit its step limit before finishing. When it does we let
        // the user decide whether to keep going, resuming with the same history.
        let turnMessage = messageToSend;
        while (true) {
          const response = await agent.chat(turnMessage);

          spinner.stop();

          console.log(chalk.bold.green('\nJiva:'));

          // Render markdown for prettier output
          const formattedContent = formatForCLI(response.content);
          console.log(formattedContent);

          if (!toolLines && response.toolsUsed.length > 0) {
            console.log(chalk.gray(`\n[Used tools: ${response.toolsUsed.join(', ')}]`));
          }

          console.log(chalk.gray(`[Iterations: ${response.iterations}]`));

          if (response.turnUsage || response.tokenUsage) {
            console.log(chalk.gray(formatUsageLine(response)));
          }

          console.log('');

          // Ran out of steps before finishing — offer to continue.
          if (response.stopReason !== 'max-iterations') break;

          rl.pause();
          asking = true;
          const { choice } = await inquirer.prompt([{
            type: 'list',
            name: 'choice',
            message: chalk.yellow('Jiva reached its step limit before finishing this task.'),
            choices: [
              { name: 'Continue working…', value: 'continue' },
              { name: 'Stop for now', value: 'stop' },
            ],
            default: 'continue',
            prefix: '',
          }]);
          rl.resume();
          asking = false;

          if (choice !== 'continue') break;

          turnMessage =
            'Continue working on the task. Resume exactly where you left off and complete the remaining steps.';
          spinner.start(chalk.gray('Continuing…'));
        }
      }
    } catch (error) {
      spinner.stop();
      console.log(chalk.red('\n✗ Error:'), error instanceof Error ? error.message : String(error));
      console.log('');
    } finally {
      agentRunning = false;
      stopCurrentAgent = null;
      asking = false;
      rl.removeListener('line', reportUnsent);
    }
  }

  // Remove the SIGINT handler so it doesn't leak into caller code.
  process.removeListener('SIGINT', sigintHandler);
  logger.setToolListener(null);
  rl.close();
}

function showHelp() {
  console.log(chalk.bold('\nAvailable Commands:'));
  console.log('  /exit, /quit   - Exit the REPL');
  console.log('  /help          - Show this help message');
  console.log('  /reset         - Reset conversation history');
  console.log('  /history       - Show conversation history');
  console.log('  /compact       - Summarise older turns to shrink the context');
  console.log('  /tools         - Show available tools');
  console.log('  /servers       - Show MCP server status');
  console.log('  /save          - Save current conversation');
  console.log('  /load          - Load a saved conversation');
  console.log('  /list          - List all saved conversations');
  console.log(chalk.gray('  To pick one up from the shell: jiva chat --resume <id> (or jiva run --resume <id> "<prompt>")'));
  console.log('');
  console.log(chalk.bold('Skills (from ~/.claude/skills/ or active persona):'));
  console.log('  /<skill-name>  - Load a skill and enter your request (e.g. /graphify)');
  console.log('');
  console.log(chalk.bold('Harness Modes (CLI flag):'));
  console.log('  --harness evaluator  Pair a supervisor agent that validates completion');
  console.log('');
}

function showHistory(agent: IAgent) {
  const history = agent.getConversationHistory();

  console.log(chalk.bold('\nConversation History:'));

  history.forEach((msg, index) => {
    const roleColor =
      msg.role === 'user' ? chalk.blue :
      msg.role === 'assistant' ? chalk.green :
      msg.role === 'system' ? chalk.gray :
      chalk.yellow;

    const content = typeof msg.content === 'string'
      ? msg.content.substring(0, 100) + (msg.content.length > 100 ? '...' : '')
      : '[complex content]';

    console.log(`${index + 1}. ${roleColor(msg.role)}: ${content}`);
  });

  console.log('');
}

function showTools(agent: IAgent) {
  const tools = agent.getMCPManager().getClient().getAllTools();

  console.log(chalk.bold(`\nAvailable Tools (${tools.length}):`));

  if (tools.length === 0) {
    console.log(chalk.gray('  No tools available'));
  } else {
    tools.forEach(tool => {
      console.log(`  ${chalk.cyan(tool.name)}: ${tool.description}`);
    });
  }

  console.log('');
}

function showServers(agent: IAgent) {
  const serverStatus = agent.getMCPManager().getServerStatus();

  console.log(chalk.bold('\nMCP Servers:'));

  if (serverStatus.length === 0) {
    console.log(chalk.gray('  No servers configured'));
  } else {
    serverStatus.forEach(server => {
      const status = server.connected ? chalk.green('✓') : chalk.red('✗');
      const enabled = server.enabled ? '' : chalk.gray(' (disabled)');

      console.log(`  ${status} ${server.name}: ${server.toolCount} tools${enabled}`);
    });
  }

  console.log('');
}

async function handleSaveConversation(agent: IAgent) {
  const conversationManager = agent.getConversationManager();

  if (!conversationManager) {
    console.log(chalk.red('\n✗ Conversation manager not initialized'));
    console.log('');
    return;
  }

  try {
    const id = await agent.saveConversation();
    console.log(chalk.green(`\n✓ Conversation saved: ${id}`));
    console.log('');
  } catch (error) {
    console.log(chalk.red('\n✗ Failed to save conversation:'), error instanceof Error ? error.message : String(error));
    console.log('');
  }
}

async function handleLoadConversation(agent: IAgent, rl: readline.Interface) {
  const conversationManager = agent.getConversationManager();

  if (!conversationManager) {
    console.log(chalk.red('\n✗ Conversation manager not initialized'));
    console.log('');
    return;
  }

  try {
    const conversations = await agent.listConversations();

    if (conversations.length === 0) {
      console.log(chalk.yellow('\nNo saved conversations found'));
      console.log('');
      return;
    }

    // Show list of conversations
    console.log(chalk.bold('\nSaved Conversations:'));
    conversations.forEach((conv, index) => {
      const date = new Date(conv.updated).toLocaleString();
      const title = conv.title || 'Untitled Conversation';
      console.log(`  ${index + 1}. ${chalk.cyan(title)}`);
      const wsHint = conv.workspace ? ` • ${chalk.gray(conv.workspace)}` : '';
      console.log(`     ${chalk.gray(date)} • ${chalk.gray(`${conv.messageCount} messages`)}${wsHint}`);
    });
    console.log('');

    // Ask which one to load — pause the main readline so inquirer can take stdin
    rl.pause();
    const { selection } = await inquirer.prompt([
      {
        type: 'list',
        name: 'selection',
        message: 'Select conversation to load:',
        choices: [
          ...conversations.map((conv, index) => ({
            name: `${index + 1}. ${conv.title || 'Untitled'} (${new Date(conv.updated).toLocaleString()})`,
            value: conv.id,
          })),
          { name: 'Cancel', value: null },
        ],
      },
    ]);
    rl.resume();

    if (selection) {
      const selectedConv = conversations.find(c => c.id === selection);
      await agent.loadConversation(selection);
      console.log(chalk.green(`\n✓ Conversation loaded`));
      if (selectedConv?.workspace) {
        const currentWorkspace = agent.getWorkspace().getWorkspaceDir();
        if (selectedConv.workspace !== currentWorkspace) {
          console.log(chalk.cyan(`  ↳ Workspace restored: ${selectedConv.workspace}`));
        }
      }
      console.log('');
    }
  } catch (error) {
    console.log(chalk.red('\n✗ Failed to load conversation:'), error instanceof Error ? error.message : String(error));
    console.log('');
  }
}

async function handleListConversations(agent: IAgent) {
  const conversationManager = agent.getConversationManager();

  if (!conversationManager) {
    console.log(chalk.red('\n✗ Conversation manager not initialized'));
    console.log('');
    return;
  }

  try {
    const conversations = await agent.listConversations();

    if (conversations.length === 0) {
      console.log(chalk.yellow('\nNo saved conversations found'));
      console.log('');
      return;
    }

    console.log(chalk.bold(`\nSaved Conversations (${conversations.length}):`));

    conversations.forEach((conv, index) => {
      const date = new Date(conv.updated).toLocaleString();
      const title = conv.title || 'Untitled Conversation';
      const typeBadge = conv.type === 'code' ? chalk.magenta(' [code]') : chalk.gray(' [chat]');
      console.log(`\n${index + 1}. ${chalk.cyan.bold(title)}${typeBadge}`);
      console.log(`   ${chalk.gray(conv.id)}`);
      console.log(`   Updated: ${chalk.gray(date)}`);
      console.log(`   Messages: ${chalk.gray(conv.messageCount.toString())}`);
      if (conv.workspace) {
        console.log(`   Workspace: ${chalk.gray(conv.workspace)}`);
      }
    });

    console.log('');
  } catch (error) {
    console.log(chalk.red('\n✗ Failed to list conversations:'), error instanceof Error ? error.message : String(error));
    console.log('');
  }
}

const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** "$0.012", "₹0.45", or both: the two currencies are never added together. */
function formatCosts(usd?: number, inr?: number): string {
  const f = (symbol: string, v?: number) =>
    typeof v === 'number' ? `${symbol}${v !== 0 && v < 0.01 ? v.toPrecision(2) : v.toFixed(3)}` : '';
  return [f('$', usd), f('₹', inr)].filter(Boolean).join(' + ');
}

/** One-line usage summary: this turn's tokens + cost (with its source), context size, session total. */
function formatUsageLine(response: {
  turnUsage?: import('../../models/token-tracker.js').TurnUsage;
  tokenUsage?: import('../../models/token-tracker.js').TokenUsageSnapshot;
  contextTokens?: number;
}): string {
  const parts: string[] = [];
  const t = response.turnUsage;
  if (t) {
    const cached = t.cachedTokens ? ` (${k(t.cachedTokens)} cached)` : '';
    const est = t.estimated ? ' ~est' : '';
    let cost = '';
    const amounts = formatCosts(t.costUsd, t.costInr);
    if (amounts) {
      const src = t.costSource === 'provider' ? '' : t.costSource === 'catalog' ? ' price list' : t.costSource === 'config' ? ' your price' : ' mixed';
      cost = ` · ${amounts}${src}`;
    } else {
      cost = ' · cost unknown';
    }
    parts.push(`turn: ${k(t.promptTokens)} in${cached} + ${k(t.completionTokens)} out${est}${cost}`);
  }
  if (typeof response.contextTokens === 'number') parts.push(`context: ${k(response.contextTokens)}`);
  if (response.tokenUsage) {
    const spent = formatCosts(response.tokenUsage.totalCostUsd || undefined, response.tokenUsage.totalCostInr);
    const total = spent ? ` / ${spent}` : '';
    parts.push(`session: ${k(response.tokenUsage.totalTokens)}${total}`);
  }
  return `[${parts.join(' · ')}]`;
}
