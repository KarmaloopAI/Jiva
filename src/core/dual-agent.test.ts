/**
 * A rejected subtask is retried once, and the retry replaces the rejected
 * attempt. Manager and Worker are stubbed to script the verdicts.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jiva-dual-'));
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { DualAgent } = await import('./dual-agent.js');
const { ModelOrchestrator } = await import('../models/orchestrator.js');
const { ModelClient } = await import('../models/model-client.js');
const { MCPServerManager } = await import('../mcp/server-manager.js');
const { WorkspaceManager } = await import('./workspace.js');
const { logger, LogLevel } = await import('../utils/logger.js');

logger.setLogLevel(LogLevel.ERROR);

/** `verdicts` answers each review in order. */
async function run(subtasks: string[], verdicts: boolean[]) {
  const workspace = new WorkspaceManager({ workspaceDir: tmp });
  await workspace.initialize();
  const model = new ModelClient({ endpoint: 'http://127.0.0.1:1', apiKey: 'k', model: 'fake', type: 'reasoning' });
  const agent = new DualAgent({
    orchestrator: new ModelOrchestrator({ reasoningModel: model }),
    mcpManager: new MCPServerManager(),
    workspace,
    personaManager: { getActivePersona: () => null, getSystemPromptAddition: () => '' } as any,
  });

  const ran: string[] = [];
  const reviewed: string[] = [];
  let synthesized: any[] = [];
  Object.assign((agent as any).manager, {
    createPlan: async () => ({ subtasks, reasoning: 'r' }),
    reviewSubtaskResult: async (subtask: string) => {
      reviewed.push(subtask);
      return verdicts.shift()
        ? { accepted: true }
        : { accepted: false, specificCorrection: `Retry: ${subtask}` };
    },
    synthesizeResponse: async (results: any[]) => {
      synthesized = results;
      return 'done';
    },
  });
  (agent as any).worker.executeSubtask = async ({ instruction }: { instruction: string }) => {
    ran.push(instruction);
    return { success: true, result: `result ${ran.length}`, toolsUsed: [], failedTools: [], reasoning: '' };
  };

  await agent.chat('go');
  return { ran, reviewed, synthesized };
}

test('a successful retry replaces the rejected attempt', async () => {
  const { ran, reviewed, synthesized } = await run(['A', 'B'], [false, true, true]);
  assert.deepEqual(ran, ['A', 'Retry: A', 'B']);
  assert.deepEqual(reviewed, ['A', 'A', 'B']);
  assert.deepEqual(synthesized, [
    { subtask: 'A', result: 'result 2', accepted: true },
    { subtask: 'B', result: 'result 3', accepted: true },
  ]);
});

test('each subtask gets exactly one retry and one entry', async () => {
  const { ran, synthesized } = await run(['A', 'B'], [false, false, false, false]);
  assert.deepEqual(ran, ['A', 'Retry: A', 'B', 'Retry: B']);
  assert.deepEqual(synthesized, [
    { subtask: 'A', result: 'result 2', accepted: false },
    { subtask: 'B', result: 'result 4', accepted: false },
  ]);
});

test('it can be built without a persona manager', async () => {
  const workspace = new WorkspaceManager({ workspaceDir: tmp });
  await workspace.initialize();
  assert.doesNotThrow(() => new DualAgent({ orchestrator: {} as any, mcpManager: {} as any, workspace }));
});
