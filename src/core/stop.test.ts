/**
 * Stop has to take effect in whatever state a turn is in: waiting on the model,
 * backing off before a retry, running a command, waiting on an MCP server,
 * inside a sub-agent, or waiting for the user to answer a question.
 *
 * A local HTTP server stands in for the model, so these run the real client and
 * the real agent loops.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ModelClientConfig } from '../models/model-client.js';
import type { CodeAgent as CodeAgentType } from '../code/agent.js';
import type { DualAgent as DualAgentType } from './dual-agent.js';
import type { MCPClient } from '../mcp/client.js';
import type { UserQuestion } from './ask-user.js';

import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

// Agents write logs under the home directory as soon as they are imported, so
// point it at a scratch one first and import them afterwards.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jiva-stop-'));
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { ModelClient } = await import('../models/model-client.js');
const { ModelOrchestrator } = await import('../models/orchestrator.js');
const { CodeAgent } = await import('../code/agent.js');
const { BashTool } = await import('../code/tools/bash.js');
const { LspManager } = await import('../code/lsp/manager.js');
const { DualAgent } = await import('./dual-agent.js');
const { WorkspaceManager } = await import('./workspace.js');
const { ConversationManager } = await import('./conversation-manager.js');
const { MCPServerManager } = await import('../mcp/server-manager.js');
const { runToolBatch, EXCLUSIVE } = await import('./tool-scheduler.js');
const { STOPPED_BY_USER, isAbortError, runWithAbortSignal } = await import('./abort.js');
const { parseAskUserArgs, formatAskUserResult } = await import('./ask-user.js');
const { logger, LogLevel } = await import('../utils/logger.js');

logger.setLogLevel(LogLevel.ERROR);

const posixOnly = { skip: process.platform === 'win32' ? 'uses POSIX shell commands' : false };

// ─── Fake model server ───────────────────────────────────────────────────────

interface Seen {
  body: any;
  /** True once the client has gone away before the reply was sent. */
  aborted: boolean;
}
type Reply = (res: http.ServerResponse, body: any) => void;

const servers: http.Server[] = [];
after(() => {
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
});

async function fakeModel(replies: Reply[]) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw);
      const entry: Seen = { body, aborted: false };
      seen.push(entry);
      res.on('close', () => { if (!res.writableFinished) entry.aborted = true; });
      const reply = replies.length > 1 ? replies.shift()! : replies[0];
      reply(res, body);
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as { port: number };
  return { seen, endpoint: `http://127.0.0.1:${port}/v1/chat/completions` };
}

const say = (content: string, toolCalls?: Array<{ name: string; args: unknown }>): Reply => (res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    choices: [{
      index: 0,
      finish_reason: toolCalls ? 'tool_calls' : 'stop',
      message: {
        role: 'assistant',
        content,
        ...(toolCalls
          ? { tool_calls: toolCalls.map((t, i) => ({ id: `call_${Date.now()}_${i}`, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.args) } })) }
          : {}),
      },
    }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0 },
  }));
};
/** Never answers — a slow generation, or a provider that is stuck. */
const hang: Reply = () => {};

const modelConfig = (endpoint: string, over: Partial<ModelClientConfig> = {}): ModelClientConfig => ({
  endpoint, apiKey: 'k', model: 'fake', type: 'reasoning', ...over,
});

async function workspace() {
  const ws = new WorkspaceManager({ workspaceDir: tmp });
  await ws.initialize();
  return ws;
}

const orchestratorFor = (endpoint: string) =>
  new ModelOrchestrator({ reasoningModel: new ModelClient(modelConfig(endpoint)) });

