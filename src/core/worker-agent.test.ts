/** A worker step retries a rejected request with feedback, but not one that got no response. */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jiva-worker-'));
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { WorkerAgent } = await import('./worker-agent.js');
const { MCPServerManager } = await import('../mcp/server-manager.js');
const { WorkspaceManager } = await import('./workspace.js');
const { ModelError } = await import('../utils/errors.js');
const { logger, LogLevel } = await import('../utils/logger.js');

logger.setLogLevel(LogLevel.ERROR);

async function worker(replies: (Error | string)[]) {
  const workspace = new WorkspaceManager({ workspaceDir: tmp });
  await workspace.initialize();
  const calls = { count: 0 };
  const orchestrator = {
    hasToolCallingModel: () => false,
    chatWithFallback: async () => {
      const reply = replies[Math.min(calls.count++, replies.length - 1)];
      if (reply instanceof Error) throw reply;
      return { content: reply };
    },
  } as any;
  return { agent: new WorkerAgent(orchestrator, new MCPServerManager(), workspace, 5), calls };
}

test('a request that got no response ends the step at once', async () => {
  const gone = new ModelError('fetch failed: connect ECONNREFUSED', 'm', undefined, 'ECONNREFUSED');
  const { agent, calls } = await worker([gone]);
  await assert.rejects(agent.executeSubtask({ instruction: 'go' }), gone);
  assert.equal(calls.count, 1);
});

test('a rejected request is retried with feedback', async () => {
  const { agent, calls } = await worker([new ModelError('API error (400): bad arguments', 'm'), 'done']);
  const result = await agent.executeSubtask({ instruction: 'go' });
  assert.equal(result.result, 'done');
  assert.equal(calls.count, 2);
});
