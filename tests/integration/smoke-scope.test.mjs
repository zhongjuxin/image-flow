import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createRunner } from '../../src/runner.mjs';
import { createFakeProviders } from '../../src/providers/fake.mjs';
import { parsePlan } from '../../src/plan-contract.mjs';
import { setupRunnerContext, rawPlan } from '../helpers/runner-fixture.mjs';

function runnerFor(context, providers, executionScope = null) {
  return createRunner({
    config: context.config,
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
    executionScope,
    sleep: async () => {},
    logger: { info() {}, error() {} }
  });
}

test('single-target smoke completes only its group and full resume avoids duplicate work', async (t) => {
  const context = await setupRunnerContext(t);
  const raw = rawPlan(context.source, [
    ['目标一', ['变体一', '变体二']],
    ['目标二', ['变体三', '变体四']]
  ]);
  const parsed = parsePlan(raw, context.source);
  context.state.savePlan(context.source.sourceKey, parsed);
  const providers = createFakeProviders();
  const scope = { sourceKey: context.source.sourceKey, targetId: 'target01' };
  const smoke = await runnerFor(context, providers, scope).run();
  assert.equal(smoke.status, 'smoke_completed');
  assert.deepEqual(smoke.candidates, { classified: 2 });
  assert.equal(context.state.getBatch().status, 'stopped');
  assert.equal(context.state.listCandidates({ sourceKey: scope.sourceKey, targetId: 'target01' }).every((candidate) => candidate.state === 'classified'), true);
  assert.equal(context.state.listCandidates({ sourceKey: scope.sourceKey, targetId: 'target02' }).every((candidate) => candidate.state === 'pending'), true);
  assert.equal(context.state.listAttempts('generation').length, 2);
  assert.equal(context.state.listAttempts('review').length, 1);
  assert.equal(context.state.listAttempts('planning').length, 0);
  assert.equal(existsSync(path.join(context.runtimeDir, 'tmp')), true);

  const full = await runnerFor(context, providers).run();
  assert.equal(full.status, 'completed');
  assert.equal(context.state.listCandidates().every((candidate) => candidate.state === 'classified'), true);
  assert.equal(context.state.listAttempts('generation').length, 4);
  assert.equal(context.state.listAttempts('review').length, 2);
  assert.equal(context.state.listAttempts('planning').length, 0);
  assert.equal(existsSync(path.join(context.runtimeDir, 'tmp')), false);
});
