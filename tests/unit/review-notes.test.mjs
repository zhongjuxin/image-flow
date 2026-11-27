import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { BatchState } from '../../src/state.mjs';
import { syncReviewNotes } from '../../src/review-notes.mjs';
import { useTempDir, deferCleanup } from '../helpers/temp-dir.mjs';

function source() {
  return { sourceKey: 'source-key', sourceGroup: 'group_000207', category: '漏油', sourcePath: 'F:\\source\\group_000207.png', sourceSha256: 'a'.repeat(64), bytes: 100, width: 2, height: 1 };
}

function candidate(id, variantId) {
  return { candidateId: id, sourceKey: 'source-key', sourceGroup: 'group_000207', category: '漏油', targetId: 'target01', targetSeq: 1, variantId, variantSeq: Number(variantId.slice(1)), targetDescription: '观察窗', variation: '少量渗油', instruction: '生成少量渗油', outputName: `group_000207_漏油_target01_${variantId}.png` };
}

function setup(t, root) {
  const state = new BatchState(path.join(root, 'state.sqlite'));
  deferCleanup(t, () => state.close());
  state.createBatch({ batchId: 'batch-notes', status: 'running', providerMode: 'fake' });
  state.insertSources([source()]);
  state.savePlan('source-key', [candidate('a', 'v01'), candidate('b', 'v02')]);
  return state;
}

test('review notes explain ai_fail and human_review outcomes by category', async (t) => {
  const root = await useTempDir(t);
  const outputDir = path.join(root, 'output');
  const state = setup(t, root);
  state.updateCandidate('a', { state: 'classified', reviewOutcome: 'valid', reviewVerdict: 'fail', reviewReasonCode: 'WRONG_TARGET', finalRelativePath: 'ai_fail\\漏油\\group_000207_漏油_target01_v01.png' });
  state.updateCandidate('b', { state: 'classified', reviewOutcome: 'technical_failure', reviewReasonCode: 'INVALID_RESPONSE', finalRelativePath: 'human_review\\human_pass\\漏油\\group_000207_漏油_target01_v02.png' });
  await syncReviewNotes({ state, outputDir, reviewModel: 'deepseek-flash' });
  const failNotes = await readFile(path.join(outputDir, 'ai_fail', '漏油', '_ai-review.md'), 'utf8');
  assert.match(failNotes, /缺陷出现在明显错误的物理部位/);
  assert.match(failNotes, /group_000207_漏油_target01_v01.png/);
  const humanNotes = await readFile(path.join(outputDir, 'human_review', 'human_pass', '漏油', '_ai-review.md'), 'utf8');
  assert.match(humanNotes, /审图技术失败（INVALID_RESPONSE），未形成有效质量结论/);
  assert.match(humanNotes, /deepseek-flash/);
});

test('review notes never overwrite a foreign markdown file', async (t) => {
  const root = await useTempDir(t);
  const outputDir = path.join(root, 'output');
  const state = setup(t, root);
  state.updateCandidate('a', { state: 'classified', reviewOutcome: 'valid', reviewVerdict: 'fail', reviewReasonCode: 'WRONG_TARGET', finalRelativePath: 'ai_fail\\漏油\\group_000207_漏油_target01_v01.png' });
  const filePath = path.join(outputDir, 'ai_fail', '漏油', '_ai-review.md');
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, 'human-owned', 'utf8');
  await assert.rejects(syncReviewNotes({ state, outputDir, reviewModel: 'deepseek-flash' }), (error) => error.code === 'OUTPUT_NAME_CONFLICT');
  assert.equal(await readFile(filePath, 'utf8'), 'human-owned');
});
