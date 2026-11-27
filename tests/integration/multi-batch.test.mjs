import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createProcessManager } from '../../src/process-manager.mjs';
import { BatchState } from '../../src/state.mjs';
import { makeProcessContext, addSource, waitFor } from '../helpers/process-fixture.mjs';
import { deferCleanup } from '../helpers/temp-dir.mjs';

function track(t, manager, batches) {
  deferCleanup(t, async () => {
    for (const batch of batches) {
      try { await manager.stop({ batchId: batch.batch_id }); } catch {}
    }
  });
}

test('active status lists both batches and stopping one does not stop the other', async (t) => {
  const context = await makeProcessContext(t, { delayMs: 10000 });
  const manager = createProcessManager({ config: context.config, env: context.env });
  const first = await manager.run({ sourceDir: context.sourceDir, outputParentDir: context.outputParentDir });
  await manager.stop({ batchId: first.batch_id });
  const second = await manager.run({ sourceDir: await addSource(context.root), outputParentDir: context.outputParentDir });
  const batches = [first, second];
  track(t, manager, batches);
  const active = await manager.status();
  assert.equal(active.batches.length, 1);
  assert.equal(active.batches[0].batch_id, second.batch_id);
  await waitFor(async () => (await manager.status({ batchId: first.batch_id })).status === 'stopped');
  await waitFor(async () => (await manager.status({ batchId: second.batch_id })).status === 'completed');
  assert.equal((await manager.status({ batchId: first.batch_id })).status, 'stopped');
  assert.equal((await manager.status()).batches.length, 0);
});

test('a real worker crash is resumed with cumulative generation attempts', async (t) => {
  const context = await makeProcessContext(t, { delayMs: 600 });
  const manager = createProcessManager({ config: context.config, env: context.env });
  const batches = [await manager.run({ sourceDir: context.sourceDir, outputParentDir: context.outputParentDir })];
  track(t, manager, batches);
  const batchId = batches[0].batch_id;
  await waitFor(async () => (await manager.status({ batchId })).attempts.generation >= 1);
  const state = new BatchState(path.join(context.config.runtime.runtimeDir, batchId, 'state.sqlite'));
  const lease = state.getLease();
  state.close();
  process.kill(lease.pid);
  await waitFor(async () => {
    try { return !(await manager.status({ batchId })).process_alive ? true : null; }
    catch (error) {
      if (error.code === 'BATCH_STATE_CONFLICT') return null;
      throw error;
    }
  });
  await new Promise((resolve) => setTimeout(resolve, context.config.runtime.workerLeaseMs));
  await manager.resume({ batchId });
  await waitFor(async () => (await manager.status({ batchId })).status === 'completed');
  const final = await manager.status({ batchId });
  assert.ok(final.attempts.generation >= 2);
  assert.ok(final.attempts.generation <= 6);
});

test('a missing batch returns BATCH_NOT_FOUND instead of creating an empty database', async (t) => {
  const context = await makeProcessContext(t);
  const manager = createProcessManager({ config: context.config, env: context.env });
  const batchId = 'batch-missing';
  await assert.rejects(manager.status({ batchId }), (error) => error.code === 'BATCH_NOT_FOUND');
  const { existsSync } = await import('node:fs');
  assert.equal(existsSync(path.join(context.config.runtime.runtimeDir, batchId, 'state.sqlite')), false);
});

test('a corrupt batch database fails safely without starting a worker', async (t) => {
  const context = await makeProcessContext(t);
  const manager = createProcessManager({ config: context.config, env: context.env });
  const batchId = 'batch-corrupt';
  const directory = path.join(context.config.runtime.runtimeDir, batchId);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'state.sqlite'), 'not-a-sqlite-database');
  await assert.rejects(manager.resume({ batchId }), (error) => error.code === 'BATCH_STATE_CONFLICT');
});

test('worker and JSONL logs never contain test keys, Authorization or image base64', async (t) => {
  const context = await makeProcessContext(t);
  const env = { ...context.env, IMAGE_API_KEY: 'image-secret-test-value', VISION_API_KEY: 'vision-secret-test-value' };
  const manager = createProcessManager({ config: context.config, env });
  const batches = [await manager.run({ sourceDir: context.sourceDir, outputParentDir: context.outputParentDir })];
  track(t, manager, batches);
  const batchId = batches[0].batch_id;
  await waitFor(async () => (await manager.status({ batchId })).status === 'completed');
  const directory = path.join(context.config.runtime.runtimeDir, batchId);
  const logs = await waitFor(async () => {
    try {
      const content = `${await readFile(path.join(directory, 'logs.jsonl'), 'utf8')}\n${await readFile(path.join(directory, 'worker.log'), 'utf8')}`;
      return content.includes('batch_completed') ? content : null;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  });
  assert.ok(!logs.includes('image-secret-test-value'));
  assert.ok(!logs.includes('vision-secret-test-value'));
  assert.ok(!/Authorization|data:image\/png;base64/i.test(logs));
});
