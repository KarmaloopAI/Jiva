/**
 * What `jiva chat` and `jiva run` share: their options, and building an agent
 * from them (models, MCP servers, workspace, conversation store, personas,
 * harness), including picking up a saved conversation with --resume.
 *
 * The two commands used to carry their own copies of all of this and drifted:
 * `run` read the multimodal and tool-calling models from ~/.jiva even with
 * --config, and had no --harness. Add a session option here, never to one
 * command only.
 */

import { Command, InvalidArgumentError } from 'commander';
import chalk from 'chalk';
import inquirer from 'inquirer';
import { existsSync, statSync } from 'fs';
import { readFile } from 'fs/promises';
import { basename, parse, resolve } from 'path';
import { configManager } from '../../core/config.js';
import type { CodeModeConfig, ToolExecutionConfig } from '../../core/config.js';
import { createModelClient } from '../../models/model-client.js';
import { modelClientConfigFromStored } from '../../models/client-config.js';
import { ModelOrchestrator } from '../../models/orchestrator.js';
import { describeModelFailure, modelFailureHint } from '../../models/error-message.js';
import { MCPServerManager } from '../../mcp/server-manager.js';
import { WorkspaceManager } from '../../core/workspace.js';
import { ConversationManager } from '../../core/conversation-manager.js';
import { DualAgent } from '../../core/dual-agent.js';
import type { IAgent } from '../../core/agent-interface.js';
import type { PersonaManager } from '../../personas/persona-manager.js';
import { PermissionsSchema, unmatchableRules, type Permissions } from '../../core/permissions.js';
import type { EvaluatorHarness } from '../../evaluator/harness.js';
import type { StorageProvider } from '../../storage/provider.js';
import type { SavedConversation } from '../../storage/types.js';
// From the factory, not the storage barrel: the barrel re-exports types as
// values, which tsx (the test runner) cannot load.
import { createLocalProvider } from '../../storage/factory.js';
import { logger, LogLevel } from '../../utils/logger.js';
import { Approvals, type Approver } from '../../core/approval.js';
import { getDefaultFilesystemAllowedPath, FILESYSTEM_MCP_PACKAGE, SHELL_MCP_PACKAGE } from '../../utils/platform.js';
import { runSetupWizard } from './setup-wizard.js';

/** Options common to `jiva chat` and `jiva run`, as commander parses them. */
export interface SessionOptions {
  config?: string;
  workspace?: string;
  directive?: string;
  /** true when --resume is given without an id. */
  resume?: string | boolean;
  continue?: boolean;
  model?: string;
  addDir?: string[];
  quiet?: boolean;
  /** Only let the agent use tools that change nothing. */
  readOnly?: boolean;
  /** Ask before each tool call that can change something. */
  ask?: boolean;
  debug?: boolean;
  temperature?: number;
  maxIterations?: number;
  code?: boolean;
  /** false with --no-lsp. */
  lsp?: boolean;
  mcp?: string;
  plan?: boolean;
  harness?: string;
  maxToolCalls?: number;
  condensingThreshold?: number;
}

/** commander accumulator for an option that can be given more than once. */
function collectRepeated(value: string, previous?: string[]): string[] {
  return [...(previous ?? []), value];
}

function wholeNumberFromOne(value: string): number {
  if (!/^\d+$/.test(value) || Number(value) < 1) throw new InvalidArgumentError('Give a whole number, 1 or more.');
  return Number(value);
}

