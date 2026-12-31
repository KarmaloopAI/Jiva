#!/usr/bin/env node

/**
 * Jiva CLI Entry Point
 */

import { Command } from 'commander';
import chalk from 'chalk';
import inquirer from 'inquirer';
import { configManager, ConfigManager } from '../../core/config.js';
import { runSetupWizard, updateConfiguration } from './setup-wizard.js';
import { startREPL, showPlan, approvedPlanMessage, printHarnessResult } from './repl.js';
import { addSessionOptions, createSession, resumeCommand, CliUsageError, ModelConnectionError, type SessionOptions } from './session.js';
import type { IAgent } from '../../core/agent-interface.js';
import { runChecks, formatChecks, exitCode, whichOnPath, dirIsWritable, summarize, type DoctorDeps } from './doctor.js';
import { createModelClient } from '../../models/model-client.js';
import { modelClientConfigFromStored } from '../../models/client-config.js';
import { MCPClient } from '../../mcp/client.js';
import { existsSync } from 'fs';
import { argvWithDefaultCommand } from './argv.js';
import { stdinKind, firstByteTimeoutMs, readPipedInput, promptWithInput } from './stdin.js';
import { parseOutputFormat, runResultFromChat, runResultFromHarness, runResultFromError, formatRunResult, modelFailureOf, type RunResult } from './run-output.js';
import { logger } from '../../utils/logger.js';
import { orchestrationLogger } from '../../utils/orchestration-logger.js';
import { ModelError } from '../../utils/errors.js';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Read package.json for version
const packageJson = JSON.parse(
  readFileSync(join(__dirname, '../../../package.json'), 'utf-8')
);

// Surface a one-time config migration (old ~/Library/Preferences/jiva-nodejs
// or platform-equivalent config.json → ~/.jiva/config.json), if one just
// happened. configManager's construction above already ran the migration;
// this only prints the result.
if (ConfigManager.lastMigrationMessage) {
  console.log(chalk.yellow(`\n⚠  ${ConfigManager.lastMigrationMessage}\n`));
}

/** Print an OpenRouter routing block (used by `jiva config --show`). */
function printOpenRouterRouting(or: import('../../models/openrouter.js').OpenRouterConfig | undefined): void {
  if (!or) return;
  if (or.providerOrder?.length) {
    console.log(chalk.gray('  Provider order:'), or.providerOrder.map((p, i) => `${i + 1}. ${p}`).join('  '));
  }
  if (or.allowFallbacks !== undefined) {
    console.log(chalk.gray('  Allow fallbacks:'), or.allowFallbacks ? 'Yes' : 'No (strict)');
  }
  if (or.only?.length) console.log(chalk.gray('  Only:'), or.only.join(', '));
  if (or.ignore?.length) console.log(chalk.gray('  Ignore:'), or.ignore.join(', '));
  if (or.sort) console.log(chalk.gray('  Sort:'), or.sort);
  if (or.modelFallbacks?.length) console.log(chalk.gray('  Model fallbacks:'), or.modelFallbacks.join(', '));
}

/** Shut a chat/run session down and say where its log went. */
async function endSession(agent: IAgent, harness?: { cleanup(): Promise<void> }): Promise<void> {
  if (harness) {
    await harness.cleanup();
  } else {
    await agent.cleanup();
  }
  orchestrationLogger.close();
  const logPath = orchestrationLogger.getLogFilePath();
  if (logPath) {
    logger.info(`Orchestration log saved to: ${logPath}`);
  }
}

/** Report a failed chat/run session and exit 1. Usage and model errors get one line, not a stack trace. */
function failSession(label: string, error: unknown): never {
  if (error instanceof ModelConnectionError) {
    // Already reported, with the endpoint and a hint.
  } else if (error instanceof CliUsageError) {
    console.log(chalk.red(`✗ ${error.message}\n`));
  } else if (error instanceof ModelError) {
    logger.debug(error.stack ?? '');
    console.log(chalk.red(`✗ ${error.message}\n`));
  } else if (error instanceof Error && error.name === 'ExitPromptError') {
    // Ctrl+C or end of input at a question.
    const hint = configManager.isConfigured() ? '' : " Run 'jiva setup' when you're ready.";
    console.log(chalk.yellow(`\nCancelled.${hint}\n`));
  } else {
    logger.error(label, error);
  }
  orchestrationLogger.close();
  process.exit(1);
}

