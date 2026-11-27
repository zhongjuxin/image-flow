import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunner } from '../../src/runner.mjs';
import { createFakeProviders } from '../../src/providers/fake.mjs';
import { parsePlan } from '../../src/plan-contract.mjs';
import { FlowError } from '../../src/errors.mjs';
import { setupRunnerContext, rawPlan } from '../helpers/runner-fixture.mjs';

test('three consecutive technical review failures stop the batch in a resumable stopped state', async (t) => {
  const context = await setupRunnerContext(t);
  const raw = rawPlan(context.source, Array.from({ length: 5 }, (_, index) => [`目标${index + 1}`, [`变体${index + 1}`]]));
  context.state.savePlan(context.source.sourceKey, parsePlan(raw, context.source));
  const providers = createFakeProviders({
    review: async () => { throw new FlowError('REVIEW_CALL_FAILED'); }
  });
  const runner = createRunner({
    config: {
      ...context.config,
      generation: { concurrency: 1 },
      review: { ...context.config.review, concurrency: 1, maxConsecutiveTechnicalFailures: 3 }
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
  const result = await runner.run();
  assert.equal(result.status, 'stopped');
  assert.equal(result.error.code, 'REVIEW_TECHNICAL_FAILURE_CIRCUIT_BREAKER');
  assert.equal(context.state.getBatch().status, 'stopped');
  assert.equal(context.state.getBatch().lastError, 'REVIEW_TECHNICAL_FAILURE_CIRCUIT_BREAKER');
  assert.equal(context.state.listAttempts('review').length, 3);
  assert.equal(context.state.listSources().every((source) => source.planStatus === 'planned'), true);
});
