import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { parsePlan } from '../../src/plan-contract.mjs';
import { makeReviewGroupId } from '../../src/reviewer.mjs';
import { storeTemporaryImage, publishImage } from '../../src/publication.mjs';
import { createFakeProviders } from '../../src/providers/fake.mjs';
import { setupRunnerContext, runnerFor, rawPlan } from '../helpers/runner-fixture.mjs';
import { deferred } from '../helpers/deferred.mjs';
import { makePng } from '../helpers/png-fixture.mjs';

test('stop finishes the in-flight download but starts no new generation or review; resume continues', async (t) => {
  const context = await setupRunnerContext(t);
  const blocked = deferred();
  const started = deferred();
  const calls = [];
  const providers = createFakeProviders({
    planForSource: async (source) => rawPlan(source, [['目标位置', ['first', 'second']]]),
    generate: async ({ instruction }) => {
      calls.push(instruction);
      if (instruction === 'first') {
        started.resolve();
        return blocked.promise;
      }
      return { kind: 'base64', bytes: makePng() };
    }
  });
  const running = runnerFor(context, providers).run();
  await started.promise;
  const callsAtStop = [...calls];
  context.state.requestStop();
  blocked.resolve({ kind: 'base64', bytes: makePng() });
  assert.deepEqual(await running, { status: 'stopped' });
  assert.deepEqual(calls, callsAtStop);
  assert.equal(context.state.listAttempts('review').length, 0);
  assert.ok(existsSync(path.join(context.runtimeDir, 'tmp')));
  context.state.clearStop();
  const callsAtResume = [...calls];
  const resumed = await runnerFor(context, providers).run();
  assert.equal(resumed.status, 'completed');
  assert.deepEqual(calls, callsAtResume);
  assert.equal(context.state.listCandidates().filter((candidate) => candidate.state === 'classified').length, 2);
  assert.equal(calls.filter((call) => call === 'first').length, 1);
  assert.equal(calls.filter((call) => call === 'second').length, 1);
  assert.equal(existsSync(path.join(context.runtimeDir, 'tmp')), false);
});

test('an interrupted submitting attempt is unknown and retry numbers continue', async (t) => {
  const context = await setupRunnerContext(t);
  const { state, source } = context;
  const [candidate] = parsePlan(rawPlan(source), source).candidates;
  state.savePlan(source.sourceKey, [candidate]);
  const first = state.beginGeneration(candidate.candidateId, 'fake-image');
  state.finishAttempt(first.attemptId, { status: 'unknown', errorCode: 'HTTP_TIMEOUT' });
  state.updateCandidate(candidate.candidateId, { state: 'generation_retrying', lastError: 'HTTP_TIMEOUT' });
  state.beginGeneration(candidate.candidateId, 'fake-image');
  let submissions = 0;
  const providers = createFakeProviders({ generate: async () => { submissions++; return { kind: 'base64', bytes: makePng() }; } });
  const result = await runnerFor(context, providers).run();
  assert.equal(result.status, 'completed');
  assert.equal(submissions, 1);
  assert.equal(state.getCandidate(candidate.candidateId).generationAttempts, 3);
  assert.equal(state.listAttempts('generation', candidate.candidateId).length, 3);
  assert.equal(state.listAttempts('generation', candidate.candidateId)[1].status, 'unknown');
});

test('a valid temporary PNG from a crash after base64 storage is adopted without regeneration', async (t) => {
  const context = await setupRunnerContext(t);
  const { state, source, runtimeDir, limits, outputDir } = context;
  const [candidate] = parsePlan(rawPlan(source), source).candidates;
  state.savePlan(source.sourceKey, [candidate]);
  state.beginGeneration(candidate.candidateId, 'fake-image');
  const stored = await storeTemporaryImage({ runtimeDir, candidate, bytes: makePng(), limits });
  let submissions = 0;
  const providers = createFakeProviders({ generate: async () => { submissions++; return { kind: 'base64', bytes: makePng() }; } });
  const result = await runnerFor(context, providers).run();
  assert.equal(result.status, 'completed');
  assert.equal(submissions, 0);
  assert.equal(state.getCandidate(candidate.candidateId).resultSha256, stored.sha256);
  assert.ok(existsSync(path.join(outputDir, 'ai_pass', '漏油', candidate.outputName)));
});

test('an interrupted review becomes human review without a second review call', async (t) => {
  const context = await setupRunnerContext(t);
  const { state, source, runtimeDir, limits, outputDir } = context;
  const [candidate] = parsePlan(rawPlan(source), source).candidates;
  state.savePlan(source.sourceKey, [candidate]);
  const stored = await storeTemporaryImage({ runtimeDir, candidate, bytes: makePng(), limits });
  state.updateCandidate(candidate.candidateId, { state: 'downloaded', tempPath: stored.tempPath, resultSha256: stored.sha256 });
  state.beginReview(makeReviewGroupId(source.sourceKey, candidate.targetId), [candidate.candidateId], 'fake-vision');
  let reviews = 0;
  const providers = createFakeProviders({ review: async () => { reviews++; return { results: [] }; } });
  const result = await runnerFor(context, providers).run();
  assert.equal(result.status, 'completed');
  assert.equal(reviews, 0);
  assert.equal(state.getCandidate(candidate.candidateId).reviewOutcome, 'technical_failure');
  assert.ok(existsSync(path.join(outputDir, 'human_review', 'human_pass', '漏油', candidate.outputName)));
});

test('crash recovery closes attempts when planning and generation responses were already saved', async (t) => {
  const context = await setupRunnerContext(t);
  const { state, source, runtimeDir, limits } = context;
  const [candidate] = parsePlan(rawPlan(source), source).candidates;
  state.beginPlanning(source.sourceKey, 'fake-vision');
  state.savePlan(source.sourceKey, [candidate]);
  state.beginGeneration(candidate.candidateId, 'fake-image', source.sourceSha256);
  const stored = await storeTemporaryImage({ runtimeDir, candidate, bytes: makePng(), limits });
  state.updateCandidate(candidate.candidateId, { state: 'download_pending', tempPath: stored.tempPath, resultSha256: stored.sha256, responseKind: 'base64' });
  const result = await runnerFor(context, createFakeProviders()).run();
  assert.equal(result.status, 'completed');
  assert.equal(state.listAttempts('planning')[0].status, 'succeeded');
  assert.equal(state.listAttempts('generation')[0].status, 'succeeded');
});

test('a published matching file is adopted when the process crashed before classified was saved', async (t) => {
  const context = await setupRunnerContext(t);
  const { state, source, runtimeDir, limits, outputDir } = context;
  const [candidate] = parsePlan(rawPlan(source), source).candidates;
  state.savePlan(source.sourceKey, [candidate]);
  const stored = await storeTemporaryImage({ runtimeDir, candidate, bytes: makePng(), limits });
  state.updateCandidate(candidate.candidateId, { state: 'downloaded', tempPath: stored.tempPath, resultSha256: stored.sha256, reviewOutcome: 'valid', reviewVerdict: 'pass', reviewReasonCode: 'MATCHES_INSTRUCTION' });
  await publishImage({ outputDir, candidate: state.getCandidate(candidate.candidateId), route: 'ai_pass', limits });
  let submissions = 0;
  const providers = createFakeProviders({ generate: async () => { submissions++; return { kind: 'base64', bytes: makePng() }; } });
  const result = await runnerFor(context, providers).run();
  assert.equal(result.status, 'completed');
  assert.equal(submissions, 0);
  assert.equal(state.getCandidate(candidate.candidateId).state, 'classified');
});
