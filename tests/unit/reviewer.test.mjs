import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { BatchState } from '../../src/state.mjs';
import { reviewSourceTargets } from '../../src/reviewer.mjs';
import { makePng } from '../helpers/png-fixture.mjs';
import { useTempDir, deferCleanup } from '../helpers/temp-dir.mjs';

const source = { sourceKey: 'source-key', sourceGroup: 'group_000207', category: '漏油', sourcePath: 'F:\\source\\group_000207.png', sourceSha256: 'a'.repeat(64), bytes: 100, width: 2, height: 1 };

function candidate(id, targetId, variantId) {
  return { candidateId: id, sourceKey: source.sourceKey, sourceGroup: source.sourceGroup, category: source.category, targetId, targetSeq: Number(targetId.slice(-2)), variantId, variantSeq: Number(variantId.slice(1)), targetDescription: `位置${targetId}`, variation: `变化${variantId}`, instruction: `提示${id}`, outputName: `${source.sourceGroup}_漏油_${targetId}_${variantId}.png` };
}

function setup(t, state, candidates) {
  deferCleanup(t, () => state.close());
  state.createBatch({ batchId: 'batch-test', status: 'running', providerMode: 'fake' });
  state.insertSources([source]);
  state.savePlan(source.sourceKey, candidates);
  for (const item of candidates) {
    if (item.candidateId === 'failed') {
      state.updateCandidate(item.candidateId, { state: 'generation_skipped' });
    } else {
      state.updateCandidate(item.candidateId, { state: 'downloaded', resultSha256: item.candidateId.repeat(8).slice(0, 64), tempPath: `F:\\tmp\\${item.candidateId}.png` });
    }
  }
}

test('reviewSourceTargets sends one request per target with one source and all ready variants', async (t) => {
  const root = await useTempDir(t);
  const state = new BatchState(path.join(root, 'state.sqlite'));
  const candidates = [candidate('a', 'target01', 'v01'), candidate('b', 'target01', 'v02'), candidate('c', 'target01', 'v03'), candidate('d', 'target02', 'v01'), candidate('failed', 'target03', 'v01')];
  setup(t, state, candidates);
  const requests = [];
  const visionClient = { complete: async ({ messages, onResponse }) => {
    const metadata = JSON.parse(messages[1].content[0].text);
    requests.push({ metadata, parts: messages[1].content });
    onResponse({ usage: { input_tokens: 5 } });
    return JSON.stringify({ results: metadata.candidates.map((item) => ({ output_name: item.output_name, verdict: 'pass', reason_code: 'MATCHES_INSTRUCTION', defect_visibility: 'visible' })) });
  } };
  await reviewSourceTargets({
    state, source, sourceBytes: makePng(), candidates: state.listCandidates(), readResult: async () => makePng(), visionClient,
    model: 'vision-model', systemPrompt: 'rules', reviewRulesVersion: 'rules-v1',
    planContext: { subject: { kind: '工业设备', attributes: ['观察窗'] }, preserves: ['原有光照', '非目标数量'] }
  });
  assert.equal(requests.length, 2);
  assert.equal(state.listAttempts('review')[0].sourceSha256, source.sourceSha256);
  const first = requests.find((request) => request.metadata.target_id === 'target01');
  assert.equal(first.metadata.candidates.length, 3);
  assert.equal(first.metadata.category_rule.id, 'oilleak');
  assert.deepEqual(first.metadata.subject.attributes, ['观察窗']);
  assert.deepEqual(first.metadata.preserves, ['原有光照', '非目标数量']);
  assert.equal(first.parts.filter((part) => part.type === 'image_url').length, 4);
  assert.ok(first.parts.some((part) => part.type === 'text' && part.text === '候选结果图：group_000207_漏油_target01_v01.png'));
  assert.ok(requests.every((request) => request.parts.filter((part) => part.type === 'image_url').every((part) => part.image_url.detail === 'auto')));
  assert.ok(requests.every((request) => !request.metadata.candidates.some((item) => item.output_name.includes('failed'))));
  await reviewSourceTargets({ state, source, sourceBytes: makePng(), candidates: state.listCandidates(), readResult: async () => makePng(), visionClient, model: 'vision-model', systemPrompt: 'rules', reviewRulesVersion: 'rules-v1' });
  assert.equal(requests.length, 2);
});

