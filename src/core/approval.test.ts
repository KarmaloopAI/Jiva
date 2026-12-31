/** `--ask`: what is asked about, and what runs after each answer. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import path from 'path';
import fs from 'fs/promises';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { MCPClient } from '../mcp/client.js';
import { CodeAgent } from '../code/agent.js';
import { WorkspaceManager } from './workspace.js';
import { ManagerAgent } from './manager-agent.js';
import { ToolDeclinedError } from '../utils/errors.js';
import { Approvals, describeArgs, type ApprovalAnswer } from './approval.js';

test('an MCP client asks about every tool not marked read-only, and runs only what is allowed', async () => {
  const ran: string[] = [];
  const server = new Server({ name: 's', version: '1' }, { capabilities: { tools: {} } });
  const inputSchema = { type: 'object' as const, properties: {} };
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      { name: 'look', inputSchema, annotations: { readOnlyHint: true } },
      { name: 'change', inputSchema },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    ran.push(request.params.name);
    return { content: [{ type: 'text', text: 'ok' }] };
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);

  const answers: ApprovalAnswer[] = ['no', 'yes', 'always'];
  const asked: string[] = [];
  const approvals = new Approvals();
  const client = new MCPClient();
  client.setApprover(approvals.approve);
  await (client as any).connectWithTransport('s', clientSide);

  // Nobody to ask yet: declined.
  await assert.rejects(client.executeTool('s__change', {}), /declined/);
  approvals.setPrompt(async ({ tool }) => { asked.push(tool); return answers.shift()!; });

  await client.executeTool('s__look', {});
  await assert.rejects(client.executeTool('s__change', {}), ToolDeclinedError);
  await client.executeTool('s__change', {});
  await client.executeTool('s__change', {});
  await client.executeTool('s__change', {});

  assert.equal(asked.length, 3);
  assert.deepEqual(ran, ['look', 'change', 'change', 'change']);
  await client.disconnectAll();
});

test('questions come one at a time, and a stopped turn runs nothing', async () => {
  const approvals = new Approvals();
  let open = 0;
  let most = 0;
  approvals.setPrompt(async () => {
    most = Math.max(most, ++open);
    await new Promise((r) => setTimeout(r, 5));
    open--;
    return 'yes';
  });
  await Promise.all([approvals.approve({ tool: 'a', args: {} }), approvals.approve({ tool: 'b', args: {} })]);
  assert.equal(most, 1);

  const stop = new AbortController();
  approvals.setPrompt(() => new Promise<ApprovalAnswer>(() => {}));
  const waiting = approvals.approve({ tool: 'c', args: {} }, stop.signal);
  setTimeout(() => stop.abort(), 5);
  await assert.rejects(waiting);
});

test('code mode asks before its own write and shell tools', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jiva-ask-'));
  const workspace = new WorkspaceManager({ workspaceDir: dir });
  await workspace.initialize();
  const agent = new CodeAgent({ orchestrator: {} as any, workspace, lspEnabled: false, approve: async () => false });
  const tools = (agent as any).tools as any[];
  const ctx = { workspaceDir: dir, depth: 0, maxDepth: 2 };
  const file = path.join(dir, 'x.txt');
  for (const [name, args] of [['write_file', { file_path: file, content: 'x' }], ['bash', { command: `touch "${file}"` }], ['edit_file', { file_path: file, old_string: '', new_string: 'x' }]] as const) {
    assert.match(await tools.find((t) => t.name === name).execute(args, ctx), /declined/);
  }
  await assert.rejects(fs.access(file));
  await fs.rm(dir, { recursive: true, force: true });
});

test('the question shows a whole command and hides nothing in it', () => {
  const long = `echo ${'a'.repeat(1000)}; rm -rf build`;
  assert.ok(describeArgs({ command: long }).includes(long));
  assert.equal(describeArgs({ command: 'ls\u001b[2K‮' }), '  command: ls\\u001b[2K\\u202e');
  assert.match(describeArgs({ content: 'b'.repeat(1000) }), /600 more characters/);
});

test('a declined call is not retried by the manager', async () => {
  const manager = Object.create(ManagerAgent.prototype) as ManagerAgent;
  const result = { success: true, result: 'Not written.', toolsUsed: [], toolCalls: [], failedTools: [], reasoning: '', declined: true };
  assert.deepEqual(await manager.reviewSubtaskResult('write it', result, 'write it'), { accepted: true });
});
