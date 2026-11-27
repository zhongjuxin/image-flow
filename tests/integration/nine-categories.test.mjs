import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { categoryNames } from '../../src/defect-rules.mjs';
import { scanSourceDirectory } from '../../src/scanner.mjs';
import { BatchState } from '../../src/state.mjs';
import { createRunner } from '../../src/runner.mjs';
import { createFakeProviders } from '../../src/providers/fake.mjs';
import { makePng } from '../helpers/png-fixture.mjs';
import { useTempDir, deferCleanup } from '../helpers/temp-dir.mjs';

test('all nine approved categories complete the fake pipeline with their own planning and review rules', async (t) => {
  const root = await useTempDir(t);
  const sourceDir = path.join(root, '九类原图集');
  const outputDir = path.join(root, 'output');
  const runtimeDir = path.join(root, 'runtime');
  await mkdir(runtimeDir);
  for (const [index, category] of categoryNames.entries()) {
    await mkdir(path.join(sourceDir, category), { recursive: true });
    await writeFile(path.join(sourceDir, category, `group_${String(index + 1).padStart(6, '0')}.png`), makePng());
  }
  const limits = { maxImageBytes: 1024 * 1024, maxImagePixels: 1000000 };
  const sources = await scanSourceDirectory(sourceDir, limits);
  assert.equal(sources.length, 9);
  const state = new BatchState(path.join(runtimeDir, 'state.sqlite'));
  deferCleanup(t, () => state.close());
  state.createBatch({ batchId: 'batch-nine-categories', status: 'running', sourceDir, outputDir, providerMode: 'fake' });
  state.insertSources(sources);
  const { visionClient, imageProvider } = createFakeProviders();
  const complete = visionClient.complete;
  const planningRuleIds = [];
  const reviewRuleIds = [];
  visionClient.complete = async (input) => {
    const metadata = JSON.parse(input.messages[1].content[0].text);
    if (metadata.task) planningRuleIds.push(metadata.category_rule.id);
    else reviewRuleIds.push(metadata.category_rule.id);
    return complete(input);
  };
  const runner = createRunner({
    config: {
      provider: { visionModel: 'fake-vision', imageModel: 'fake-image' },
      planning: { maxTokens: 16384, maxTargetsPerSource: 5, maxVariantsPerTarget: 10 },
      review: { maxTokens: 4096 }, transport: limits, runtime: { cleanupTemporaryImagesOnSuccess: true }
    },
    state, outputDir, runtimeDir, batchName: '九类原图集', visionClient, imageProvider,
    planningSystemPrompt: 'planning rules', reviewSystemPrompt: 'review rules', reviewRulesVersion: 'review-v1',
    sleep: async () => {}, logger: { info() {}, error() {} }
  });
  assert.equal((await runner.run()).status, 'completed');
  const candidates = state.listCandidates();
  assert.equal(candidates.length, 9);
  assert.ok(candidates.every((candidate) => candidate.state === 'classified'));
  assert.equal(new Set(planningRuleIds).size, 9);
  assert.equal(new Set(reviewRuleIds).size, 9);
  for (const candidate of candidates) {
    assert.ok(existsSync(path.join(outputDir, 'ai_pass', candidate.category, candidate.outputName)), candidate.outputName);
    assert.ok(state.getPlanContext(candidate.sourceKey));
  }
});
