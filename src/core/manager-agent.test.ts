import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ManagerAgent } from './manager-agent.js';

function setup(verdict: string | Error) {
  const prompts: string[] = [];
  const orchestrator = {
    chat: async ({ messages }: any) => {
      prompts.push(messages.at(-1).content);
      if (verdict instanceof Error) throw verdict;
      return { content: verdict };
    },
  };
  const manager = new ManagerAgent(orchestrator as any, {} as any);
  const review = (over: object = {}) => manager.reviewSubtaskResult(
    'Explain TCP',
    { success: true, result: 'TCP is reliable.', toolsUsed: [], failedTools: [], ...over } as any,
    'what is TCP?',
  );
  return { prompts, review };
}

test('a question answered without tools is accepted when the review says none were needed', async () => {
  for (const verdict of ['ACCEPT', '**ACCEPT**\n']) {
    const { prompts, review } = setup(verdict);
    assert.deepEqual(await review(), { accepted: true });
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /what is TCP\?/);
    assert.match(prompts[0], /TCP is reliable\./);
  }
});

test('a tool-free answer is retried unless the review clearly accepts it', async () => {
  for (const verdict of ['REJECT', 'I cannot ACCEPT this', '', new Error('rate limit')]) {
    const answer = await setup(verdict).review();
    assert.equal(answer.accepted, false);
    assert.match(answer.specificCorrection!, /without using any tools/);
  }
});

test('a failed or empty tool-free result is retried without asking', async () => {
  for (const over of [{ success: false }, { result: '  ' }]) {
    const { prompts, review } = setup('ACCEPT');
    assert.equal((await review(over)).accepted, false);
    assert.equal(prompts.length, 0);
  }
});

test('stopping during the review stops the turn', async () => {
  const stopped = Object.assign(new Error('stopped'), { name: 'AbortError' });
  await assert.rejects(setup(stopped).review(), /stopped/);
});
