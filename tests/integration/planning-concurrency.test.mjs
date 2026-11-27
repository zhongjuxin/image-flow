import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { scanSourceDirectory } from '../../src/scanner.mjs';
import { BatchState } from '../../src/state.mjs';
import { createRunner } from '../../src/runner.mjs';
import { createFakeProviders } from '../../src/providers/fake.mjs';
import { FlowError } from '../../src/errors.mjs';
import { makePng } from '../helpers/png-fixture.mjs';
import { useTempDir, deferCleanup } from '../helpers/temp-dir.mjs';

async function setup(t, count) {
  const root = await useTempDir(t);
  const sourceDir = path.join(root, '规划并发原图');
  const outputDir = path.join(root, 'output');
  const runtimeDir = path.join(root, 'runtime');
  await mkdir(path.join(sourceDir, '漏油'), { recursive: true });
  await mkdir(runtimeDir);
  for (let index = 1; index <= count; index++) {
    await writeFile(path.join(sourceDir, '漏油', `group_${String(index).padStart(6, '0')}.png`), makePng());
  }
  const limits = { maxImageBytes: 1024 * 1024, maxImagePixels: 1000000 };
  const sources = await scanSourceDirectory(sourceDir, limits);
  const state = new BatchState(path.join(runtimeDir, 'state.sqlite'));
  deferCleanup(t, () => state.close());
  state.createBatch({ batchId: 'batch-planning-concurrency', status: 'running', sourceDir, outputDir, providerMode: 'fake' });
  state.insertSources(sources);
  const config = {
    provider: { visionModel: 'fake-vision', imageModel: 'fake-image' },
    planning: { concurrency: 4, maxTokens: 16384 },
    generation: { concurrency: 4 },
    review: { concurrency: 4, maxConsecutiveTechnicalFailures: 3, maxTokens: 4096 },
    transport: limits,
    runtime: { cleanupTemporaryImagesOnSuccess: true }
  };
  return { root, sourceDir, outputDir, runtimeDir, sources, state, config };
}

function runnerFor(context, providers) {
  return createRunner({
    config: context.config,
    state: context.state,
    outputDir: context.outputDir,
    runtimeDir: context.runtimeDir,
    batchName: '规划并发原图',
    visionClient: providers.visionClient,
    reviewVisionClient: providers.visionClient,
    imageProvider: providers.imageProvider,
    planningSystemPrompt: 'planning rules',
    reviewSystemPrompt: 'review rules',
    reviewRulesVersion: 'review-v1',
    sleep: async () => {},
    logger: { info() {}, error() {} }
  });
}

test('planning reaches four in flight, refills on completion and writes complete artifacts', async (t) => {
  const context = await setup(t, 10);
  const providers = createFakeProviders();
  const complete = providers.visionClient.complete;
  let active = 0;
  let maximum = 0;
  const held = Array.from({ length: 4 }, () => Promise.withResolvers());
  const firstFour = Promise.withResolvers();
  const fifth = Promise.withResolvers();
  let started = 0;
  providers.visionClient.complete = async (input) => {
    const metadata = JSON.parse(input.messages[1].content[0].text);
    if (!metadata.task) return complete(input);
    const index = started++;
    active++;
    maximum = Math.max(maximum, active);
    if (index === 3) firstFour.resolve();
    if (index === 4) fifth.resolve(active);
    if (index < held.length) await held[index].promise;
    active--;
    return complete(input);
  };
  const running = runnerFor(context, providers).run();
  const wait = (signal) => Promise.race([signal, running.then(() => { throw new Error('Batch finished before the expected planning wave'); }), delay(120_000, null, { ref: false }).then(() => { throw new Error('Planning wave timed out'); })]);
  try {
    await wait(firstFour.promise);
    assert.equal(started, 4);
    held[0].resolve();
    assert.equal(await wait(fifth.promise), 4, 'one free slot refills while the other three plans are still active');
  } finally {
    for (const gate of held) gate.resolve();
    assert.equal((await running).status, 'completed');
  }
  assert.equal(maximum, 4);
  assert.equal(context.state.listAttempts('planning').length, 10);
  assert.ok(context.state.listSources().every((source) => source.planStatus === 'planned'));
  const rows = (await readFile(path.join(context.runtimeDir, 'plan.jsonl'), 'utf8')).trim().split(/\r?\n/).map(JSON.parse);
  assert.equal(rows.length, 10);
  assert.equal(new Set(rows.map((row) => row.output_name)).size, 10);
  assert.ok(rows.every((row) => row.subject && Array.isArray(row.preserves)));
  const prompts = await readFile(path.join(context.outputDir, 'prompts.md'), 'utf8');
  for (const source of context.sources) assert.ok(prompts.includes(source.sourceGroup));
});