/**
 * `jiva run --plan`: show the plan, and return the message that carries it out
 * once approved, or null when it isn't. Approving needs a terminal, so without
 * one the plan is only shown.
 */
async function planForRun(agent: IAgent, prompt: string): Promise<string | null> {
  const planner = agent as IAgent & { plan?: (request: string) => Promise<string> };
  if (typeof planner.plan !== 'function') return prompt;

  logger.info('Exploring codebase and generating plan...');
  const planText = await planner.plan(prompt);
  showPlan(planText);

  if (!process.stdin.isTTY) {
    console.log(chalk.yellow('Not carrying out the plan: approving it needs a terminal. Run again without --plan to carry out the request.\n'));
    return null;
  }
  const { approved } = await inquirer.prompt([{
    type: 'confirm',
    name: 'approved',
    message: chalk.bold('Implement this plan?'),
    default: true,
    prefix: '',
  }]);
  if (!approved) {
    console.log(chalk.gray('\nCancelled.\n'));
    return null;
  }
  console.log('');
  return approvedPlanMessage(prompt, planText);
}

const program = new Command();
program
  .option('--condensing-threshold <number>', 'Condensing threshold for agent', parseInt);

program
  .name('jiva')
  .description('Versatile autonomous AI agent that works with any model')
  .version(packageJson.version);

program
  .command('setup')
  .description('Run the setup wizard to configure Jiva')
  .action(async () => {
    try {
      await runSetupWizard();
    } catch (error) {
      failSession('Setup failed', error);
    }
  });

program
  .command('config')
  .description('Update Jiva configuration')
  .option('--show', 'Show current configuration and source')
  .option('--compaction-threshold <number>', 'Set global compaction threshold (tokens). Hint: if model context length is x, set threshold to ~70-80% of x (e.g., 128k context → 90000-100000).')
  .action(async (options) => {
    try {
      if (options.show) {
        // Show current configuration
        const config = configManager.getConfig();
        const configPath = configManager.getConfigPath();
        
        console.log(chalk.bold.cyan('\n∞ Jiva Configuration\n'));
        console.log(chalk.gray('Configuration source:'), chalk.white(configPath));
        console.log();
        
        if (!config.models?.reasoning) {
          console.log(chalk.yellow('No reasoning model configured. Run'), chalk.cyan('jiva setup'), '\n');
        }

        if (config.models?.reasoning) {
          console.log(chalk.bold('Reasoning Model:'));
          console.log(chalk.gray('  Endpoint:'), config.models.reasoning.endpoint);
          console.log(chalk.gray('  Model:'), config.models.reasoning.model || config.models.reasoning.defaultModel);
          printOpenRouterRouting(config.models.reasoning.openrouter);
          console.log(chalk.gray('  Harmony Format:'), config.models.reasoning.useHarmonyFormat ? 'Yes' : 'No');
          console.log(chalk.gray('  Vision:'), config.models.reasoning.hasVision ? 'Yes' : 'No');
          console.log();
        }

        if (config.models?.multimodal) {
          console.log(chalk.bold('Multimodal Model:'));
          console.log(chalk.gray('  Endpoint:'), config.models.multimodal.endpoint);
          console.log(chalk.gray('  Model:'), config.models.multimodal.model || config.models.multimodal.defaultModel);
          printOpenRouterRouting(config.models.multimodal.openrouter);
          console.log();
        }

        if (config.models?.toolCalling) {
          console.log(chalk.bold('Tool-Calling Model:'), chalk.green('(primary for tool calls)'));
          console.log(chalk.gray('  Endpoint:'), config.models.toolCalling.endpoint);
          console.log(chalk.gray('  Model:'), config.models.toolCalling.model || config.models.toolCalling.defaultModel);
          printOpenRouterRouting(config.models.toolCalling.openrouter);
          console.log(chalk.gray('  Vision:'), config.models.toolCalling.hasVision ? 'Yes' : 'No');
          console.log();
        }
        
        const mcpServers = configManager.getMCPServers();
        if (Object.keys(mcpServers).length > 0) {
          console.log(chalk.bold('MCP Servers:'));
          for (const [name, server] of Object.entries(mcpServers)) {
            console.log(chalk.gray(`  ${name}:`), server.enabled ? chalk.green('enabled') : chalk.red('disabled'));
          }
          console.log();
        }
        
        return;
      }
      
      if (options.compactionThreshold !== undefined) {
        configManager.setCompactionThreshold(options.compactionThreshold);
        console.log(chalk.green(`✓ Global compactionThreshold set to ${options.compactionThreshold}`));
        console.log(chalk.gray('Hint: if model context length is x, set threshold to ~70-80% of x (e.g., 128k → 90000-100000).'));
        return;
      }

      if (!configManager.isConfigured()) {
        console.log(chalk.yellow('Jiva is not configured. Running setup wizard...\n'));
        await runSetupWizard();
      } else {
        await updateConfiguration();
      }
    } catch (error) {
      failSession('Configuration update failed', error);
    }
  });

