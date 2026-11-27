import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parsePlan } from '../../src/plan-contract.mjs';
import { renderPromptsMarkdown, writePromptsMarkdown } from '../../src/prompts-md.mjs';
import { useTempDir } from '../helpers/temp-dir.mjs';

const plans = JSON.parse(await readFile(new URL('../fixtures/plans/valid-variable-counts.json', import.meta.url), 'utf8'));
const identity = { sourceKey: 'source-key', sourceGroup: 'group_000207', category: '漏油' };

test('renderPromptsMarkdown groups full instructions by source, target and variant', () => {
  const candidates = parsePlan(plans[1], identity).candidates;
  const markdown = renderPromptsMarkdown({ batchName: '原图集01', batchId: 'batch-test', candidates });
  assert.match(markdown, /# 原图集01/);
  assert.match(markdown, /## group_000207 \/ 漏油/);
  assert.match(markdown, /### target01：中央观察窗/);
  assert.match(markdown, /#### v03：向下流淌/);
  assert.match(markdown, /让中央观察窗下方向下流淌油迹/);
});

test('writePromptsMarkdown refuses to replace a foreign file', async (t) => {
  const outputDir = await useTempDir(t);
  const target = path.join(outputDir, 'prompts.md');
  await writeFile(target, 'human-owned-content', 'utf8');
  const candidates = parsePlan(plans[0], identity).candidates;
  await assert.rejects(writePromptsMarkdown({ outputDir, batchName: '原图集01', batchId: 'batch-test', candidates }), (error) => error.code === 'OUTPUT_NAME_CONFLICT');
  assert.equal(await readFile(target, 'utf8'), 'human-owned-content');
});

test('concurrent first writers cannot replace another batch prompts.md', async (t) => {
  const outputDir = await useTempDir(t);
  const candidates = parsePlan(plans[0], identity).candidates;
  const results = await Promise.allSettled([
    writePromptsMarkdown({ outputDir, batchName: '原图集01', batchId: 'batch-a', candidates }),
    writePromptsMarkdown({ outputDir, batchName: '原图集01', batchId: 'batch-b', candidates })
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  const rejected = results.find((result) => result.status === 'rejected');
  assert.equal(rejected.reason.code, 'OUTPUT_NAME_CONFLICT');
  const winner = results.find((result) => result.status === 'fulfilled');
  const markdown = await readFile(path.join(outputDir, 'prompts.md'), 'utf8');
  assert.ok(winner);
  assert.ok(markdown.includes(results[0] === winner ? 'image-flow-batch:batch-a' : 'image-flow-batch:batch-b'));
});

test('writePromptsMarkdown updates only the current batch document', async (t) => {
  const outputDir = await useTempDir(t);
  const first = parsePlan(plans[0], identity).candidates;
  const second = parsePlan(plans[1], identity).candidates;
  await writePromptsMarkdown({ outputDir, batchName: '原图集01', batchId: 'batch-test', candidates: first });
  await writePromptsMarkdown({ outputDir, batchName: '原图集01', batchId: 'batch-test', candidates: second });
  const markdown = await readFile(path.join(outputDir, 'prompts.md'), 'utf8');
  assert.match(markdown, /image-flow-batch:batch-test/);
  assert.match(markdown, /target02/);
  assert.equal((markdown.match(/## group_000207/g) ?? []).length, 1);
});

test('renderPromptsMarkdown marks soft-limit overflow without removing candidates', () => {
  const raw = structuredClone(plans[0]);
  raw.targets = Array.from({ length: 6 }, (_, targetIndex) => ({
    target_description: `位置${targetIndex + 1}`,
    variants: Array.from({ length: targetIndex === 0 ? 11 : 1 }, (_, variantIndex) => ({
      variation: `变化${variantIndex + 1}`,
      instruction: `位置${targetIndex + 1}的漏油变化${variantIndex + 1}`
    }))
  }));
  const candidates = parsePlan(raw, identity).candidates;
  const markdown = renderPromptsMarkdown({
    batchName: '原图集01', batchId: 'batch-test', candidates,
    planningLimits: { maxTargetsPerSource: 5, maxVariantsPerTarget: 10 }
  });
  assert.match(markdown, /实际 6 个 target，配置上限 5 个/);
  assert.match(markdown, /实际 11 个 v，配置上限 10 个/);
  assert.match(markdown, /### target06/);
  assert.match(markdown, /#### v11/);
});
