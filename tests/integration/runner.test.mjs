import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { BatchState } from '../../src/state.mjs';
import { scanSourceDirectory } from '../../src/scanner.mjs';
import { createRunner } from '../../src/runner.mjs';
import { createFakeProviders } from '../../src/providers/fake.mjs';
import { FlowError } from '../../src/errors.mjs';
import { makePng } from '../helpers/png-fixture.mjs';
import { useTempDir, deferCleanup } from '../helpers/temp-dir.mjs';

function plan(source, targets) {
  return { source_group: source.sourceGroup, category: source.category, subject: { kind: '工业设备', attributes: [] }, preserves: [], targets: targets.map((target) => ({ target_description: target.description, variants: target.instructions.map((instruction, index) => ({ variation: `变化${index + 1}`, instruction })) })) };
}

async function setup(t) {
  const root = await useTempDir(t);
  const sourceDir = path.join(root, '测试原图集');
  const outputDir = path.join(root, 'output');
  const runtimeDir = path.join(root, 'runtime');
  await mkdir(path.join(sourceDir, '漏油'), { recursive: true });
  await mkdir(path.join(sourceDir, '螺栓缺失'), { recursive: true });
  await mkdir(runtimeDir);
  await writeFile(path.join(sourceDir, '漏油', 'group_000207.png'), makePng({ width: 3, height: 2 }));
  await writeFile(path.join(sourceDir, '漏油', 'group_000208.png'), makePng({ width: 2, height: 2 }));
  await writeFile(path.join(sourceDir, '螺栓缺失', 'group_000219.png'), makePng());
  const limits = { maxImageBytes: 1024 * 1024, maxImagePixels: 1000000 };
  const sources = await scanSourceDirectory(sourceDir, limits);
  const state = new BatchState(path.join(runtimeDir, 'state.sqlite'));
  deferCleanup(t, () => state.close());
  state.createBatch({ batchId: 'batch-integration', status: 'running', sourceDir, outputDir, providerMode: 'fake' });
  state.insertSources(sources);
  return { root, sourceDir, outputDir, runtimeDir, sources, state, limits };
}

test('runner completes the full variable-count pipeline with independent technical skips', async (t) => {
  const context = await setup(t);
  const { state, outputDir, runtimeDir, sources, limits } = context;
  const reviewCalls = [];
  const generationCalls = new Map();
  const { visionClient, imageProvider } = createFakeProviders({
    planForSource: async (source) => {
      if (source.sourceGroup === 'group_000207') return plan(source, [
        { description: '中央观察窗', instructions: ['中央观察窗少量渗油', '中央观察窗油污扩大'] },
        { description: '左侧接头', instructions: ['左侧接头审查整组失败'] }
      ]);
      if (source.sourceGroup === 'group_000208') return plan(source, [{ description: '管路接头', instructions: ['管路轻微渗油', '失败候选', '管路部分审查缺失'] }]);
      return plan(source, [{ description: '固定螺栓', instructions: ['移除指定螺栓并不确定'] }]);
    },
    generate: async ({ instruction }) => {
      generationCalls.set(instruction, (generationCalls.get(instruction) ?? 0) + 1);
      if (instruction === '失败候选') {
        const error = new FlowError('SUBMIT_HTTP_FAILED');
        error.acceptance = 'failed';
        throw error;
      }
      if (instruction === '中央观察窗少量渗油') return { kind: 'url', url: 'https://fake.invalid/result.png', usage: { input_tokens: 2 }, httpStatus: 200 };
      return { kind: 'base64', bytes: makePng(), usage: { input_tokens: 2 }, httpStatus: 200 };
    },
    review: async (metadata) => {
      reviewCalls.push(metadata);
      if (metadata.source_group === 'group_000207' && metadata.target_id === 'target02') throw new FlowError('REVIEW_CALL_FAILED');
      if (metadata.source_group === 'group_000208') return { results: [{ output_name: metadata.candidates[0].output_name, verdict: 'pass', reason_code: 'MATCHES_INSTRUCTION', defect_visibility: 'visible' }] };
      return { results: metadata.candidates.map((candidate, index) => ({
        output_name: candidate.output_name,
        verdict: candidate.instruction.includes('不确定') ? 'uncertain' : index === 1 ? 'fail' : 'pass',
        reason_code: candidate.instruction.includes('不确定') ? 'NOT_VISIBLE' : index === 1 ? 'ARTIFACTS' : 'MATCHES_INSTRUCTION',
        defect_visibility: candidate.instruction.includes('不确定') ? 'not_visible' : 'visible'
      })) };
    }
  });
  const runner = createRunner({
    config: { provider: { visionModel: 'fake-vision' }, planning: { maxTokens: 4096 }, review: { maxTokens: 4096 }, transport: limits, runtime: { cleanupTemporaryImagesOnSuccess: true } },
    state, outputDir, runtimeDir, batchName: '测试原图集', visionClient, imageProvider,
    planningSystemPrompt: 'planning rules', reviewSystemPrompt: 'review rules', reviewRulesVersion: 'review-v1', sleep: async () => {}, logger: { info() {}, error() {} }
  });
  const result = await runner.run();
  assert.equal(result.status, 'completed_with_skips');
  assert.equal(reviewCalls.length, 4);
  assert.equal(generationCalls.get('失败候选'), 6);
  const group208Review = reviewCalls.find((call) => call.source_group === 'group_000208');
  assert.equal(group208Review.candidates.length, 2);
  assert.ok(!group208Review.candidates.some((candidate) => candidate.instruction === '失败候选'));
  assert.ok(existsSync(path.join(outputDir, 'ai_pass', '漏油', 'group_000207_漏油_target01_v01.png')));
  assert.ok(existsSync(path.join(outputDir, 'ai_fail', '漏油', 'group_000207_漏油_target01_v02.png')));
  assert.ok(existsSync(path.join(outputDir, 'human_review', 'human_pass', '漏油', 'group_000207_漏油_target02_v01.png')));
  assert.ok(existsSync(path.join(outputDir, 'human_review', 'human_pass', '漏油', 'group_000208_漏油_target01_v03.png')));
  assert.ok(!existsSync(path.join(outputDir, 'ai_fail', '漏油', 'group_000208_漏油_target01_v02.png')));
  assert.ok(existsSync(path.join(outputDir, 'human_review', 'human_pass', '螺栓缺失', 'group_000219_螺栓缺失_target01_v01.png')));
  assert.equal(state.listCandidates().filter((candidate) => candidate.state === 'classified').length, 6);
  assert.equal(state.listCandidates().filter((candidate) => candidate.state === 'generation_skipped').length, 1);
  assert.equal(state.listAttempts('review').length, 4);
  assert.equal(existsSync(path.join(runtimeDir, 'tmp')), false);
  const planLines = (await readFile(path.join(runtimeDir, 'plan.jsonl'), 'utf8')).trim().split('\n');
  assert.equal(planLines.length, 7);
  const prompts = await readFile(path.join(outputDir, 'prompts.md'), 'utf8');
  assert.match(prompts, /失败候选/);
  assert.match(prompts, /group_000219/);
  const failNotes = await readFile(path.join(outputDir, 'ai_fail', '漏油', '_ai-review.md'), 'utf8');
  assert.match(failNotes, /ARTIFACTS/);
  assert.match(failNotes, /group_000207_漏油_target01_v02.png/);
  const humanNotes = await readFile(path.join(outputDir, 'human_review', 'human_pass', '漏油', '_ai-review.md'), 'utf8');
  assert.match(humanNotes, /审图技术失败/);
  const missingBoltNotes = await readFile(path.join(outputDir, 'human_review', 'human_pass', '螺栓缺失', '_ai-review.md'), 'utf8');
  assert.match(missingBoltNotes, /NOT_VISIBLE/);
  assert.deepEqual(sources.map((source) => source.planStatus), [undefined, undefined, undefined]);
});

