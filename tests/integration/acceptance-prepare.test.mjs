import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createProcessManager } from '../../src/process-manager.mjs';
import { BatchState } from '../../src/state.mjs';
import { createFakeProviders } from '../../src/providers/fake.mjs';
import { planSource } from '../../src/planner.mjs';
import { syncPlanningArtifacts } from '../../src/prompts-md.mjs';
import { makeProcessContext, waitFor } from '../helpers/process-fixture.mjs';
import { deferCleanup } from '../helpers/temp-dir.mjs';

test('prepared acceptance plans resume without a second planning call or premature generation', async (t) => {
  const context = await makeProcessContext(t);
  const manager = createProcessManager({ config: context.config, env: context.env });
  const explicitOutputDir = path.join(context.outputParentDir, 'Image-data-origin-01');
  const created = await manager.prepare({ sourceDir: context.sourceDir, outputParentDir: context.outputParentDir, outputDir: explicitOutputDir });
  assert.equal(created.output_dir, explicitOutputDir);
  const batchId = created.batch_id;
  deferCleanup(t, async () => { try { await manager.stop({ batchId }); } catch {} });
  let status = await manager.status({ batchId });
  assert.equal(status.status, 'stopped');
  assert.equal(status.process_alive, false);
  assert.equal(status.attempts.generation ?? 0, 0);
  assert.equal(status.attempts.planning ?? 0, 0);

  const runtimeDir = path.join(context.config.runtime.runtimeDir, batchId);
  const state = new BatchState(path.join(runtimeDir, 'state.sqlite'));
  const { visionClient } = createFakeProviders();
  try {
    const source = state.listSources()[0];
    const sourceBytes = await readFile(source.sourcePath);
    await planSource({
      state, source, sourceBytes, visionClient, model: context.config.provider.visionModel,
      systemPrompt: 'planning rules', maxTokens: context.config.planning.maxTokens, planningLimits: context.config.planning,
      sleep: async () => {}
    });
    await syncPlanningArtifacts({ state, runtimeDir, outputDir: created.output_dir, batchName: path.basename(context.sourceDir), planningLimits: context.config.planning });
  } finally {
    state.close();
  }
  status = await manager.status({ batchId });
  assert.equal(status.candidates.pending, 1);
  assert.equal(status.attempts.planning, 1);
  assert.equal(status.attempts.generation ?? 0, 0);

  await manager.resume({ batchId });
  await waitFor(async () => (await manager.status({ batchId })).status === 'completed');
  status = await manager.status({ batchId });
  assert.equal(status.attempts.planning, 1);
  assert.equal(status.attempts.generation, 1);
  assert.equal(status.attempts.review, 1);
  assert.equal(status.candidates.classified, 1);
});

test('worker scope runs one target and a later full resume does not duplicate attempts', async (t) => {
  const context = await makeProcessContext(t);
  const manager = createProcessManager({ config: context.config, env: context.env });
  const created = await manager.prepare({ sourceDir: context.sourceDir, outputParentDir: context.outputParentDir });
  const batchId = created.batch_id;
  deferCleanup(t, async () => { try { await manager.stop({ batchId }); } catch {} });
  const runtimeDir = path.join(context.config.runtime.runtimeDir, batchId);
  const state = new BatchState(path.join(runtimeDir, 'state.sqlite'));
  let scope;
  try {
    const source = state.listSources()[0];
    scope = { sourceKey: source.sourceKey, targetId: 'target01' };
    const sourceBytes = await readFile(source.sourcePath);
    const { visionClient } = createFakeProviders();
    await planSource({
      state, source, sourceBytes, visionClient, model: context.config.provider.visionModel,
      systemPrompt: 'planning rules', maxTokens: context.config.planning.maxTokens, planningLimits: context.config.planning,
      sleep: async () => {}
    });
    await syncPlanningArtifacts({ state, runtimeDir, outputDir: created.output_dir, batchName: path.basename(context.sourceDir), planningLimits: context.config.planning });
  } finally {
    state.close();
  }
  await manager.resume({ batchId, scope });
  await waitFor(async () => {
    const status = await manager.status({ batchId });
    return status.candidates.classified === 1 && !status.process_alive ? status : null;
  });
  let status = await manager.status({ batchId });
  assert.equal(status.status, 'stopped');
  assert.equal(status.attempts.planning, 1);
  assert.equal(status.attempts.generation, 1);
  assert.equal(status.attempts.review, 1);

  await manager.resume({ batchId });
  await waitFor(async () => (await manager.status({ batchId })).status === 'completed');
  status = await manager.status({ batchId });
  assert.equal(status.attempts.planning, 1);
  assert.equal(status.attempts.generation, 1);
  assert.equal(status.attempts.review, 1);
  assert.equal(status.candidates.classified, 1);
});
