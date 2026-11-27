import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { BatchState } from '../../src/state.mjs';
import { scanSourceDirectory } from '../../src/scanner.mjs';
import { createRunner } from '../../src/runner.mjs';
import { makePng } from './png-fixture.mjs';
import { useTempDir, deferCleanup } from './temp-dir.mjs';

export function rawPlan(source, groups = [['目标位置', ['生成可辨缺陷']]]) {
  return {
    source_group: source.sourceGroup,
    category: source.category,
    subject: { kind: '工业设备', attributes: [] },
    preserves: [],
    targets: groups.map(([description, instructions]) => ({ target_description: description, variants: instructions.map((instruction, index) => ({ variation: `变化${index + 1}`, instruction })) }))
  };
}

export async function setupRunnerContext(t) {
  const root = await useTempDir(t);
  const sourceDir = path.join(root, '测试原图集');
  const outputDir = path.join(root, 'output');
  const runtimeDir = path.join(root, 'runtime');
  await mkdir(path.join(sourceDir, '漏油'), { recursive: true });
  await mkdir(runtimeDir);
  await writeFile(path.join(sourceDir, '漏油', 'group_000207.png'), makePng());
  const limits = { maxImageBytes: 1024 * 1024, maxImagePixels: 1000000 };
  const [source] = await scanSourceDirectory(sourceDir, limits);
  const state = new BatchState(path.join(runtimeDir, 'state.sqlite'));
  deferCleanup(t, () => state.close());
  state.createBatch({ batchId: 'batch-test', status: 'running', sourceDir, outputDir, providerMode: 'fake' });
  state.insertSources([source]);
  const config = {
    provider: { visionModel: 'fake-vision', imageModel: 'fake-image' },
    planning: { maxTokens: 4096 }, review: { maxTokens: 4096 },
    transport: limits, runtime: { cleanupTemporaryImagesOnSuccess: true }
  };
  return { root, sourceDir, outputDir, runtimeDir, source, state, config, limits };
}

export function runnerFor(context, { visionClient, imageProvider, publication, sleep = async () => {} }) {
  return createRunner({
    config: context.config,
    state: context.state,
    outputDir: context.outputDir,
    runtimeDir: context.runtimeDir,
    batchName: '测试原图集',
    visionClient,
    imageProvider,
    planningSystemPrompt: 'planning rules',
    reviewSystemPrompt: 'review rules',
    reviewRulesVersion: 'review-v1',
    publication,
    sleep,
    logger: { info() {}, error() {} }
  });
}