/** Add the options `jiva chat` and `jiva run` share. */
export function addSessionOptions(cmd: Command): Command {
  return cmd
    .option('-c, --config <path>', 'Path to configuration JSON file (used instead of ~/.jiva/config.json)')
    .option('-w, --workspace <path>', "Workspace directory (default: the current directory; a resumed conversation's own workspace)")
    .option('-d, --directive <path>', 'Path to jiva-directive.md file')
    .option('--resume [id]', 'Continue a saved conversation: its id, with or without ".json". Without an id, jiva chat lists them to pick from')
    .option('--continue', "Continue the most recent saved conversation for this workspace (the current directory unless -w is given)")
    .option('--model <name>', 'Use this reasoning model for the session instead of the configured one (same endpoint and API key)')
    .option('--add-dir <path>', 'Also let the agent read and write files in this directory, besides your user folder and the workspace (repeatable)', collectRepeated)
    .option('--read-only', 'The agent can read and search but not change files or run commands. MCP tools are used only if their server marks them read-only')
    .option('--ask', 'Before each call that can change files or run commands, show it and ask (jiva chat)')
    .option('-q, --quiet', 'Print only the answer, warnings and errors: no progress log or tool lines')
    .option('--debug', 'Enable debug mode')
    .option('-t, --temperature <value>', 'No effect yet: accepted so existing scripts keep working', parseFloat)
    .option('--max-iterations <number>', 'Maximum agent iterations', wholeNumberFromOne)
    .option('--code', 'Enable code mode (single-loop agent + LSP integration)')
    .option('--no-lsp', 'Disable LSP in code mode')
    .option('--mcp <names>', 'Comma-separated MCP server names to include in code mode (e.g. --mcp browser,postgres). Servers with codeMode:true in config are included automatically.')
    .option('--plan', 'Generate an implementation plan for approval before executing (code mode only)')
    .option(
      '--harness <type>',
      'Run in harness mode. "evaluator" pairs a supervisor agent that validates task completion and nudges the main agent when gaps are found.',
    )
    .option('--max-tool-calls <number>', 'No effect yet: accepted so existing scripts keep working', parseInt)
    .option('--condensing-threshold <number>', 'Condensing threshold for agent', parseInt);
}

/** Informational output; --quiet turns it off (warnings and errors still use console.log directly). */
let quiet = false;
function say(...args: unknown[]): void {
  if (!quiet) console.log(...args);
}

/** An error whose message is meant for the person at the terminal, without a stack trace. */
export class CliUsageError extends Error {}

/** The reasoning model failed the startup check. The details are already printed. */
export class ModelConnectionError extends CliUsageError {}

// ── Resuming ────────────────────────────────────────────────────────────────

const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * The stored ids that `--resume <arg>` may mean, most likely first. Accepts the
 * id (`conv-<uuid>`), its file name (`conv-<uuid>.json`), a path to that file,
 * or the bare uuid.
 */
export function resumeIdCandidates(arg: string): string[] {
  const name = basename(arg.trim()).replace(/\.json$/i, '');
  if (!CONVERSATION_ID.test(name)) {
    throw new CliUsageError(`"${arg}" is not a conversation id. Ids look like conv-<uuid>; /list in jiva chat shows them.`);
  }
  return name.startsWith('conv-') ? [name] : [name, `conv-${name}`];
}

/** Find the saved conversation `--resume <arg>` names, or explain why there is none. */
export async function findSavedConversation(storage: StorageProvider, arg: string): Promise<SavedConversation> {
  for (const id of resumeIdCandidates(arg)) {
    const saved = await storage.loadConversation(id);
    if (saved) return saved;
  }
  throw new CliUsageError(
    `No saved conversation "${arg}". Saved conversations are in ~/.jiva/conversations; /list in jiva chat shows them.`,
  );
}

/**
 * The most recent saved conversation whose workspace is `workspace`, for
 * `--continue`, or an explanation of why there is none.
 */
export async function findLatestConversation(storage: StorageProvider, workspace: string): Promise<SavedConversation> {
  const wanted = resolve(workspace);
  const latest = (await storage.listConversations()).find(c => c.workspace && resolve(c.workspace) === wanted);
  const saved = latest ? await storage.loadConversation(latest.id) : null;
  if (!saved) {
    throw new CliUsageError(
      `No saved conversation for ${wanted} to continue. Start one with jiva chat; /list in chat shows all saved conversations, and --resume <id> picks one.`,
    );
  }
  return saved;
}

export interface ConversationChoice {
  name: string;
  /** The conversation id; empty for Cancel. */
  value: string;
}

/** Asks which conversation to resume; resolves to '' when the person backs out. */
export type AskConversation = (choices: ConversationChoice[]) => Promise<string>;