test('planning failures and retries stay isolated with cumulative attempt counts', async (t) => {
  const context = await setup(t, 4);
  const providers = createFakeProviders();
  const complete = providers.visionClient.complete;
  const calls = new Map();
  providers.visionClient.complete = async (input) => {
    const metadata = JSON.parse(input.messages[1].content[0].text);
    if (!metadata.task) return complete(input);
    const group = metadata.source_group;
    const count = (calls.get(group) ?? 0) + 1;
    calls.set(group, count);
    if (group === 'group_000002' || (group === 'group_000003' && count < 3)) throw new FlowError('VISION_HTTP_FAILED');
    return complete(input);
  };
  assert.equal((await runnerFor(context, providers).run()).status, 'completed_with_skips');
  assert.equal(calls.get('group_000002'), 6);
  assert.equal(calls.get('group_000003'), 3);
  assert.equal(context.state.getSource(context.sources.find((source) => source.sourceGroup === 'group_000002').sourceKey).planStatus, 'planning_skipped');
  assert.equal(context.state.getSource(context.sources.find((source) => source.sourceGroup === 'group_000003').sourceKey).planStatus, 'planned');
  assert.equal(context.state.listCandidates().length, 3);
});

test('stop prevents queued planning and resume never repeats planned sources', async (t) => {
  const context = await setup(t, 10);
  const providers = createFakeProviders();
  const complete = providers.visionClient.complete;
  const resolvers = new Map();
  let firstCalls = 0;
  providers.visionClient.complete = async (input) => {
    const metadata = JSON.parse(input.messages[1].content[0].text);
    if (!metadata.task) return complete(input);
    firstCalls++;
    if (firstCalls <= 4) {
      await new Promise((resolve) => resolvers.set(metadata.source_group, resolve));
    }
    return complete(input);
  };
  const running = runnerFor(context, providers).run();
  const deadline = Date.now() + 5000;
  while (resolvers.size < 4) {
    if (Date.now() > deadline) throw new Error('first four planning requests did not start');
    await delay(10);
  }
  context.state.requestStop();
  for (const resolve of resolvers.values()) resolve();
  assert.equal((await running).status, 'stopped');
  assert.equal(firstCalls, 4);
  assert.equal(context.state.listAttempts('planning').length, 4);
  assert.equal(context.state.listSources().filter((source) => source.planStatus === 'planned').length, 4);

  context.state.clearStop();
  const resumedProviders = createFakeProviders();
  let resumedPlanningCalls = 0;
  const resumedComplete = resumedProviders.visionClient.complete;
  resumedProviders.visionClient.complete = async (input) => {
    if (JSON.parse(input.messages[1].content[0].text).task) resumedPlanningCalls++;
    return resumedComplete(input);
  };
  assert.equal((await runnerFor(context, resumedProviders).run()).status, 'completed');
  assert.equal(resumedPlanningCalls, 6);
  assert.equal(context.state.listAttempts('planning').length, 10);
  assert.ok(context.state.listSources().every((source) => source.planStatus === 'planned' && source.planAttempts === 1));
});