async function until(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Resolve with the promise, failing if it takes longer than `ms` after a stop. */
async function promptly<T>(p: Promise<T>, what: string, ms = 1500): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}: still running ${ms} ms after stop`)), ms); }),
  ]);
}

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

// ─── Model client ────────────────────────────────────────────────────────────

async function abortedCall(replies: Reply[], over: Partial<ModelClientConfig> = {}, requests = 1) {
  const model = await fakeModel(replies);
  const client = new ModelClient(modelConfig(model.endpoint, over));
  const controller = new AbortController();
  const call = client.chat({ messages: [{ role: 'user', content: 'hi' }], signal: controller.signal });
  const outcome = call.then(() => 'resolved', (e) => e);
  await until(() => model.seen.length >= requests, 'the request');
  await pause(50);
  controller.abort();
  const error = await promptly(outcome, 'model call');
  assert.ok(isAbortError(error), `expected an abort error, got ${error}`);
  return model;
}

test('stop cancels a model call that is still waiting for a response', async () => {
  const model = await abortedCall([hang]);
  await until(() => model.seen[0].aborted, 'the connection to be closed');
});

test('stop cancels a stream that has gone quiet', async () => {
  const model = await abortedCall([(res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
  }], { stream: true });
  await until(() => model.seen[0].aborted, 'the stream to be closed');
});

test('stop cancels the wait before a retry, and no retry is sent', async () => {
  const model = await abortedCall([(res) => { res.writeHead(429, { 'retry-after': '60' }); res.end('slow down'); }]);
  await pause(100);
  assert.equal(model.seen.length, 1);
});

test('stop cancels a rate-limit wait', async () => {
  const model = await fakeModel([say('ok')]);
  const client = new ModelClient(modelConfig(model.endpoint, { maxRequestsPerMinute: 1 }));
  await client.chat({ messages: [{ role: 'user', content: 'one' }] });
  const controller = new AbortController();
  const second = client.chat({ messages: [{ role: 'user', content: 'two' }], signal: controller.signal }).catch((e) => e);
  await pause(50);
  controller.abort();
  assert.ok(isAbortError(await promptly(second, 'throttled call')));
  assert.equal(model.seen.length, 1);
});

test('a call made inside a stopped turn takes the turn signal without being given one', async () => {
  const model = await fakeModel([hang]);
  const orchestrator = orchestratorFor(model.endpoint);
  const controller = new AbortController();
  const call = runWithAbortSignal(controller.signal, () =>
    orchestrator.chat({ messages: [{ role: 'user', content: 'hi' }] })).catch((e) => e);
  await until(() => model.seen.length === 1, 'the request');
  controller.abort();
  assert.ok(isAbortError(await promptly(call, 'scoped call')));
});

// ─── Tools ───────────────────────────────────────────────────────────────────

test('a tool that ignores the stop does not hold the batch open', async () => {
  const controller = new AbortController();
  let secondRan = false;
  const batch = runToolBatch([
    { index: 0, id: 'a', name: 'hung', access: EXCLUSIVE, run: () => new Promise<string>(() => {}) },
    { index: 1, id: 'b', name: 'queued', access: EXCLUSIVE, run: async () => { secondRan = true; return 'x'; } },
  ], { signal: controller.signal, abortGraceMs: 50 });
  await pause(20);
  controller.abort();
  const { outcomes } = await promptly(batch, 'tool batch');
  assert.ok(isAbortError(outcomes[0].error));
  assert.equal(outcomes[1].skipped, true);
  assert.equal(secondRan, false);
});

const toolContext = (signal?: AbortSignal) => ({
  workspaceDir: tmp, signal, lsp: new LspManager({ root: tmp, enabled: false }),
});

/** A command whose real work is done by a grandchild that holds the output pipes. */
const nested = (pidFile: string) => `sh -c 'sleep 30 & echo $! > ${pidFile}; wait' && echo finished`;

async function pidFrom(file: string): Promise<number> {
  await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf-8').trim().length > 0, 'the grandchild');
  return Number(fs.readFileSync(file, 'utf-8').trim());
}

test('stop ends a command and everything it started', posixOnly, async () => {
  const pidFile = path.join(tmp, 'stop.pid');
  const controller = new AbortController();
  const running = BashTool.execute({ command: nested(pidFile) }, toolContext(controller.signal));
  const pid = await pidFrom(pidFile);
  assert.ok(alive(pid));
  controller.abort();
  const output = await promptly(running, 'bash', 2500);
  assert.match(output, /Command stopped by user/);
  assert.doesNotMatch(output, /finished/);
  await until(() => !alive(pid), 'the grandchild to die', 1000);
});

test('stop ends a command that ignores SIGTERM', posixOnly, async () => {
  const pidFile = path.join(tmp, 'stubborn.pid');
  const controller = new AbortController();
  const running = BashTool.execute(
    { command: `trap '' TERM; sleep 30 & echo $! > ${pidFile}; wait` },
    toolContext(controller.signal),
  );
  const pid = await pidFrom(pidFile);
  controller.abort();
  await promptly(running, 'bash', 2500);
  await until(() => !alive(pid), 'the stubborn process to die', 1000);
});

test('a timed-out command takes its children with it', posixOnly, async () => {
  const pidFile = path.join(tmp, 'timeout.pid');
  // Long enough for the shell to start the grandchild on a loaded machine.
  const running = BashTool.execute({ command: nested(pidFile), timeout_ms: 3000 }, toolContext());
  const pid = await pidFrom(pidFile);
  assert.match(await promptly(running, 'bash', 6000), /timed out/);
  await until(() => !alive(pid), 'the grandchild to die', 1000);
});

test('a finished command that left a background process behind does not kill it', posixOnly, async () => {
  const pidFile = path.join(tmp, 'bg.pid');
  const output = await BashTool.execute(
    { command: `sleep 5 > /dev/null 2>&1 & echo $! > ${pidFile}; echo started` },
    toolContext(),
  );
  assert.equal(output, 'started');
  const pid = await pidFrom(pidFile);
  assert.ok(alive(pid), 'a deliberately backgrounded process stays');
  process.kill(pid);
});

test('ordinary command output and exit codes are unchanged', posixOnly, async () => {
  assert.equal(await BashTool.execute({ command: 'echo out; echo err >&2; exit 3' }, toolContext()),
    'out\n[stderr]\nerr\n\n[Exit code: 3]');
  assert.equal(await BashTool.execute({ command: 'true' }, toolContext()), '(no output)');
});

// ─── MCP ─────────────────────────────────────────────────────────────────────

async function slowMcp() {
  const state = { started: 0, cancelled: 0 };
  const server = new McpServer({ name: 'slow', version: '1' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{ name: 'wait', description: 'waits', inputSchema: { type: 'object', properties: {} } }],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (_request, extra) => {
    state.started++;
    await new Promise<void>((resolve) => extra.signal.addEventListener('abort', () => { state.cancelled++; resolve(); }));
    return { content: [{ type: 'text', text: 'cancelled' }] };
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const manager = new MCPServerManager();
  const client: MCPClient = manager.getClient();
  await (client as any).connectWithTransport('slow', clientSide);
  return { manager, client, state };
}

test('stop cancels an MCP call and tells the server', async () => {
  const mcp = await slowMcp();
  const controller = new AbortController();
  const call = mcp.client.executeTool('slow__wait', {}, { signal: controller.signal }).catch((e) => e);
  await until(() => mcp.state.started === 1, 'the tool to start');
  controller.abort();
  assert.ok(isAbortError(await promptly(call, 'MCP call')));
  await until(() => mcp.state.cancelled === 1, 'the cancellation notification');
  await mcp.manager.cleanup();
});

// ─── CodeAgent ───────────────────────────────────────────────────────────────

async function codeAgent(replies: Reply[], extra: Partial<ConstructorParameters<typeof CodeAgentType>[0]> = {}) {
  const model = await fakeModel(replies);
  const agent = new CodeAgent({
    orchestrator: orchestratorFor(model.endpoint), workspace: await workspace(), lspEnabled: false, ...extra,
  });
  return { model, agent };
}

test('CodeAgent: stop during a model call ends the turn, and the next message works', async () => {
  const { model, agent } = await codeAgent([hang, say('second answer')]);
  const turn = agent.chat('first');
  await until(() => model.seen.length === 1, 'the model call');
  agent.stop();
  const result = await promptly(turn, 'CodeAgent');
  assert.equal(result.stopReason, 'stopped');
  assert.equal(result.content, STOPPED_BY_USER);
  await pause(100);
  assert.equal(model.seen.length, 1, 'nothing more is sent after a stop');
  assert.deepEqual(agent.getConversationHistory().map((m) => m.role), ['user', 'assistant']);

  const next = await agent.chat('second');
  assert.equal(next.content, 'second answer');
  assert.equal(next.stopReason, 'completed');
});

test('CodeAgent: stop() immediately after chat() is not lost', async () => {
  const { model, agent } = await codeAgent([hang]);
  const turn = agent.chat('go');
  agent.stop();
  assert.equal((await promptly(turn, 'CodeAgent')).stopReason, 'stopped');
  assert.ok(model.seen.length <= 1);
});

test('CodeAgent: stop while backing off from API errors ends the turn', async () => {
  const { model, agent } = await codeAgent([(res) => { res.writeHead(503, { 'retry-after': '60' }); res.end('busy'); }]);
  const turn = agent.chat('go');
  await until(() => model.seen.length === 1, 'the model call');
  await pause(50);
  agent.stop();
  assert.equal((await promptly(turn, 'CodeAgent')).stopReason, 'stopped');
  assert.equal(model.seen.length, 1);
});

test('CodeAgent: stop during a command kills it and makes no further model call', posixOnly, async () => {
  const pidFile = path.join(tmp, 'agent.pid');
  const { model, agent } = await codeAgent([
    say('running', [{ name: 'bash', args: { command: nested(pidFile) } }, { name: 'bash', args: { command: `touch ${tmp}/should-not-exist` } }]),
    say('must not be asked'),
  ]);
  const turn = agent.chat('go');
  const pid = await pidFrom(pidFile);
  agent.stop();
  assert.equal((await promptly(turn, 'CodeAgent', 2500)).stopReason, 'stopped');
  await until(() => !alive(pid), 'the command to die', 1000);
  assert.equal(model.seen.length, 1);
  assert.equal(fs.existsSync(`${tmp}/should-not-exist`), false);
});

test('CodeAgent: stop reaches a child agent', async () => {
  const { model, agent } = await codeAgent([
    say('delegating', [{ name: 'spawn_code_agent', args: { task: 'sub task' } }]),
    hang,
  ]);
  const turn = agent.chat('go');
  await until(() => model.seen.length === 2, "the child's model call");
  agent.stop();
  assert.equal((await promptly(turn, 'CodeAgent')).stopReason, 'stopped');
  await until(() => model.seen[1].aborted, "the child's request to be cancelled");
  await pause(100);
  assert.equal(model.seen.length, 2);
});

test('CodeAgent: stop during an MCP tool ends the turn', async () => {
  const mcp = await slowMcp();
  const { model, agent } = await codeAgent(
    [say('calling', [{ name: 'slow__wait', args: {} }]), say('must not be asked')],
    { mcpManager: mcp.manager, mcpServerNames: ['slow'] },
  );
  const turn = agent.chat('go');
  await until(() => mcp.state.started === 1, 'the tool to start');
  agent.stop();
  assert.equal((await promptly(turn, 'CodeAgent')).stopReason, 'stopped');
  await until(() => mcp.state.cancelled === 1, 'the cancellation');
  assert.equal(model.seen.length, 1);
  await mcp.manager.cleanup();
});

// ─── DualAgent ───────────────────────────────────────────────────────────────

const noPersona = {
  getActivePersona: () => null, getSystemPromptAddition: () => '', getPersonaMCPServers: () => ({}),
  getPersonas: () => [], getActiveSkills: () => [],
} as any;

function memoryStorage() {
  const saved = new Map<string, any>();
  return {
    saved,
    provider: {
      saveConversation: async (c: any) => { saved.set(c.metadata.id, structuredClone(c)); },
      loadConversation: async (id: string) => saved.get(id) ?? null,
      listConversations: async () => [],
      deleteConversation: async () => {},
    } as any,
  };
}

async function dualAgent(replies: Reply[], extra: Partial<ConstructorParameters<typeof DualAgentType>[0]> = {}) {
  const model = await fakeModel(replies);
  const orchestrator = orchestratorFor(model.endpoint);
  const mcpManager = extra.mcpManager ?? new MCPServerManager();
  const agent = new DualAgent({
    orchestrator, mcpManager, workspace: await workspace(), personaManager: noPersona, maxIterations: 50, ...extra,
  });
  return { model, agent };
}

const plan = (...subtasks: string[]) => say(JSON.stringify({ reasoning: 'r', conversational: false, subtasks }));

test('DualAgent: stop during planning ends the turn and records it', async () => {
  const storage = memoryStorage();
  const { model, agent } = await dualAgent([hang], { conversationManager: new ConversationManager(storage.provider) });
  const turn = agent.chat('please do a long thing for me, with many parts');
  await until(() => model.seen.length === 1, 'the planning call');
  agent.stop();
  const result = await promptly(turn, 'DualAgent');
  assert.equal(result.stopReason, 'stopped');
  await pause(100);
  assert.equal(model.seen.length, 1, 'no title call, no synthesis');
  assert.deepEqual(agent.getConversationHistory().map((m) => m.role), ['user', 'assistant']);
  const [conversation] = [...storage.saved.values()];
  assert.equal(conversation.messages.at(-1).content, STOPPED_BY_USER);
});

test('DualAgent: stop during a Worker model call skips the rest of the plan and the synthesis', async () => {
  const { model, agent } = await dualAgent([plan('first job', 'second job'), hang]);
  const turn = agent.chat('do two jobs');
  await until(() => model.seen.length === 2, 'the Worker call');
  agent.stop();
  const result = await promptly(turn, 'DualAgent');
  assert.equal(result.stopReason, 'stopped');
  await pause(150);
  assert.equal(model.seen.length, 2);
});

test('DualAgent: stop ends the Worker loop that retries transport errors', async () => {
  // A dropped connection has no HTTP status: the Worker feeds it back to the
  // model and tries again, up to its iteration limit.
  const drop: Reply = (res) => setTimeout(() => res.destroy(), 20);
  const { model, agent } = await dualAgent([plan('job'), drop]);
  const turn = agent.chat('do the job');
  await until(() => model.seen.length >= 4, 'some retries');
  agent.stop();
  assert.equal((await promptly(turn, 'DualAgent')).stopReason, 'stopped');
  const sent = model.seen.length;
  await pause(250);
  assert.equal(model.seen.length, sent, 'the retries have ended');
});

test('DualAgent: stop during an MCP tool ends the turn, and the next message works', async () => {
  const mcp = await slowMcp();
  const { model, agent } = await dualAgent(
    [plan('job'), say('', [{ name: 'slow__wait', args: {} }]), say(JSON.stringify({ reasoning: 'chat', conversational: true, subtasks: [] })), say('hello again')],
    { mcpManager: mcp.manager },
  );
  const turn = agent.chat('use the slow tool');
  await until(() => mcp.state.started === 1, 'the tool to start');
  agent.stop();
  assert.equal((await promptly(turn, 'DualAgent')).stopReason, 'stopped');
  await until(() => mcp.state.cancelled === 1, 'the cancellation');
  assert.equal(model.seen.length, 2);
  assert.equal((await agent.chat('hi')).content, 'hello again');
  await mcp.manager.cleanup();
});

test('DualAgent: stop during compaction keeps the history intact', async () => {
  const { model, agent } = await dualAgent([hang], { compactionThreshold: 10, maxMessagesBeforeCondense: 4 });
  const history = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `message number ${i} ${'x'.repeat(200)}` }));
  (agent as any).userConversationHistory = [...history];
  const turn = agent.chat('next');
  await until(() => model.seen.length === 1, 'the summary call');
  agent.stop();
  assert.equal((await promptly(turn, 'DualAgent')).stopReason, 'stopped');
  assert.deepEqual(agent.getConversationHistory().slice(0, history.length), history);
});

// ─── ask_user ────────────────────────────────────────────────────────────────

test('ask_user arguments are read leniently and rejected when there is nothing to ask', () => {
  assert.deepEqual(parseAskUserArgs({ question: 'Which?', options: ['A', 'B', 'A'] }), [
    { id: 'q1', question: 'Which?', options: [{ label: 'A' }, { label: 'B' }], multiSelect: false },
  ]);
  const fromString = parseAskUserArgs({
    questions: JSON.stringify([{ question: 'Which?', header: 'Db', multi_select: true, options: [{ label: 'SQLite', description: 'a file' }] }, 'And why?']),
  });
  assert.equal(fromString.length, 2);
  assert.equal(fromString[0].multiSelect, true);
  assert.deepEqual(fromString[1].options, []);
  assert.throws(() => parseAskUserArgs({}), /needs "questions"/);
});

test('answers are written out for the model', () => {
  const questions = parseAskUserArgs({ questions: [{ question: 'Which db?', options: ['SQLite'] }] });
  assert.match(formatAskUserResult(questions, [{ id: 'q1', selected: ['SQLite'], custom: 'for now' }]), /Which db\?\n {3}Answer: SQLite and added: "for now"/);
  assert.match(formatAskUserResult(questions, null), /without answering/);
});

const ask = say('', [{ name: 'ask_user', args: { questions: [{ question: 'Which colour?', options: ['Red', 'Blue'] }] } }]);

test('ask_user is only offered when the host can show the question', async () => {
  const without = await codeAgent([say('done')]);
  await without.agent.chat('hi');
  assert.ok(!without.model.seen[0].body.tools.some((t: any) => t.function.name === 'ask_user'));
  assert.doesNotMatch(without.model.seen[0].body.messages[0].content, /ask_user/);

  const withHandler = await codeAgent([say('done')], { askUser: async () => null });
  await withHandler.agent.chat('hi');
  assert.ok(withHandler.model.seen[0].body.tools.some((t: any) => t.function.name === 'ask_user'));
});

test('CodeAgent: the model asks, the user answers, the model reads the answer', async () => {
  let asked: UserQuestion[] = [];
  const { model, agent } = await codeAgent([ask, say('painted it blue')], {
    askUser: async (questions) => { asked = questions; return [{ id: 'q1', selected: ['Blue'] }]; },
  });
  const result = await agent.chat('paint it');
  assert.equal(asked[0].question, 'Which colour?');
  const toolMessage = model.seen[1].body.messages.at(-1);
  assert.equal(toolMessage.role, 'tool');
  assert.match(toolMessage.content, /Answer: Blue/);
  assert.equal(result.content, 'painted it blue');
});

test('stop while a question is open ends the turn, even if the host never answers', async () => {
  let handed: AbortSignal | undefined;
  const { model, agent } = await codeAgent([ask], {
    askUser: (_q, context) => { handed = context.signal; return new Promise(() => {}); },
  });
  const turn = agent.chat('paint it');
  await until(() => handed !== undefined, 'the question');
  agent.stop();
  assert.equal((await promptly(turn, 'CodeAgent')).stopReason, 'stopped');
  assert.equal(handed!.aborted, true, 'the host is told to close the question');
  assert.equal(model.seen.length, 1);
});

test('DualAgent: the Worker can ask, and stop closes the question', async () => {
  let handed: AbortSignal | undefined;
  const { model, agent } = await dualAgent([plan('paint'), ask], {
    askUser: (_q, context) => { handed = context.signal; return new Promise(() => {}); },
  });
  const turn = agent.chat('paint it');
  await until(() => handed !== undefined, 'the question');
  assert.ok(model.seen[1].body.tools.some((t: any) => t.function.name === 'ask_user'));
  agent.stop();
  assert.equal((await promptly(turn, 'DualAgent')).stopReason, 'stopped');
  assert.equal(handed!.aborted, true);
  assert.equal(model.seen.length, 2);
});