// `chat` and `run` take the same options (session.ts), and build their agent the same way.
addSessionOptions(
  program
    .command('chat')
    .description('Start interactive chat with Jiva')
    .option('--verbose', 'Show the progress log lines (by default chat shows one line per tool call)'),
).action(async (options: SessionOptions & { verbose?: boolean }) => {
  try {
    const { agent, harness, planMode, personaManager, approvals } = await createSession(options, { interactive: true, hideLog: !options.verbose });

    // The last thing printed, however the session ends: after cleanup, or by the
    // REPL when Ctrl+C has to cut a slow cleanup short.
    let hintShown = false;
    const showResumeHint = () => {
      if (hintShown) return;
      hintShown = true;
      const command = resumeCommand(agent, options);
      if (command) {
        console.log(chalk.gray('\nTo resume this conversation, run: ') + chalk.cyan(command) + '\n');
      }
    };

    const toolLines = !options.quiet && !options.verbose && !options.debug;
    await startREPL({ agent, planMode, harness, personaManager, approvals, toolLines, onForcedExit: showResumeHint });
    await endSession(agent, harness);
    showResumeHint();

    // LSP child-process streams keep the event loop alive after cleanup,
    // so we must exit explicitly rather than letting it drain naturally.
    process.exit(0);
  } catch (error) {
    failSession('Chat session failed', error);
  }
});

// Persona management commands
const persona = program
  .command('persona')
  .description('Manage Jiva personas and skills');

persona
  .command('list')
  .description('List all available personas')
  .action(async () => {
    try {
      const { PersonaManager } = await import('../../personas/persona-manager.js');
      const personaManager = new PersonaManager();
      await personaManager.initialize();
      
      const personas = personaManager.getPersonas();
      
      if (personas.length === 0) {
        console.log(chalk.yellow('\nNo personas found.'));
        console.log(chalk.gray('Install personas in:'));
        console.log(chalk.gray('  - ~/.jiva/personas/ (user-level)'));
        console.log(chalk.gray('  - .jiva/personas/ (project-level)\n'));
        return;
      }
      
      console.log(chalk.bold.cyan(`\n∞ Available Personas (${personas.length})\n`));
      
      for (const p of personas) {
        const active = p.active ? chalk.green('●') : chalk.gray('○');
        console.log(`${active} ${chalk.bold(p.manifest.name)} ${chalk.gray(`v${p.manifest.version}`)}`);
        console.log(`  ${p.manifest.description}`);
        console.log(chalk.gray(`  Skills: ${p.skills.length} | Commands: ${p.commands.length} | Agents: ${p.agents.length}`));
        console.log();
      }
    } catch (error) {
      logger.error('Failed to list personas', error);
      process.exit(1);
    }
  });

persona
  .command('activate <name>')
  .description('Activate a persona')
  .action(async (name) => {
    try {
      const { PersonaManager } = await import('../../personas/persona-manager.js');
      const personaManager = new PersonaManager();
      await personaManager.initialize();
      
      const success = await personaManager.activatePersona(name);
      
      if (success) {
        const persona = personaManager.getActivePersona();
        console.log(chalk.green(`\n✓ Activated persona: ${persona!.manifest.name}`));
        console.log(chalk.gray(`  ${persona!.skills.length} skills available\n`));
      } else {
        console.log(chalk.red(`\n✗ Persona not found: ${name}\n`));
        process.exit(1);
      }
    } catch (error) {
      logger.error('Failed to activate persona', error);
      process.exit(1);
    }
  });

