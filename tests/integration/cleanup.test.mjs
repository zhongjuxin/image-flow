import test from 'node:test';
import assert from 'node:assert/strict';
import { rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { storeTemporaryImage, publishImage, verifyTemporaryImage } from '../../src/publication.mjs';
import { createFakeProviders } from '../../src/providers/fake.mjs';
import { FlowError } from '../../src/errors.mjs';
import { setupRunnerContext, runnerFor } from '../helpers/runner-fixture.mjs';

test('a cleanup failure marks the batch failed instead of throwing or claiming completion', async (t) => {
  const context = await setupRunnerContext(t);
  const providers = createFakeProviders();
  const publication = {
    storeTemporaryImage,
    publishImage,
    verifyTemporaryImage,
    cleanupTemporaryImages: async () => { throw new FlowError('OUTPUT_NOT_WRITABLE'); }
  };
  const result = await runnerFor(context, { ...providers, publication }).run();
  assert.equal(result.status, 'failed');
  assert.equal(context.state.getBatch().status, 'failed');
});

test('human file movement after classification is not rolled back or counted on resume', async (t) => {
  const context = await setupRunnerContext(t);
  const providers = createFakeProviders();
  const runner = runnerFor(context, providers);
  assert.equal((await runner.run()).status, 'completed');
  const finalPath = path.join(context.outputDir, 'ai_pass', '漏油', 'group_000207_漏油_target01_v01.png');
  const humanPath = path.join(context.outputDir, 'human_review', 'human_fail', '漏油', 'group_000207_漏油_target01_v01.png');
  await rename(finalPath, humanPath);
  assert.equal((await runnerFor(context, providers).run()).status, 'completed');
  assert.ok(existsSync(humanPath));
  assert.ok(!existsSync(finalPath));
  assert.equal(context.state.getCandidate(context.state.listCandidates()[0].candidateId).state, 'classified');
});
