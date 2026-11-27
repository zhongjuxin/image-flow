import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { BatchState } from '../../src/state.mjs';
import { useTempDir, deferCleanup } from '../helpers/temp-dir.mjs';

function manifest() {
  return { batchId: 'batch-test', status: 'running', sourceDir: 'F:\\source', outputDir: 'F:\\output', providerMode: 'fake', createdAt: '2026-01-01T00:00:00.000Z' };
}

function source() {
  return { sourceKey: 'source-key', sourceGroup: 'group_000207', category: '漏油', sourcePath: 'F:\\source\\漏油\\group_000207.png', sourceSha256: 'a'.repeat(64), bytes: 100, width: 2, height: 1 };
}

function candidate() {
  return { candidateId: 'candidate-a', sourceKey: 'source-key', sourceGroup: 'group_000207', category: '漏油', targetId: 'target01', targetSeq: 1, variantId: 'v01', variantSeq: 1, targetDescription: '观察窗', variation: '少量渗油', instruction: '生成少量渗油', outputName: 'group_000207_漏油_target01_v01.png' };
}

function open(t, databasePath) {
  const state = new BatchState(databasePath);
  deferCleanup(t, () => state.close());
  return state;
}

test('createBatch, insertSources and savePlan persist the batch contract', async (t) => {
  const root = await useTempDir(t);
  const state = open(t, path.join(root, 'state.sqlite'));
  state.createBatch(manifest());
  state.insertSources([source()]);
  state.savePlan('source-key', [candidate()]);
  assert.equal(state.getSource('source-key').planStatus, 'planned');
  assert.equal(state.getCandidate('candidate-a').outputName, 'group_000207_漏油_target01_v01.png');
  assert.deepEqual(state.savePlan('source-key', [candidate()]).map((row) => row.candidateId), ['candidate-a']);
  assert.throws(() => state.insertSources([source()]), /UNIQUE|constraint/i);
});

test('savePlan persists subject and preserves as review context', async (t) => {
  const root = await useTempDir(t);
  const state = open(t, path.join(root, 'state.sqlite'));
  state.createBatch(manifest());
  state.insertSources([source()]);
  state.savePlan('source-key', {
    candidates: [candidate()],
    subject: { kind: '工业设备', attributes: ['中央观察窗'] },
    preserves: ['主体结构', '原有光照', '非目标数量']
  });
  assert.deepEqual(state.getPlanContext('source-key'), {
    subject: { kind: '工业设备', attributes: ['中央观察窗'] },
    preserves: ['主体结构', '原有光照', '非目标数量']
  });
});

test('transactions roll back all writes on failure', async (t) => {
  const root = await useTempDir(t);
  const state = open(t, path.join(root, 'state.sqlite'));
  state.createBatch(manifest());
  assert.throws(() => state.transaction(() => {
    state.insertSources([source()]);
    throw new Error('rollback-test');
  }), /rollback-test/);
  assert.equal(state.listSources().length, 0);
});

test('planning attempts survive reopen and the seventh call is denied', async (t) => {
  const root = await useTempDir(t);
  const databasePath = path.join(root, 'state.sqlite');
  const first = new BatchState(databasePath);
  first.createBatch(manifest());
  first.insertSources([source()]);
  assert.equal(first.beginPlanning('source-key', 'vision-model').attemptNumber, 1);
  assert.equal(first.beginPlanning('source-key', 'vision-model').attemptNumber, 2);
  first.close();
  const second = open(t, databasePath);
  assert.equal(second.beginPlanning('source-key', 'vision-model').attemptNumber, 3);
  second.beginPlanning('source-key', 'vision-model');
  second.beginPlanning('source-key', 'vision-model');
  assert.equal(second.beginPlanning('source-key', 'vision-model').attemptNumber, 6);
  assert.equal(second.beginPlanning('source-key', 'vision-model'), null);
  assert.equal(second.getSource('source-key').planAttempts, 6);
});

test('generation attempts update candidate state and never reset', async (t) => {
  const root = await useTempDir(t);
  const state = open(t, path.join(root, 'state.sqlite'));
  state.createBatch(manifest());
  state.insertSources([source()]);
  state.savePlan('source-key', [candidate()]);
  for (let number = 1; number <= 6; number++) {
    const attempt = state.beginGeneration('candidate-a', 'image-model', 'a'.repeat(64));
    assert.equal(attempt.attemptNumber, number);
    state.finishAttempt(attempt.attemptId, { status: number === 6 ? 'unknown' : 'failed', errorCode: 'TEST_FAILURE' });
    state.updateCandidate('candidate-a', { state: 'pending', lastError: 'TEST_FAILURE' });
  }
  assert.equal(state.beginGeneration('candidate-a', 'image-model'), null);
  assert.equal(state.getCandidate('candidate-a').generationAttempts, 6);
  assert.equal(state.listAttempts('generation', 'candidate-a').length, 6);
});

test('only one worker can hold a live lease and an expired lease can be acquired', async (t) => {
  const root = await useTempDir(t);
  const state = open(t, path.join(root, 'state.sqlite'));
  state.createBatch(manifest());
  assert.equal(state.acquireLease({ workerId: 'worker-a', pid: 101, now: 1000, leaseMs: 30000 }), true);
  assert.equal(state.acquireLease({ workerId: 'worker-b', pid: 102, now: 1001, leaseMs: 30000 }), false);
  assert.equal(state.heartbeat({ workerId: 'worker-a', pid: 101, now: 5000, leaseMs: 30000 }), true);
  assert.equal(state.acquireLease({ workerId: 'worker-b', pid: 102, now: 34999, leaseMs: 30000 }), false);
  assert.equal(state.acquireLease({ workerId: 'worker-b', pid: 102, now: 35001, leaseMs: 30000 }), true);
  assert.equal(state.getLease().workerId, 'worker-b');
  state.releaseLease('worker-b');
  assert.equal(state.getLease().workerId, null);
});

test('stop state and grouped technical counts are persisted', async (t) => {
  const root = await useTempDir(t);
  const state = open(t, path.join(root, 'state.sqlite'));
  state.createBatch(manifest());
  state.insertSources([source()]);
  state.savePlan('source-key', [candidate()]);
  assert.equal(state.shouldStop(), false);
  state.requestStop();
  assert.equal(state.shouldStop(), true);
  assert.equal(state.getBatch().status, 'stopping');
  const status = state.readStatus();
  assert.equal(status.sources.planned, 1);
  assert.equal(status.candidates.pending, 1);
  state.clearStop();
  assert.equal(state.shouldStop(), false);
});