persona
  .command('deactivate')
  .description('Deactivate the current persona')
  .action(async () => {
    try {
      const { PersonaManager } = await import('../../personas/persona-manager.js');
      const personaManager = new PersonaManager();
      await personaManager.initialize();
      
      const current = personaManager.getActivePersona();
      if (!current) {
        console.log(chalk.yellow('\nNo active persona.\n'));
        return;
      }
      
      await personaManager.deactivatePersona();
      console.log(chalk.green(`\n✓ Deactivated persona: ${current.manifest.name}\n`));
    } catch (error) {
      logger.error('Failed to deactivate persona', error);
      process.exit(1);
    }
  });

persona
  .command('skills [persona]')
  .description('List skills in a persona (or active persona if not specified)')
  .action(async (personaName?: string) => {
    try {
      const { PersonaManager } = await import('../../personas/persona-manager.js');
      const personaManager = new PersonaManager();
      await personaManager.initialize();
      
      let persona;
      if (personaName) {
        persona = personaManager.getPersona(personaName);
        if (!persona) {
          console.log(chalk.red(`\n✗ Persona not found: ${personaName}\n`));
          process.exit(1);
        }
      } else {
        persona = personaManager.getActivePersona();
        if (!persona) {
          console.log(chalk.yellow('\nNo active persona. Activate one with: jiva persona activate <name>\n'));
          process.exit(1);
        }
      }
      
      console.log(chalk.bold.cyan(`\n∞ Skills in ${persona.manifest.name} (${persona.skills.length})\n`));
      
      for (const skill of persona.skills) {
        console.log(chalk.bold(skill.metadata.name));
        console.log(chalk.gray(`  ${skill.metadata.description}`));
        if (skill.metadata.license) {
          console.log(chalk.gray(`  License: ${skill.metadata.license}`));
        }
        console.log();
      }
    } catch (error) {
      logger.error('Failed to list skills', error);
      process.exit(1);
    }
  });

persona
  .command('install-skill <skillFile> <personaName>')
  .description('Install a .skill file into a persona')
  .action(async (skillFile, personaName) => {
    try {
      const { installSkillFile } = await import('../../personas/skill-packager.js');
      
      console.log(chalk.cyan(`\nInstalling skill from ${skillFile} into ${personaName}...\n`));
      
      const skillPath = await installSkillFile(skillFile, personaName);
      
      console.log(chalk.green(`✓ Skill installed: ${skillPath}\n`));
    } catch (error) {
      logger.error('Failed to install skill', error);
      process.exit(1);
    }
  });

persona
  .command('package-skill <skillDir> [output]')
  .description('Package a skill directory into a .skill file')
  .action(async (skillDir, output) => {
    try {
      const { packageSkill } = await import('../../personas/skill-packager.js');
      
      console.log(chalk.cyan(`\nPackaging skill from ${skillDir}...\n`));
      
      const skillFile = await packageSkill(skillDir, output);
      
      console.log(chalk.green(`✓ Skill packaged: ${skillFile}\n`));
    } catch (error) {
      logger.error('Failed to package skill', error);
      process.exit(1);
    }
  });

persona
  .command('create-skill <name> [outputDir]')
  .description('Create a new skill directory structure')
  .option('-d, --description <text>', 'Skill description')
  .option('-l, --license <type>', 'License type (e.g., MIT)')
  .option('-a, --author <name>', 'Author name')
  .action(async (name, outputDir, options) => {
    try {
      const { createSkill } = await import('../../personas/skill-packager.js');
      
      const targetDir = outputDir || process.cwd();
      console.log(chalk.cyan(`\nCreating skill "${name}" in ${targetDir}...\n`));
      
      const skillPath = await createSkill(name, targetDir, {
        description: options.description,
        license: options.license,
        author: options.author,
      });
      
      console.log(chalk.green(`✓ Skill created: ${skillPath}`));
      console.log(chalk.gray('\nNext steps:'));
      console.log(chalk.gray('  1. Edit SKILL.md to add your skill instructions'));
      console.log(chalk.gray('  2. Add scripts to scripts/ directory'));
      console.log(chalk.gray('  3. Add references to references/ directory'));
      console.log(chalk.gray(`  4. Package with: jiva persona package-skill ${skillPath}\n`));
    } catch (error) {
      logger.error('Failed to create skill', error);
      process.exit(1);
    }
  });

