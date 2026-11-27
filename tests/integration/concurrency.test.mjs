import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createRunner } from '../../src/runner.mjs';
import { createFakeProviders } from '../../src/providers/fake.mjs';
import { parsePlan } from '../../src/plan-contract.mjs';
import { setupRunnerContext, rawPlan } from '../helpers/runner-fixture.mjs';

test('runner respects generation and review concurrency limits independently', async (t) => {
  const context = await setupRunnerContext(t);
  const raw = rawPlan(context.source, Array.from({ length: 6 }, (_, target) => [`目标${target + 1}`, [`变体${target + 1}-1`, `变体${target + 1}-2`]]));
  context.state.savePlan(context.source.sourceKey, parsePlan(raw, context.source));
  const providers = createFakeProviders();
  let generationActive = 0;
  let generationMaximum = 0;
  let reviewActive = 0;
  let reviewMaximum = 0;
  const submit = providers.imageProvider.submit;
  providers.imageProvider.submit = async (input) => {
    generationActive++;
    generationMaximum = Math.max(generationMaximum, generationActive);
    try {
      await delay(20);
      return await submit(input);
    } finally {
      generationActive--;
    }
  };
  const complete = providers.visionClient.complete;
  providers.visionClient.complete = async (input) => {
    reviewActive++;
    reviewMaximum = Math.max(reviewMaximum, reviewActive);
    try {
      await delay(20);
      return await complete(input);
    } finally {
      reviewActive--;
    }
  };
  const runner = createRunner({
    config: {
      ...context.config,
      generation: { concurrency: 4 },
      review: { ...context.config.review, concurrency: 4 }
    },
    state: context.state,
    outputDir: context.outputDir,
    runtimeDir: context.runtimeDir,
    batchName: '测试原图集',
    visionClient: providers.visionClient,
    reviewVisionClient: providers.visionClient,
    imageProvider: providers.imageProvider,
    planningSystemPrompt: 'planning rules',
    reviewSystemPrompt: 'review rules',
    reviewRulesVersion: 'review-v1',
    sleep: async () => {},
    logger: { info() {}, error() {} }
  });
  assert.equal((await runner.run()).status, 'completed');
  assert.equal(context.state.listAttempts('generation').length, 12);
  assert.equal(context.state.listAttempts('review').length, 6);
  assert.ok(generationMaximum > 1 && generationMaximum <= 4, `generation maximum ${generationMaximum}`);
  assert.ok(reviewMaximum > 1 && reviewMaximum <= 4, `review maximum ${reviewMaximum}`);
});
