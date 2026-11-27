import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createImageFlowMcpServer } from '../../src/mcp-server.mjs';
import { createProcessManager } from '../../src/process-manager.mjs';
import { createRunner } from '../../src/runner.mjs';
import { createFakeProviders } from '../../src/providers/fake.mjs';
import { BatchState } from '../../src/state.mjs';
import { scanSourceDirectory } from '../../src/scanner.mjs';
import { makeProcessContext, waitFor } from '../helpers/process-fixture.mjs';
import { makePng } from '../helpers/png-fixture.mjs';
import { useTempDir, deferCleanup } from '../helpers/temp-dir.mjs';

test('MCP client starts and queries a real fake worker through run and status', async (t) => {
  const context = await makeProcessContext(t);
  const manager = createProcessManager({ config: context.config, env: context.env });
  const server = createImageFlowMcpServer({ manager });
  const client = new Client({ name: 'fake-host-smoke', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  let started;
  deferCleanup(t, async () => {
    if (started) { try { await manager.stop({ batchId: started.structuredContent.batch_id }); } catch {} }
    await client.close();
    await server.close();
  });
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), ['resume', 'run', 'status', 'stop']);
  started = await client.callTool({ name: 'run', arguments: { source_dir: context.sourceDir, output_parent_dir: context.outputParentDir } });
  assert.equal(started.structuredContent.provider_mode, 'fake');
  const batchId = started.structuredContent.batch_id;
  const completed = await waitFor(async () => {
    const status = await client.callTool({ name: 'status', arguments: { batch_id: batchId } });
    return status.structuredContent.status === 'completed' && !status.structuredContent.process_alive ? status : null;
  });
  assert.equal(completed.structuredContent.candidates.classified, 1);
  assert.equal(completed.structuredContent.attempts.planning, 1);
  assert.equal(completed.structuredContent.attempts.generation, 1);
  assert.equal(completed.structuredContent.attempts.review, 1);
  assert.equal(completed.structuredContent.process_alive, false);
});

test('controlled review outcomes exercise new routing, notes and cleanup', async (t) => {
  const root = await useTempDir(t);
  const sourceDir = path.join(root, 'fake-routing-sources');
  const outputDir = path.join(root, 'output');
  const runtimeDir = path.join(root, 'runtime');
  const scenarios = ['PASS', 'FAIL_WRONG_TARGET', 'FAIL_CONFIRMED_NO_DEFECT', 'UNCERTAIN_SUBTLE', 'UNCERTAIN_NO_CHANGE', 'UNCERTAIN_BORDERLINE', 'TECHNICAL_INVALID_JSON'];
  await mkdir(path.join(sourceDir, '漏油'), { recursive: true });
  await mkdir(runtimeDir);
  for (const scenario of scenarios) await writeFile(path.join(sourceDir, '漏油', `${scenario}.png`), makePng());
  const limits = { maxImageBytes: 1024 * 1024, maxImagePixels: 1000000 };
  const sources = await scanSourceDirectory(sourceDir, limits);
  const state = new BatchState(path.join(runtimeDir, 'state.sqlite'));
  deferCleanup(t, () => state.close());
  state.createBatch({ batchId: 'batch-fake-routing', status: 'running', sourceDir, outputDir, providerMode: 'fake' });
  state.insertSources(sources);
  const verdicts = {
    PASS: ['pass', 'MATCHES_INSTRUCTION', 'visible'],
    FAIL_WRONG_TARGET: ['fail', 'WRONG_TARGET', 'visible'],
    FAIL_CONFIRMED_NO_DEFECT: ['fail', 'CONFIRMED_NO_DEFECT', 'absent'],
    UNCERTAIN_SUBTLE: ['uncertain', 'DEFECT_TOO_SUBTLE', 'subtle'],
    UNCERTAIN_NO_CHANGE: ['uncertain', 'INSTRUCTION_NOT_EXECUTED', 'visible'],
    UNCERTAIN_BORDERLINE: ['uncertain', 'BORDERLINE', 'visible']
  };
  const providers = createFakeProviders({
    planForSource: async (source) => ({
      source_group: source.sourceGroup,
      category: source.category,
      subject: { kind: '工业设备', attributes: [] },
      preserves: ['主体结构'],
      targets: [{ target_description: '指定位置', variants: [{ variation: '测试变化', instruction: source.sourceGroup }] }]
    }),
    review: async (metadata) => {
      if (metadata.candidates[0].instruction === 'TECHNICAL_INVALID_JSON') return '{bad-json';
      const [verdict, reasonCode, visibility] = verdicts[metadata.candidates[0].instruction];
      return { results: metadata.candidates.map((candidate) => ({ output_name: candidate.output_name, verdict, reason_code: reasonCode, defect_visibility: visibility, ...(reasonCode === 'WRONG_TARGET' ? { observed_location: '另一侧法兰' } : {}) })) };
    }
  });
  const runner = createRunner({
    config: {
      provider: { visionModel: 'fake-vision', imageModel: 'fake-image' },
      reviewProvider: { model: 'fake-review' },
      planning: { concurrency: 4, maxTokens: 16384 },
      generation: { concurrency: 4 },
      review: { concurrency: 4, maxConsecutiveTechnicalFailures: 3, maxTokens: 4096 },
      transport: limits,
      runtime: { cleanupTemporaryImagesOnSuccess: true }
    },
    state,
    outputDir,
    runtimeDir,
    batchName: 'fake-routing-sources',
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
  const candidates = state.listCandidates();
  assert.equal(candidates.length, 7);
  assert.equal(state.listAttempts('planning').length, 7);
  assert.equal(state.listAttempts('generation').length, 7);
  assert.equal(state.listAttempts('review').length, 7);
  for (const candidate of candidates) {
    const route = candidate.sourceGroup === 'PASS' ? 'ai_pass' : candidate.sourceGroup.startsWith('FAIL_') ? 'ai_fail' : 'human_review/human_pass';
    assert.ok(candidate.finalRelativePath.replaceAll('\\', '/').startsWith(route), `${candidate.sourceGroup} route mismatch`);
    assert.ok(existsSync(path.join(outputDir, candidate.finalRelativePath)), candidate.outputName);
  }
  const failNotes = await readFile(path.join(outputDir, 'ai_fail', '漏油', '_ai-review.md'), 'utf8');
  assert.match(failNotes, /WRONG_TARGET/);
  assert.match(failNotes, /要求位置：指定位置；审图观察位置：另一侧法兰/);
  assert.match(failNotes, /CONFIRMED_NO_DEFECT/);
  const humanNotes = await readFile(path.join(outputDir, 'human_review', 'human_pass', '漏油', '_ai-review.md'), 'utf8');
  for (const code of ['DEFECT_TOO_SUBTLE', 'INSTRUCTION_NOT_EXECUTED', 'BORDERLINE', 'INVALID_REVIEW_RESPONSE']) assert.ok(humanNotes.includes(code), code);
  assert.equal(existsSync(path.join(outputDir, 'ai_pass', '漏油', '_ai-review.md')), false);
  assert.equal(existsSync(path.join(runtimeDir, 'tmp')), false);
});