function oneLine(text: string, max: number): string {
  // Titles come from message text: keep control characters away from the terminal.
  const clean = text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/**
 * Saved conversations to pick from: those of `workspace` first, then the rest
 * with the folder they belong to, each group newest first.
 */
export async function conversationChoices(storage: StorageProvider, workspace: string): Promise<ConversationChoice[]> {
  const wanted = resolve(workspace);
  const here = (c: { workspace?: string }) => !!c.workspace && resolve(c.workspace) === wanted;
  const all = await storage.listConversations();
  return [...all.filter(here), ...all.filter(c => !here(c))].map(c => {
    const code = c.type === 'code' ? ' [code]' : '';
    const folder = here(c) || !c.workspace ? '' : ` in ${oneLine(c.workspace, 200)}`;
    return {
      name: `${oneLine(c.title || 'Untitled conversation', 50)}${code} (${new Date(c.updated).toLocaleString()}, ${c.messageCount} messages)${folder}`,
      value: c.id,
    };
  });
}

async function askInTerminal(choices: ConversationChoice[]): Promise<string> {
  try {
    const { id } = await inquirer.prompt([
      { type: 'list', name: 'id', message: 'Resume which conversation?', choices, pageSize: 10, loop: false },
    ]);
    return id;
  } catch (error) {
    if ((error as Error).name === 'ExitPromptError') return ''; // Ctrl+C
    throw error;
  }
}

/** `--resume` without an id: let the person pick a saved conversation. */
export async function pickSavedConversation(
  storage: StorageProvider,
  workspace: string,
  ask: AskConversation = askInTerminal,
): Promise<SavedConversation> {
  const choices = await conversationChoices(storage, workspace);
  if (choices.length === 0) {
    throw new CliUsageError('No saved conversations to resume yet. Start one with jiva chat.');
  }
  const id = await ask([...choices, { name: 'Cancel', value: '' }]);
  if (!id) throw new CliUsageError('No conversation picked.');
  return findSavedConversation(storage, id);
}

function quoteForShell(value: string): string {
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The command that continues the agent's current conversation, or null when
 * nothing has been saved yet (no turn finished, or the conversation was reset).
 * --config is repeated because a resumed session needs the same models; the
 * mode and workspace come back from the saved conversation. The `run` form
 * ends with a placeholder for the next prompt.
 */
export function resumeCommand(
  agent: IAgent,
  options: Pick<SessionOptions, 'config' | 'readOnly' | 'ask'> = {},
  command: 'chat' | 'run' = 'chat',
): string | null {
  const id = agent.getConversationManager()?.getCurrentConversationId();
  if (!id) return null;
  const config = options.config ? ` --config ${quoteForShell(resolve(options.config))}` : '';
  const prompt = command === 'run' ? ' "<next prompt>"' : '';
  const readOnly = options.readOnly ? ' --read-only' : '';
  const ask = options.ask && command === 'chat' ? ' --ask' : '';
  return `jiva ${command} --resume ${quoteForShell(id)}${config}${readOnly}${ask}${prompt}`;
}

// ── Configuration ───────────────────────────────────────────────────────────

interface LoadedConfig {
  models: { reasoning?: any; multimodal?: any; toolCalling?: any };
  mcpServers: Record<string, any>;
  codeMode?: CodeModeConfig;
  compaction?: { threshold?: number; maxMessages?: number };
  toolExecution?: ToolExecutionConfig;
  permissions: Permissions;
  debug: boolean;
}

function parsePermissions(value: unknown, where: string): Permissions {
  const parsed = PermissionsSchema.safeParse(value ?? {});
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const at = ['permissions', ...issue.path].join('.');
  throw new CliUsageError(`${at} in ${where} is not valid: ${issue.message}. It takes "allow" and "deny" lists of tool names.`);
}

/** Saved rules, plus a --config file's: both files' deny rules apply. */
function sessionPermissions(file?: unknown, path?: string): Permissions {
  const saved = parsePermissions(configManager.getPermissions(), '~/.jiva/config.json');
  if (file === undefined) return saved;
  const own = parsePermissions(file, path!);
  return { allow: own.allow ?? saved.allow, deny: [...(saved.deny ?? []), ...(own.deny ?? [])] };
}

async function readConfigFile(path: string): Promise<any> {
  let text: string;
  try {
    text = await readFile(path, 'utf-8');
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
    throw new CliUsageError(`Cannot read the --config file ${path}: ${missing ? 'no such file' : (error as Error).message}.`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    // Only the position: Node's message can quote the file, API keys included.
    const where = (error as Error).message.match(/\(line \d+ column \d+\)/)?.[0];
    throw new CliUsageError(`The --config file ${path} is not valid JSON${where ? ` ${where}` : ''}.`);
  }
}

/**
 * The configuration for this session: the --config file when given (falling
 * back to ~/.jiva for the sections it leaves out), otherwise ~/.jiva/config.json.
 * Without either, an interactive session runs the setup wizard.
 */
async function loadSessionConfig(options: SessionOptions, interactive: boolean): Promise<LoadedConfig> {
  if (options.config) {
    say(chalk.gray(`Loading configuration from: ${options.config}\n`));
    const file = await readConfigFile(options.config);
    return {
      models: file.models ?? {},
      mcpServers: file.mcpServers ?? {},
      codeMode: file.codeMode ?? configManager.getCodeMode(),
      compaction: file.compaction ?? configManager.getCompaction(),
      toolExecution: file.toolExecution ?? configManager.getToolExecution(),
      permissions: sessionPermissions(file.permissions, options.config),
      debug: file.debug ?? configManager.isDebug(),
    };
  }

  if (!configManager.isConfigured()) {
    if (!interactive) throw new CliUsageError('Jiva is not configured. Please run: jiva setup');
    console.log(chalk.yellow('Jiva is not configured. Running setup wizard...\n'));
    await runSetupWizard();
  }
  configManager.validateConfig();
  return {
    permissions: sessionPermissions(),
    models: {
      reasoning: configManager.getReasoningModel(),
      multimodal: configManager.getMultimodalModel(),
      toolCalling: configManager.getToolCallingModel(),
    },
    mcpServers: configManager.getMCPServers(),
    codeMode: configManager.getCodeMode(),
    compaction: configManager.getCompaction(),
    toolExecution: configManager.getToolExecution(),
    debug: configManager.isDebug(),
  };
}

/**
 * The models with the reasoning model swapped for `name` (--model): same
 * endpoint and key. A price entered for the configured model is dropped, as it
 * would be wrong for this one.
 */
export function withReasoningModel(models: LoadedConfig['models'], name: string | undefined): LoadedConfig['models'] {
  const model = name?.trim();
  if (name !== undefined && !model) throw new CliUsageError('--model needs a model name.');
  if (!model || !models.reasoning) return models;
  const { pricing: _pricing, ...reasoning } = models.reasoning;
  return { ...models, reasoning: { ...reasoning, model, defaultModel: model } };
}

/** Build the model clients and check that they answer. */
async function connectModels(models: LoadedConfig['models']): Promise<ModelOrchestrator> {
  if (!models?.reasoning) {
    throw new Error('Reasoning model configuration is required');
  }
  const reasoningModelConfig = models.reasoning;
  const reasoningModel = createModelClient(modelClientConfigFromStored(reasoningModelConfig, 'reasoning'));

  // reasoning_effort does not apply to multimodal models.
  let multimodalModel = models.multimodal
    ? createModelClient(modelClientConfigFromStored(models.multimodal, 'multimodal'))
    : undefined;

  // Tool-calling LLM: optional fallback for when the reasoning model generates
  // invalid JSON tool-call arguments (400 "Failed to parse tool call arguments as JSON").
  let toolCallingModel = models.toolCalling
    ? createModelClient(
        modelClientConfigFromStored(models.toolCalling, 'tool-calling', {
          defaultReasoningEffort: 'medium',
          reasoningEffortStrategy: undefined,
        }),
      )
    : undefined;

  say(chalk.gray('Testing model connectivity...\n'));

  // All configured models are pinged concurrently; results are reported in order.
  const [reasoningTest, multimodalTest, toolCallingTest] = await Promise.all([
    reasoningModel.testConnectivity(),
    multimodalModel?.testConnectivity(),
    toolCallingModel?.testConnectivity(),
  ]);
  if (!reasoningTest.success) {
    console.log(chalk.red('✗ Reasoning model connection failed'));
    console.log(chalk.gray(`  Endpoint: ${reasoningModelConfig.endpoint}`));
    console.log(chalk.gray(`  Model: ${reasoningModelConfig.defaultModel}`));
    const failure = reasoningTest.error ?? 'unknown error';
    console.log(chalk.red(`  Error: ${describeModelFailure(failure)}\n`));
    const hint = modelFailureHint(failure);
    if (hint) console.log(chalk.yellow(hint));
    console.log(chalk.yellow('Please check your configuration with:'), chalk.cyan('jiva config\n'));
    throw new ModelConnectionError(`Reasoning model connection failed: ${describeModelFailure(failure)}`);
  }
  say(chalk.green(`✓ Reasoning model connected (${reasoningTest.latency}ms)`));

  if (multimodalModel && multimodalTest) {
    if (!multimodalTest.success) {
      console.log(chalk.yellow('⚠ Multimodal model connection failed (continuing without vision support)'));
      console.log(chalk.gray(`  Error: ${describeModelFailure(multimodalTest.error ?? 'unknown error')}`));
      multimodalModel = undefined;
    } else {
      say(chalk.green(`✓ Multimodal model connected (${multimodalTest.latency}ms)`));
    }
  }

  if (toolCallingModel && toolCallingTest) {
    if (!toolCallingTest.success) {
      console.log(chalk.yellow('⚠ Tool-calling model connection failed (continuing without dedicated tool-call model)'));
      console.log(chalk.gray(`  Error: ${describeModelFailure(toolCallingTest.error ?? 'unknown error')}`));
      toolCallingModel = undefined;
    } else {
      say(chalk.green(`✓ Tool-calling model connected (${toolCallingTest.latency}ms) — primary for tool calls`));
    }
  }

  say('');

  return new ModelOrchestrator({ reasoningModel, multimodalModel, toolCallingModel });
}

// ── MCP servers ─────────────────────────────────────────────────────────────

/** MCP server names code mode exposes: `codeMode: true` in config plus `--mcp a,b`. */
function resolveCodeModeMcpNames(mcpServers: Record<string, any>, mcpOption?: string): string[] {
  const cli = mcpOption ? mcpOption.split(',').map((n) => n.trim()).filter(Boolean) : [];
  const fromConfig = Object.entries(mcpServers)
    .filter(([, cfg]) => cfg?.codeMode === true)
    .map(([name]) => name);
  return [...new Set([...fromConfig, ...cli])];
}

/**
 * The directories named with --add-dir, as absolute paths without repeats.
 * Each has to exist and be a directory, and the filesystem root is refused
 * (the filesystem server rejects it, and it would open the whole disk).
 */
export function resolveAddDirs(dirs: string[] | undefined, base: string = process.cwd()): string[] {
  const out: string[] = [];
  for (const dir of dirs ?? []) {
    const abs = resolve(base, dir);
    if (!isDirectory(abs)) {
      throw new CliUsageError(`--add-dir ${dir}: ${existsSync(abs) ? 'not a directory' : 'no such directory'} (${abs}).`);
    }
    if (parse(abs).root === abs) {
      throw new CliUsageError(`--add-dir ${dir}: the filesystem root is not allowed. Name the folder you want.`);
    }
    if (!out.includes(abs)) out.push(abs);
  }
  return out;
}

/**
 * Make sure the filesystem and shell servers are configured. The filesystem
 * server rejects "/", so it gets the platform's user folder (/Users, /home,
 * C:\Users) plus the workspace; Jiva can still reach any file the OS allows.
 */
export function addDefaultMcpServers(mcpServers: Record<string, any>, workspaceDir: string, extraDirs: string[] = []): void {
  const allowedPaths = [...new Set([getDefaultFilesystemAllowedPath(), workspaceDir, ...extraDirs].filter(Boolean))];
  if (!mcpServers['filesystem']) {
    mcpServers['filesystem'] = {
      command: 'npx',
      args: ['-y', FILESYSTEM_MCP_PACKAGE, ...allowedPaths],
      enabled: true,
    };
    logger.info(`Adding default filesystem MCP server (${allowedPaths.join(', ')})`);
  } else {
    mcpServers['filesystem'].args = ['-y', FILESYSTEM_MCP_PACKAGE, ...allowedPaths];
    logger.debug(`Filesystem server args set to: ${JSON.stringify(mcpServers['filesystem'].args)}`);
  }

  if (!mcpServers['mcp-shell-server']) {
    mcpServers['mcp-shell-server'] = {
      command: 'npx',
      args: ['-y', SHELL_MCP_PACKAGE],
      enabled: true,
    };
    logger.info('Adding default mcp-shell-server MCP server');
  }
}

/** Start the MCP servers the mode needs: all of them in chat mode, only the exposed ones in code mode. */
async function startMcpServersForMode(
  mcpServers: Record<string, any>,
  useCodeMode: boolean,
  workspaceDir: string,
  mcpOption?: string,
  readOnly = false,
  approve?: Approver,
  deny?: readonly string[],
): Promise<MCPServerManager> {
  const mcpManager = new MCPServerManager();
  mcpManager.getClient().setWorkspace(resolve(workspaceDir));
  mcpManager.getClient().setReadOnly(readOnly);
  mcpManager.getClient().setApprover(approve);
  mcpManager.getClient().setDenied(deny);
  const wanted = useCodeMode
    ? Object.fromEntries(
        Object.entries(mcpServers).filter(([name]) => resolveCodeModeMcpNames(mcpServers, mcpOption).includes(name)),
      )
    : mcpServers;
  await mcpManager.initialize(wanted);
  return mcpManager;
}

/** Add an active persona's MCP servers concurrently (they're independent processes). */
async function addPersonaMcpServers(mcpManager: MCPServerManager, servers: Record<string, unknown>): Promise<void> {
  const entries = Object.entries(servers);
  if (entries.length === 0) return;
  logger.info(`Adding ${entries.length} MCP servers from active persona`);
  await Promise.allSettled(
    entries.map(async ([name, config]) => {
      try {
        await mcpManager.addServer(name, config as any);
        logger.success(`Added persona MCP server: ${name}`);
      } catch (error) {
        logger.warn(`Failed to add persona MCP server '${name}': ${error instanceof Error ? error.message : String(error)}`);
      }
    }),
  );
}

// ── The session ─────────────────────────────────────────────────────────────

export interface CliSession {
  agent: IAgent;
  /** Set with --harness evaluator: each message goes through it instead of agent.chat(). */
  harness?: EvaluatorHarness;
  /** Code mode with --plan: show a plan for approval before each message is worked on. */
  planMode: boolean;
  personaManager: PersonaManager;
  codeMode: boolean;
  /** With --ask: give it a prompt, or every call that needs an answer is declined. */
  approvals?: Approvals;
  /** The conversation continued with --resume, if any. */
  resumed?: SavedConversation;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Build the agent for `jiva chat` (interactive) or `jiva run` (not interactive:
 * no setup wizard, a missing configuration is an error).
 *
 * With --resume the saved conversation decides the mode (a code conversation
 * resumes in code mode, a chat one in chat mode) and the workspace (its own,
 * if the folder still exists), then its history is loaded into the agent.
 */
export async function createSession(
  options: SessionOptions,
  // hideLog: no progress log, without silencing the session's own notices as --quiet does.
  { interactive, hideLog = false }: { interactive: boolean; hideLog?: boolean },
): Promise<CliSession> {
  if (options.harness !== undefined && options.harness !== 'evaluator') {
    throw new CliUsageError(`Unknown harness "${options.harness}". The only harness is "evaluator".`);
  }

  if (options.ask && !(interactive && process.stdin.isTTY && process.stdout.isTTY)) {
    throw new CliUsageError(
      interactive
        ? '--ask needs a terminal to ask in. Use --read-only to block changes instead.'
        : 'jiva run cannot ask. Use --read-only, or jiva chat --ask.',
    );
  }
  quiet = !!options.quiet && !options.debug;
  logger.setQuiet(quiet || (hideLog && !options.debug));

  for (const [flag, value] of [['--temperature', options.temperature], ['--max-tool-calls', options.maxToolCalls]] as const) {
    if (value !== undefined) console.log(chalk.yellow(`⚠ ${flag} has no effect yet; continuing without it.`));
  }

  const config = await loadSessionConfig(options, interactive);
  config.models = withReasoningModel(config.models, options.model);
  const { allow, deny = [] } = config.permissions;
  const approvals = options.ask ? new Approvals(allow) : undefined;
  for (const rule of unmatchableRules([...deny, ...(allow ?? [])])) {
    console.log(chalk.yellow(`⚠ Permission rule "${rule}" matches no tool. MCP tools are written server__tool, e.g. *__${rule}.`));
  }
  if (options.debug || config.debug) {
    logger.setLogLevel(LogLevel.DEBUG);
    logger.setQuiet(quiet);
  }

  // The conversation store is opened first: a resumed conversation decides the
  // mode and the workspace everything below is built for.
  const storageProvider = await createLocalProvider();
  const conversationManager = new ConversationManager(storageProvider);
  if (options.resume && options.continue) {
    throw new CliUsageError('Use either --resume <id> or --continue, not both.');
  }
  if (options.resume === true && !(interactive && process.stdin.isTTY && process.stdout.isTTY)) {
    throw new CliUsageError(
      interactive
        ? 'Picking a conversation needs a terminal. Use --resume <id> or --continue.'
        : 'jiva run needs --resume <id> or --continue. jiva chat --resume lists conversations to pick from.',
    );
  }
  const workspaceForResume = options.workspace || process.cwd();
  const resumed = options.resume === true
    ? await pickSavedConversation(storageProvider, workspaceForResume)
    : options.resume
      ? await findSavedConversation(storageProvider, options.resume)
      : options.continue
        ? await findLatestConversation(storageProvider, workspaceForResume)
        : undefined;

  let useCodeMode = !!options.code || (config.codeMode?.enabled ?? false);
  if (resumed) {
    const savedIsCode = resumed.metadata.type === 'code';
    if (savedIsCode !== useCodeMode) {
      say(chalk.gray(savedIsCode
        ? 'This is a code-mode conversation: resuming it in code mode.\n'
        : 'This is a chat conversation: resuming it in chat mode, not code mode.\n'));
    }
    useCodeMode = savedIsCode;
  }

  let workspaceDir = options.workspace || process.cwd();
  const savedWorkspace = resumed?.metadata.workspace;
  if (savedWorkspace) {
    if (isDirectory(savedWorkspace)) {
      if (options.workspace && resolve(options.workspace) !== resolve(savedWorkspace)) {
        console.log(chalk.yellow(`⚠ Resuming in the conversation's own workspace, ${savedWorkspace} (ignoring --workspace).\n`));
      }
      workspaceDir = savedWorkspace;
    } else {
      console.log(chalk.yellow(`⚠ The conversation's workspace ${savedWorkspace} no longer exists; using ${workspaceDir}.\n`));
    }
  }

  const extraDirs = resolveAddDirs(options.addDir);

  // Before the model check and the MCP servers: a mistyped path should fail at once.
  if (!isDirectory(workspaceDir)) {
    throw new CliUsageError(`Workspace directory does not exist or is not a folder: ${resolve(workspaceDir)}`);
  }

  const orchestrator = await connectModels(config.models);

  const mcpServers = config.mcpServers;
  addDefaultMcpServers(mcpServers, workspaceDir, extraDirs);
  if (extraDirs.length > 0) {
    say(chalk.gray(`Also allowed: ${extraDirs.join(', ')}\n`));
  }
  // Decide the mode BEFORE starting MCP servers: code mode only needs the
  // servers it actually exposes, so it doesn't pay for `npx` startups of
  // servers it never uses.
  if (hideLog && !options.debug && !config.debug) say(chalk.gray('Starting tools...'));
  const mcpManager = await startMcpServersForMode(mcpServers, useCodeMode, workspaceDir, options.mcp, options.readOnly, approvals?.approve, deny);

  const workspace = new WorkspaceManager({ workspaceDir, directivePath: options.directive, readOnly: options.readOnly });
  await workspace.initialize();

  const { PersonaManager } = await import('../../personas/persona-manager.js');
  const personaManager = new PersonaManager();
  await personaManager.initialize();

  // Persona MCP servers are chat mode only: code mode doesn't expose them.
  if (!useCodeMode) {
    await addPersonaMcpServers(mcpManager, personaManager.getPersonaMCPServers());
  }

  let agent: IAgent;
  if (useCodeMode) {
    const { CodeAgent } = await import('../../code/agent.js');
    // Language servers only serve diagnostics after edits, which a read-only session has none of.
    const lspEnabled = !options.readOnly && options.lsp !== false && (config.codeMode?.lsp?.enabled ?? true);
    const maxIterations = options.maxIterations || config.codeMode?.maxIterations || 50;
    const codeMcpServerNames = resolveCodeModeMcpNames(mcpServers, options.mcp);
    if (codeMcpServerNames.length > 0) {
      logger.info(`Code mode MCP servers: ${codeMcpServerNames.join(', ')}`);
    }

    agent = new CodeAgent({
      orchestrator,
      workspace,
      conversationManager,
      personaManager,
      maxIterations,
      lspEnabled,
      mcpManager: codeMcpServerNames.length > 0 ? mcpManager : undefined,
      mcpServerNames: codeMcpServerNames,
      harness: options.harness === 'evaluator' ? 'evaluator' : undefined,
      readOnly: options.readOnly,
      approve: approvals?.approve,
      deny,
      compactionThreshold: config.codeMode?.compactionThreshold ?? config.compaction?.threshold,
      toolExecution: config.toolExecution,
    });

    const mcpNote = codeMcpServerNames.length > 0 ? ` | MCP: ${codeMcpServerNames.join(', ')}` : '';
    say(chalk.cyan(`\n${CodeAgent.indicator} Code mode active (LSP: ${lspEnabled ? 'on' : 'off'}${mcpNote})\n`));
  } else {
    agent = new DualAgent({
      orchestrator,
      mcpManager,
      workspace,
      conversationManager,
      personaManager,
      maxSubtasks: 20, // Manager's subtask limit (separate from Worker iterations)
      maxIterations: options.maxIterations || 20, // Worker's iteration limit per subtask
      maxToolCalls: options.maxToolCalls,
      autoSave: true,
      condensingThreshold: options.condensingThreshold, // the agent's own default (30) applies when unset; passing 30 here made every run warn that it is deprecated
      compactionThreshold: config.compaction?.threshold,
      maxMessagesBeforeCondense: config.compaction?.maxMessages,
      toolExecution: config.toolExecution,
    });
  }

  if (resumed) {
    await agent.loadConversation(resumed.metadata.id);
    const title = resumed.metadata.title || 'Untitled conversation';
    say(chalk.green(`✓ Resumed "${title}" (${resumed.metadata.messageCount} messages)\n`));
  }

  const planMode = useCodeMode && !!options.plan;
  if (planMode) {
    say(chalk.cyan('Plan mode active: implementation plans will be shown for approval before execution.\n'));
  }

  if (options.readOnly) {
    say(chalk.cyan('Read-only: the agent cannot change files or run commands.\n'));
  }

  if (deny.length > 0) {
    say(chalk.cyan(`Blocked by your permission rules: ${deny.join(', ')}\n`));
  }

  if (approvals) {
    say(chalk.cyan('Ask mode: you approve each call that can change files or run commands.\n'));
  }

  let harness: EvaluatorHarness | undefined;
  if (options.harness === 'evaluator') {
    const { createEvaluatorHarness } = await import('../../evaluator/index.js');
    const { reasoning, toolCalling } = config.models;
    harness = await createEvaluatorHarness(agent, mcpServers, {
      endpoint: reasoning.endpoint,
      apiKey: reasoning.apiKey,
      model: reasoning.defaultModel,
      useHarmonyFormat: reasoning.useHarmonyFormat,
      openrouter: reasoning.openrouter,
      headers: reasoning.headers,
      ...(toolCalling && {
        toolCallingEndpoint: toolCalling.endpoint,
        toolCallingApiKey: toolCalling.apiKey,
        toolCallingModel: toolCalling.defaultModel,
        toolCallingOpenRouter: toolCalling.openrouter,
        toolCallingHeaders: toolCalling.headers,
      }),
      toolExecution: config.toolExecution,
      readOnly: options.readOnly,
      approve: approvals?.approve,
      deny,
    });
    say(chalk.magenta('⚡ Evaluator harness active — a supervisor agent will validate task completion after each response.\n'));
  }

  return { agent, harness, planMode, personaManager, codeMode: useCodeMode, resumed, approvals };
}