test('soft-limit overflow executes every candidate and leaves visible warnings', async (t) => {
  const context = await setup(t);
  const { state, outputDir, runtimeDir, sources, limits } = context;
  const { visionClient, imageProvider } = createFakeProviders({
    planForSource: async (source) => {
      if (source.sourceGroup !== 'group_000207') return plan(source, [{ description: '正常位置', instructions: ['生成当前类别的一个可辨缺陷'] }]);
      return plan(source, Array.from({ length: 6 }, (_, targetIndex) => ({
        description: `位置${targetIndex + 1}`,
        instructions: Array.from({ length: targetIndex === 0 ? 11 : 1 }, (_, variantIndex) => `位置${targetIndex + 1}的漏油变化${variantIndex + 1}`)
      })));
    }
  });
  const runner = createRunner({
    config: {
      provider: { visionModel: 'fake-vision' },
      planning: { maxTokens: 16384, maxTargetsPerSource: 5, maxVariantsPerTarget: 10 },
      review: { maxTokens: 4096 }, transport: limits, runtime: { cleanupTemporaryImagesOnSuccess: true }
    },
    state, outputDir, runtimeDir, batchName: '测试原图集', visionClient, imageProvider,
    planningSystemPrompt: 'planning rules', reviewSystemPrompt: 'review rules', reviewRulesVersion: 'review-v1',
    sleep: async () => {}, logger: { info() {}, error() {} }
  });
  const result = await runner.run();
  assert.equal(result.status, 'completed');
  const overflowCandidates = state.listCandidates({ sourceKey: sources.find((source) => source.sourceGroup === 'group_000207').sourceKey });
  assert.equal(overflowCandidates.length, 16);
  assert.ok(overflowCandidates.every((candidate) => candidate.state === 'classified'));
  assert.ok(existsSync(path.join(outputDir, 'ai_pass', '漏油', 'group_000207_漏油_target01_v11.png')));
  assert.ok(existsSync(path.join(outputDir, 'ai_pass', '漏油', 'group_000207_漏油_target06_v01.png')));
  const prompts = await readFile(path.join(outputDir, 'prompts.md'), 'utf8');
  assert.match(prompts, /实际 6 个 target，配置上限 5 个/);
  assert.match(prompts, /实际 11 个 v，配置上限 10 个/);
});
