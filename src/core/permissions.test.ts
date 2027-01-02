/** Config `permissions`: what is offered, what runs and what is asked about. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import os from 'os';
import { MCPClient } from '../mcp/client.js';
import { CodeAgent } from '../code/agent.js';
import { WorkspaceManager } from './workspace.js';
import { Approvals } from './approval.js';
import { matchesRule, unmatchableRules, PermissionsSchema } from './permissions.js';
import { ToolDeclinedError } from '../utils/errors.js';

test('a rule is a whole tool name, with * for any characters', () => {
  assert.ok(matchesRule(['bash'], 'bash'));
  assert.ok(matchesRule(['filesystem__*'], 'filesystem__read_file'));
  assert.ok(matchesRule(['*__shell_exec'], 'mcp-shell-server__shell_exec'));
  assert.ok(!matchesRule(['bash'], 'bash_2'));
  assert.ok(!matchesRule(['shell_exec'], 'mcp-shell-server__shell_exec'));
  assert.ok(!matchesRule(['a.b'], 'axb'));
  assert.ok(!matchesRule(undefined, 'bash'));
});

test('a mistyped rule is refused or reported, not silently ignored', () => {
  assert.ok(!PermissionsSchema.safeParse({ deny: ['bash(git push)'] }).success);
  assert.ok(!PermissionsSchema.safeParse({ denied: ['bash'] }).success);
  assert.ok(!PermissionsSchema.safeParse({ deny: 'bash' }).success);
  assert.deepEqual(unmatchableRules(['bash', 'Bash', 'shell_exec', 'x__y', '*__shell_exec']), ['Bash', 'shell_exec']);
});

test('an MCP client neither offers nor runs a denied tool, even a read-only one', async () => {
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
  const client = new MCPClient();
  client.setDenied(['s__look']);
  await (client as any).connectWithTransport('s', clientSide);

  assert.deepEqual(client.getAllTools().map((t) => t.name), ['s__change']);
  assert.deepEqual(client.getServerTools('s').map((t) => t.name), ['s__change']);
  await assert.rejects(client.executeTool('s__look', {}), ToolDeclinedError);
  await client.executeTool('s__change', {});
  assert.deepEqual(ran, ['change']);
  await client.disconnectAll();
});

test('code mode leaves out denied tools', () => {
  const workspace = new WorkspaceManager({ workspaceDir: os.tmpdir() });
  const agent = new CodeAgent({ orchestrator: {} as any, workspace, lspEnabled: false, deny: ['bash', '*_file'] });
  const names = (agent as any).tools.map((t: any) => t.name);
  assert.deepEqual(names, ['glob', 'grep', 'spawn_code_agent']);
});

test('an allowed tool runs under --ask without a question', async () => {
  const asked: string[] = [];
  const approvals = new Approvals(['s__*']);
  approvals.setPrompt(async ({ tool }) => { asked.push(tool); return 'no'; });
  assert.equal(await approvals.approve({ tool: 's__change', args: {} }), true);
  assert.equal(await approvals.approve({ tool: 'bash', args: {} }), false);
  assert.deepEqual(asked, ['bash']);
});