test('the shipped prompt declares valid tuples and a mixed HTTP 200 is diagnosed without logging raw fields', async (t) => {
  const state = new BatchState(path.join(await useTempDir(t), 'state.sqlite'));
  const candidates = [candidate('a', 'target01', 'v01'), candidate('b', 'target01', 'v02')];
  setup(t, state, candidates);
  const systemPrompt = await readFile(new URL('../../prompts/review-system.txt', import.meta.url), 'utf8');
  const entries = [];
  let calls = 0;
  const visionClient = { complete: async ({ messages, onResponse }) => {
    calls++;
    assert.match(messages[0].content, /^pass \| MATCHES_INSTRUCTION \| visible$/m);
    assert.match(messages[0].content, /^uncertain \| DEFECT_TOO_SUBTLE \| subtle$/m);
    onResponse({ httpStatus: 200, usage: { input_tokens: 12 } });
    return JSON.stringify({ results: [
      { output_name: candidates[0].outputName, verdict: 'pass', reason_code: 'MATCHES_INSTRUCTION', defect_visibility: 'visible' },
      { output_name: candidates[1].outputName, verdict: 'pass', reason_code: 'UNTRUSTED_REASON', defect_visibility: 'visible' },
      { output_name: 'UNTRUSTED_NAME' }
    ] });
  } };
  const run = () => reviewSourceTargets({
    state, source, sourceBytes: makePng(), candidates: state.listCandidates(), readResult: async () => makePng(), visionClient,
    model: 'vision-model', systemPrompt, reviewRulesVersion: 'rules-v2', onValidation: (entry) => entries.push(entry)
  });
  await run();
  const [accepted, rejected] = state.listCandidates();
  assert.equal(accepted.reviewVerdict, 'pass');
  assert.equal(rejected.state, 'review_pending_human');
  assert.equal(rejected.reviewReasonCode, 'INVALID_REVIEW_RESPONSE');
  const [attempt] = state.listAttempts('review');
  assert.equal(attempt.httpStatus, 200);
  assert.equal(attempt.errorCode, 'INVALID_REVIEW_RESPONSE');
  assert.deepEqual(entries[0].diagnostics, { UNKNOWN_OUTPUT_NAME: 1, INVALID_VERDICT_REASON: 1 });
  assert.equal(entries[0].invalidCandidates, 1);
  assert.doesNotMatch(JSON.stringify(entries), /UNTRUSTED|base64/);
  await run();
  assert.equal(calls, 1);
});

test('a technical review failure routes the whole group to human without retrying', async (t) => {
  const root = await useTempDir(t);
  const state = new BatchState(path.join(root, 'state.sqlite'));
  const candidates = [candidate('a', 'target01', 'v01'), candidate('b', 'target01', 'v02')];
  setup(t, state, candidates);
  let calls = 0;
  const visionClient = { complete: async () => { calls++; throw new Error('network failed'); } };
  await reviewSourceTargets({ state, source, sourceBytes: makePng(), candidates: state.listCandidates(), readResult: async () => makePng(), visionClient, model: 'vision-model', systemPrompt: 'rules', reviewRulesVersion: 'rules-v1' });
  assert.equal(calls, 1);
  assert.ok(state.listCandidates().every((item) => item.state === 'review_pending_human' && item.reviewOutcome === 'technical_failure'));
  await reviewSourceTargets({ state, source, sourceBytes: makePng(), candidates: state.listCandidates(), readResult: async () => makePng(), visionClient, model: 'vision-model', systemPrompt: 'rules', reviewRulesVersion: 'rules-v1' });
  assert.equal(calls, 1);
});
