import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProcessManager } from '../../src/process-manager.mjs';
import { makeProcessContext, addSource, waitFor } from '../helpers/process-fixture.mjs';
import { deferCleanup } from '../helpers/temp-dir.mjs';

function trackBatch(t, manager, batches) {
  deferCleanup(t, async () => {
    for (const { batch_id: batchId } of batches) {
      try { await manager.stop({ batchId }); } catch {}
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

test('two batches have independent workers and complete without affecting each other', async (t) => {
  const context = await makeProcessContext(t);
  const manager = createProcessManager({ config: context.config, env: context.env });
  const batches = [];
  trackBatch(t, manager, batches);
  batches.push(await manager.run({ sourceDir: context.sourceDir, outputParentDir: context.outputParentDir }));
  batches.push(await manager.run({ sourceDir: await addSource(context.root), outputParentDir: context.outputParentDir }));
  assert.notEqual(batches[0].batch_id, batches[1].batch_id);
  await waitFor(async () => {
    const statuses = await Promise.all(batches.map(({ batch_id }) => manager.status({ batchId: batch_id })));
    return statuses.every((status) => status.status === 'completed' && !status.process_alive) ? statuses : null;
  });
  const statuses = await Promise.all(batches.map(({ batch_id }) => manager.status({ batchId: batch_id })));
  assert.ok(statuses.every((status) => status.process_alive === false));
  assert.ok(statuses.every((status) => status.planning_warnings.sources.length === 0 && status.planning_warnings.targets.length === 0));
  assert.ok(existsSync(path.join(context.outputParentDir, 'Image_原图集A', 'ai_pass', '漏油', 'group_000207_漏油_target01_v01.png')));
  assert.ok(existsSync(path.join(context.outputParentDir, 'Image_原图集B', 'ai_pass', '漏油', 'group_000208_漏油_target01_v01.png')));
});

test('duplicate resume is rejected, stop finishes the worker and resume continues the same batch', async (t) => {
  const context = await makeProcessContext(t, { delayMs: 2000 });
  const manager = createProcessManager({ config: context.config, env: context.env });
  const batches = [await manager.run({ sourceDir: context.sourceDir, outputParentDir: context.outputParentDir })];
  trackBatch(t, manager, batches);
  const batchId = batches[0].batch_id;
  await waitFor(async () => (await manager.status({ batchId })).attempts.generation >= 1);
  await assert.rejects(manager.resume({ batchId }), (error) => error.code === 'BATCH_ALREADY_RUNNING');
  const stopped = await manager.stop({ batchId });
  assert.ok(['stopping', 'completed'].includes(stopped.status));
  await waitFor(async () => {
    const current = await manager.status({ batchId });
    return ['stopped', 'completed'].includes(current.status) && !current.process_alive ? current : null;
  });
  const resumed = await manager.resume({ batchId });
  assert.ok(['running', 'completed'].includes(resumed.status));
  await waitFor(async () => {
    const current = await manager.status({ batchId });
    return current.status === 'completed' && !current.process_alive ? current : null;
  });
  const status = await manager.status({ batchId });
  assert.equal(status.candidates.classified, 1);
  assert.equal(status.attempts.generation, 1);
});

test('a detached worker survives the control parent process and can be queried by a new manager', async (t) => {
  const context = await makeProcessContext(t, { delayMs: 500 });
  const parentEntry = fileURLToPath(new URL('../helpers/mcp-parent-fixture.mjs', import.meta.url));
  const child = spawn(process.execPath, [parentEntry, context.config.configPath, context.sourceDir, context.outputParentDir], { env: { ...process.env, ...context.env, IMAGE_FLOW_CONFIG: context.config.configPath }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exitCode = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', resolve);
  });
  assert.equal(exitCode, 0, stderr);
  const started = JSON.parse(stdout);
  const manager = createProcessManager({ config: context.config, env: context.env });
  trackBatch(t, manager, [started]);
  await waitFor(async () => (await manager.status({ batchId: started.batch_id })).status === 'completed');
  assert.ok(existsSync(path.join(context.outputParentDir, 'Image_原图集A', 'prompts.md')));
});
