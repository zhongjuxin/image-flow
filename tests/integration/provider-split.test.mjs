import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunner } from '../../src/runner.mjs';
import { createFakeProviders } from '../../src/providers/fake.mjs';
import { setupRunnerContext } from '../helpers/runner-fixture.mjs';

test('planning and review use independent clients and model IDs in the same batch', async (t) => {
  const context = await setupRunnerContext(t);
  const planning = createFakeProviders();
  const reviewing = createFakeProviders();
  const planningCalls = [];
  const reviewCalls = [];
  const planningComplete = planning.visionClient.complete;
  planning.visionClient.complete = async (input) => {
    planningCalls.push({ model: input.model, task: Boolean(JSON.parse(input.messages[1].content[0].text).task) });
    return planningComplete(input);
  };
  const reviewComplete = reviewing.visionClient.complete;
  reviewing.visionClient.complete = async (input) => {
    reviewCalls.push({ model: input.model, task: Boolean(JSON.parse(input.messages[1].content[0].text).task) });
    return reviewComplete(input);
  };
  const runner = createRunner({
    config: { ...context.config, reviewProvider: { model: 'deepseek-flash' } },
    state: context.state,
    outputDir: context.outputDir,
    runtimeDir: context.runtimeDir,
    batchName: '测试原图集',
    visionClient: planning.visionClient,
    reviewVisionClient: reviewing.visionClient,
    imageProvider: planning.imageProvider,
    planningSystemPrompt: 'planning rules',
    reviewSystemPrompt: 'review rules',
    reviewRulesVersion: 'review-v1',
    sleep: async () => {},
    logger: { info() {}, error() {} }
  });
  assert.equal((await runner.run()).status, 'completed');
  assert.deepEqual(planningCalls, [{ model: 'fake-vision', task: true }]);
  assert.deepEqual(reviewCalls, [{ model: 'deepseek-flash', task: false }]);
  assert.equal(context.state.listAttempts('planning')[0].model, 'fake-vision');
  assert.equal(context.state.listAttempts('review')[0].model, 'deepseek-flash');
});