addSessionOptions(
  program
    .command('run')
    .description('Run Jiva with a single prompt')
    .argument('[prompt]', 'Prompt to execute. Input piped on stdin is sent with it')
    .option('--verbose', 'Show the progress log lines (by default run prints only the answer, warnings and errors)')
    .option('--output-format <format>', 'text (default) or json: one JSON object on stdout with the answer, session id, tools and usage'),
).action(async (argument: string | undefined, options: SessionOptions & { verbose?: boolean; outputFormat?: string }) => {
  let json = false;
  let sessionId: string | null = null;
  // stdout holds only the answer (or the JSON result): progress, warnings and
  // hints, from anywhere in the session, go to stderr.
  const toStdout = console.log.bind(console);
  console.log = (...args: unknown[]) => console.error(...args);
  try {
    json = parseOutputFormat(options.outputFormat) === 'json';
    // The answer is the output of `run`; the progress log is opt-in. The resume hint
    // below stays unless -q was given explicitly.
    const askedForQuiet = !!options.quiet;
    options.quiet = askedForQuiet || !options.verbose;
    const kind = stdinKind();
    const input = kind === 'none'
      ? ''
      : await readPipedInput(process.stdin, { firstByteMs: firstByteTimeoutMs(kind), warn: (m) => console.error(chalk.yellow(m)) });
    const prompt = promptWithInput(argument, input);
    const { agent, harness, planMode } = await createSession(options, { interactive: false });

    let message: string | null = prompt;
    if (planMode) {
      message = await planForRun(agent, prompt);
    }

    let runResult: RunResult | null = null;
    let modelFailure: string | undefined;
    if (message !== null && harness) {
      logger.info('Executing prompt (evaluator harness)...');
      const harnessResult = await harness.run(message);
      if (json) runResult = runResultFromHarness(harnessResult, null);
      else {
        modelFailure = modelFailureOf(harnessResult.mainAgentResponse, harnessResult.mainAgentStopReason);
        if (!modelFailure) printHarnessResult(harnessResult, toStdout);
      }
    } else if (message !== null && json) {
      runResult = runResultFromChat(await agent.chat(message), null);
    } else if (message !== null) {
      logger.info('Executing prompt...');
      const response = await agent.chat(message);

      const { formatForCLI } = await import('../../utils/markdown.js');
      modelFailure = modelFailureOf(response.content, response.stopReason);
      if (!modelFailure) toStdout('\n' + formatForCLI(response.content) + '\n');

      if (response.toolsUsed.length > 0) {
        logger.info(`Tools used: ${response.toolsUsed.join(', ')}`);
      }
      logger.info(`Completed in ${response.iterations} iteration(s)`);
      if (response.tokenUsage) {
        logger.info(`Token usage: prompt=${response.tokenUsage.promptTokens} completion=${response.tokenUsage.completionTokens} total=${response.tokenUsage.totalTokens}`);
      }
    }

    await endSession(agent, harness);
    if (modelFailure) console.error(chalk.red(`✗ ${modelFailure}\n`));

    if (json) {
      // The conversation id exists once the session is saved. A plan that was not
      // carried out is an answer-less success.
      sessionId = agent.getConversationManager()?.getCurrentConversationId() ?? null;
      const final = runResult ?? { ok: true, result: '', sessionId, toolsUsed: [], iterations: 0 };
      process.stdout.write(formatRunResult({ ...final, sessionId }), () => process.exit(final.ok ? 0 : 1));
      return;
    }

    const next = resumeCommand(agent, options, 'run');
    if (next && !askedForQuiet) {
      console.log(chalk.gray('\nTo continue this conversation, run: ') + chalk.cyan(next) + '\n');
    }

    // Explicit exit: CodeAgent keeps LSP child-process streams alive which
    // prevent the event loop from draining naturally after cleanup.
    process.exit(modelFailure ? 1 : 0);
  } catch (error) {
    if (json) {
      process.stdout.write(formatRunResult(runResultFromError(error, sessionId)), () => process.exit(1));
      return;
    }
    failSession('Execution failed', error);
  }
});

