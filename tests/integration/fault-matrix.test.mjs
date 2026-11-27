import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createFakeProviders } from '../../src/providers/fake.mjs';
import { createImageProvider } from '../../src/providers/image.mjs';
import { FlowError } from '../../src/errors.mjs';
import { parsePlan } from '../../src/plan-contract.mjs';
import { storeTemporaryImage, publishImage, verifyTemporaryImage } from '../../src/publication.mjs';
import { setupRunnerContext, runnerFor, rawPlan } from '../helpers/runner-fixture.mjs';
import { makePng } from '../helpers/png-fixture.mjs';

test('six unknown submissions end as generation_unknown_skipped with no review or seventh request', async (t) => {
  const context = await setupRunnerContext(t);
  let submissions = 0;
  const providers = createFakeProviders({ generate: async () => {
    submissions++;
    const error = new FlowError('HTTP_TIMEOUT');
    error.acceptance = 'unknown';
    throw error;
  } });
  const result = await runnerFor(context, providers).run();
  assert.equal(result.status, 'completed_with_skips');
  assert.equal(submissions, 6);
  const [candidate] = context.state.listCandidates();
  assert.equal(candidate.state, 'generation_unknown_skipped');
  assert.equal(candidate.generationAttempts, 6);
  assert.equal(context.state.listAttempts('review').length, 0);
  assert.ok(context.state.listAttempts('generation').every((attempt) => attempt.status === 'unknown'));
  assert.equal(existsSync(path.join(context.outputDir, 'ai_fail', '漏油', candidate.outputName)), false);
});

test('a generation that fails twice and then succeeds keeps the same candidate and finishes', async (t) => {
  const context = await setupRunnerContext(t);
  let submissions = 0;
  const providers = createFakeProviders({ generate: async () => {
    submissions++;
    if (submissions < 3) {
      const error = new FlowError('SUBMIT_HTTP_FAILED');
      error.acceptance = 'failed';
      throw error;
    }
    return { kind: 'base64', bytes: makePng() };
  } });
  assert.equal((await runnerFor(context, providers).run()).status, 'completed');
  assert.equal(submissions, 3);
  assert.equal(context.state.listAttempts('generation')[0].sourceSha256, context.source.sourceSha256);
  assert.equal(context.state.listCandidates()[0].state, 'classified');
});

test('a URL result recovers on the third download without another generation request', async (t) => {
  const context = await setupRunnerContext(t);
  const png = makePng();
  let posts = 0;
  let downloads = 0;
  const transport = {
    post: async () => {
      posts++;
      return { status: 200, headers: { 'content-type': 'application/json' }, bytes: Buffer.from(JSON.stringify({ data: [{ url: 'https://fake.invalid/result.png' }] })) };
    },
    download: async () => {
      downloads++;
      if (downloads < 3) throw new FlowError('HTTP_TIMEOUT');
      return png;
    }
  };
  const imageProvider = createImageProvider({ baseUrl: 'https://fake.invalid/v1', model: 'fake-image', apiKey: 'fake-key', transport, ...context.limits, sleep: async () => {} });
  const { visionClient } = createFakeProviders();
  const result = await runnerFor(context, { visionClient, imageProvider }).run();
  assert.equal(result.status, 'completed');
  assert.equal(posts, 1);
  assert.equal(downloads, 3);
  assert.ok(existsSync(path.join(context.outputDir, 'ai_pass', '漏油', 'group_000207_漏油_target01_v01.png')));
});

test('invalid review JSON is technical failure with one request and a human destination', async (t) => {
  const context = await setupRunnerContext(t);
  let reviews = 0;
  const providers = createFakeProviders({ review: async () => { reviews++; return '{not-json'; } });
  const result = await runnerFor(context, providers).run();
  assert.equal(result.status, 'completed');
  assert.equal(reviews, 1);
  const [candidate] = context.state.listCandidates();
  assert.equal(candidate.reviewOutcome, 'technical_failure');
  assert.equal(candidate.state, 'classified');
  assert.ok(existsSync(path.join(context.outputDir, 'human_review', 'human_pass', '漏油', candidate.outputName)));
});

test('a local storage failure is fatal and is not retried as six generation failures', async (t) => {
  const context = await setupRunnerContext(t);
  let submissions = 0;
  const providers = createFakeProviders({ generate: async () => { submissions++; return { kind: 'base64', bytes: makePng() }; } });
  const publication = {
    storeTemporaryImage: async () => { throw new FlowError('OUTPUT_NOT_WRITABLE'); },
    publishImage,
    verifyTemporaryImage,
    cleanupTemporaryImages: async () => {}
  };
  const result = await runnerFor(context, { ...providers, publication }).run();
  assert.equal(result.status, 'failed');
  assert.equal(submissions, 1);
  assert.equal(context.state.getBatch().status, 'failed');
});

test('a tampered downloaded PNG stops before a new review request', async (t) => {
  const context = await setupRunnerContext(t);
  const { state, source, runtimeDir, limits } = context;
  const [candidate] = parsePlan(rawPlan(source), source).candidates;
  state.savePlan(source.sourceKey, [candidate]);
  const stored = await storeTemporaryImage({ runtimeDir, candidate, bytes: makePng(), limits });
  state.updateCandidate(candidate.candidateId, { state: 'downloaded', tempPath: stored.tempPath, resultSha256: stored.sha256 });
  await writeFile(stored.tempPath, makePng({ width: 4, height: 3 }));
  let reviews = 0;
  const providers = createFakeProviders({ review: async () => { reviews++; return { results: [] }; } });
  const result = await runnerFor(context, providers).run();
  assert.equal(result.status, 'failed');
  assert.equal(reviews, 0);
});
