/** `--read-only`: what the model is offered and what actually runs. */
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

test('a read-only MCP client offers and runs only tools marked read-only', async () => {
  const ran: string[] = [];
  const server = new Server({ name: 's', version: '1' }, { capabilities: { tools: {} } });
  const inputSchema = { type: 'object' as const, properties: {} };
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      { name: 'look', inputSchema, annotations: { readOnlyHint: true } },
      { name: 'change', inputSchema, annotations: { readOnlyHint: false } },
      { name: 'unmarked', inputSchema },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    ran.push(request.params.name);
    return { content: [{ type: 'text', text: 'ok' }] };
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);

  const client = new MCPClient();
  client.setReadOnly(true);
  await (client as any).connectWithTransport('s', clientSide);

  assert.deepEqual(client.getAllTools().map((t) => t.name), ['s__look']);
  assert.deepEqual(client.getServerTools('s').map((t) => t.name), ['s__look']);
  await client.executeTool('s__look', {});
  await assert.rejects(client.executeTool('s__change', {}), /read-only/);
  await assert.rejects(client.executeTool('s__unmarked', {}), /read-only/);
  await assert.rejects(client.executeTool('s__absent', {}), /read-only/);
  assert.deepEqual(ran, ['look']);
  await client.disconnectAll();
});

test('a read-only CodeAgent has no edit, write or shell tool, and says so in its directive', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jiva-ro-'));
  const names = (readOnly: boolean, workspace: WorkspaceManager) =>
    (new CodeAgent({ orchestrator: {} as any, workspace, lspEnabled: false, readOnly }) as any).tools.map((t: any) => t.name);

  const workspace = new WorkspaceManager({ workspaceDir: dir, readOnly: true });
  await workspace.initialize();
  assert.deepEqual(names(true, workspace), ['read_file', 'glob', 'grep', 'spawn_code_agent']);
  assert.match(workspace.getDirectivePrompt()!, /Read-only session/);

  const writable = new WorkspaceManager({ workspaceDir: dir });
  await writable.initialize();
  assert.ok(names(false, writable).includes('bash'));
  assert.equal(writable.getDirectivePrompt(), undefined);
  await fs.rm(dir, { recursive: true, force: true });
});