// Benchmark command — measure code-mode capability of the configured model
program
  .command('benchmark')
  .description('Run a code-mode benchmark suite (taskstore baseline, microcrm capability, …)')
  .option('-c, --config <path>', 'Path to configuration JSON file')
  .option('--suite <id>', 'Suite to run (taskstore | microcrm). Default: taskstore')
  .option('--list', 'List available suites and their tasks, then exit')
  .option('--max-tier <number>', 'Run only tiers 1..N within the suite', parseInt)
  .option('--tasks <ids>', 'Comma-separated task ids to run (overrides --max-tier)')
  .option('--max-iterations <number>', 'Override the per-task iteration cap', parseInt)
  .option('--timeout <ms>', 'Override the per-task wall-clock timeout (ms)', parseInt)
  .option('--lsp', 'Enable LSP during the benchmark (default: off)')
  .option('--no-parallel-tools', 'Run tool calls one at a time (A/B baseline for parallel tool execution)')
  .option('--continuous', "Carry the agent's own output forward between tiers")
  .option('--output <path>', 'Write the full JSON report to a file')
  .option('--json', 'Print JSON only (machine-readable, suppresses progress)')
  .option('--keep-workspaces', 'Keep temp workspaces on disk for debugging')
  .action(async (options) => {
    try {
      // --list: print the suite/task catalogue and exit (no model needed).
      if (options.list) {
        const { BENCHMARK_SUITES, listTaskMetadata } = await import('../../code/benchmark/index.js');
        for (const s of BENCHMARK_SUITES) {
          console.log(chalk.bold(`\n${s.id}`) + chalk.gray(`  [${s.level} · ${s.scoring}]  ${s.name}`));
          console.log(chalk.gray(`  ${s.description}`));
          for (const t of listTaskMetadata(s.tasks)) {
            console.log(`    ${chalk.cyan(t.id)} ${chalk.gray(`(tier ${t.tier}, ${t.kind})`)} — ${t.title}`);
          }
        }
        console.log('');
        process.exit(0);
      }

      // Resolve model configuration (from a config file or the stored config).
      let modelConfig: any;
      if (options.config) {
        const configFile = await import('fs/promises').then((fs) => fs.readFile(options.config, 'utf-8'));
        modelConfig = JSON.parse(configFile).models;
      } else {
        if (!configManager.isConfigured()) {
          console.log(chalk.red('✗ Jiva is not configured. Please run: jiva setup\n'));
          process.exit(1);
        }
        configManager.validateConfig();
        modelConfig = {
          reasoning: configManager.getReasoningModel(),
          multimodal: configManager.getMultimodalModel(),
          toolCalling: configManager.getToolCallingModel(),
        };
      }
      if (!modelConfig?.reasoning) {
        throw new Error('A reasoning model configuration is required');
      }

      const jsonOnly = !!options.json;
      const log = (m: string) => {
        if (!jsonOnly) console.log(chalk.gray('  ' + m));
      };

      const { createOrchestrator, selectTasks, runBenchmark, formatReportForCLI, toReportJSON, getSuite, DEFAULT_SUITE_ID, BENCHMARK_SUITES } =
        await import('../../code/benchmark/index.js');

      const suiteId = options.suite || DEFAULT_SUITE_ID;
      const benchSuite = getSuite(suiteId);
      if (!benchSuite) {
        console.log(chalk.red(`Unknown suite "${suiteId}". Available: ${BENCHMARK_SUITES.map((s) => s.id).join(', ')}`));
        process.exit(1);
      }

      if (!jsonOnly) console.log(chalk.gray('Testing model connectivity...'));
      const { orchestrator, modelLabel } = await createOrchestrator({
        reasoning: modelConfig.reasoning,
        multimodal: modelConfig.multimodal,
        toolCalling: modelConfig.toolCalling,
        testConnectivity: true,
        log,
      });

      const taskIds = options.tasks
        ? options.tasks.split(',').map((s: string) => s.trim()).filter(Boolean)
        : undefined;
      const tasks = selectTasks(benchSuite.tasks, { maxTier: options.maxTier, taskIds });
      if (tasks.length === 0) {
        console.log(chalk.red('No benchmark tasks match the given filters.'));
        process.exit(1);
      }

      if (!jsonOnly) {
        console.log(chalk.cyan(`\nRunning suite "${benchSuite.id}" — ${tasks.length} task(s) with ${modelLabel}...\n`));
      }

      const suite = await runBenchmark(
        orchestrator,
        tasks,
        {
          maxIterations: options.maxIterations,
          timeoutMs: options.timeout,
          lspEnabled: !!options.lsp,
          parallelTools: options.parallelTools !== false,
          continuous: !!options.continuous,
          keepWorkspaces: !!options.keepWorkspaces,
          model: modelLabel,
          suiteId: benchSuite.id,
          suiteName: benchSuite.name,
          scoring: benchSuite.scoring,
        },
        {
          onTaskStart: (task, i, total) => {
            if (!jsonOnly) process.stdout.write(chalk.gray(`  [${i + 1}/${total}] tier ${task.tier} · ${task.id} ... `));
          },
          onTaskDone: (r) => {
            if (!jsonOnly) console.log(r.passed ? chalk.green('PASS') : chalk.red(`FAIL (${r.reason ?? 'fail'})`));
          },
        },
      );

      if (options.output) {
        await import('fs/promises').then((fs) => fs.writeFile(options.output, toReportJSON(suite), 'utf-8'));
        if (!jsonOnly) console.log(chalk.gray(`\nReport written to ${options.output}`));
      }

      if (jsonOnly) console.log(toReportJSON(suite));
      else console.log(formatReportForCLI(suite));

      // Gating suites: non-zero exit on any failure (CI gate). Scored suites are a
      // measurement — exit 0 unless an infra/agent error prevented tests from running.
      const exitCode = benchSuite.scoring === 'scored'
        ? (suite.tasks.some((t) => t.reason === 'agent-error' || t.reason === 'runner-error') ? 1 : 0)
        : (suite.failed > 0 ? 1 : 0);
      process.exit(exitCode);
    } catch (error) {
      logger.error('Benchmark failed', error);
      process.exit(1);
    }
  });

program
  .command('doctor')
  .description('Check Node, config, model key and connection, MCP servers and workspace')
  .option('--offline', 'Do not call the model (skip the connection test)')
  .option('--connect', 'Start each enabled MCP server and count its tools (slow; may download packages)')
  .option('--json', 'Print the result as JSON')
  .action(async (options: { offline?: boolean; connect?: boolean; json?: boolean }) => {
    logger.setSilent(true); // the report below is the output
    const configPath = configManager.getConfigPath();
    let config;
    let configError: string | undefined;
    try {
      config = configManager.getConfig();
    } catch (error) {
      configError = error instanceof Error ? error.message : String(error);
    }
    const deps: DoctorDeps = {
      which: (command) => whichOnPath(command),
      isWritable: dirIsWritable,
      testModel: (model, role) => createModelClient(modelClientConfigFromStored(model, role)).testConnectivity(),
      connectMcp: async (name, server) => {
        const client = new MCPClient();
        try {
          if (server.url) await client.connectSSE(name, server.url, server.headers);
          else await client.connect(name, server.command ?? '', server.args ?? [], server.env);
          return { tools: client.getServerTools(name).length };
        } finally {
          await client.disconnectAll().catch(() => undefined);
        }
      },
    };
    const checks = await runChecks(
      { nodeVersion: process.version, configPath, configExists: existsSync(configPath), config, configError, cwd: process.cwd() },
      { offline: options.offline, connect: options.connect },
      deps,
    );
    if (options.json) {
      console.log(JSON.stringify({ version: packageJson.version, checks, summary: summarize(checks) }, null, 2));
    } else {
      console.log(chalk.bold.cyan(`\n∞ Jiva doctor (jiva-core ${packageJson.version})\n`));
      console.log(formatChecks(checks, { ok: chalk.green, warn: chalk.yellow, fail: chalk.red, dim: chalk.gray }));
      console.log();
    }
    process.exit(exitCode(checks));
  });

// Anything that is not a command: `jiva setpu` is a typo, not a request to
// start chat and run the setup wizard. (`jiva` alone and `jiva --code` get
// `chat` inserted before parsing; see argv.ts.)
program.action(() => {
  if (program.args.length > 0) {
    program.error(`unknown command '${program.args[0]}'. Run 'jiva --help' to see the commands.`);
  }
});

program.parseAsync(argvWithDefaultCommand(process.argv.slice(2)), { from: 'user' }).catch((error) => {
  logger.error('Unexpected error', error);
  process.exit(1);
});
