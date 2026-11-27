import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { planSource } from './planner.mjs';
import { reviewSourceTargets } from './reviewer.mjs';
import { routeForVerdict } from './review-contract.mjs';
import { errorCode, fail, safeError } from './errors.mjs';
import { inspectSourceImage } from './source-image.mjs';
import { syncPlanningArtifacts } from './prompts-md.mjs';
import { ensureOutputStructure, storeTemporaryImage, publishImage, verifyTemporaryImage, cleanupTemporaryImages } from './publication.mjs';
import { createConcurrencyLimiter } from './concurrency.mjs';
import { createReviewCircuitBreaker } from './review-circuit.mjs';
import { syncReviewNotes } from './review-notes.mjs';

export function createRunner({
  config, state, outputDir, runtimeDir, batchName, visionClient, imageProvider, reviewVisionClient = visionClient,
  planningSystemPrompt, reviewSystemPrompt, reviewRulesVersion, executionScope = null,
  planner = { planSource }, reviewer = { reviewSourceTargets },
  publication = { storeTemporaryImage, publishImage, verifyTemporaryImage, cleanupTemporaryImages },
  sleep = (ms) => delay(ms), logger = { info() {}, error() {} }
}) {
  let fatalError = null;
  let artifactChain = Promise.resolve();
  const limitPlanning = createConcurrencyLimiter(config.planning?.concurrency ?? 4);
  const limitGeneration = createConcurrencyLimiter(config.generation?.concurrency ?? 0);
  const limitReview = createConcurrencyLimiter(config.review?.concurrency ?? 0);
  let reviewCircuitStopped = false;
  const reviewCircuit = createReviewCircuitBreaker(config.review?.maxConsecutiveTechnicalFailures ?? 0, () => {
    reviewCircuitStopped = true;
    state.requestStop();
  });

  const queueArtifacts = () => {
    const next = artifactChain.then(() => syncPlanningArtifacts({ state, runtimeDir, outputDir, batchName, planningLimits: config.planning }));
    artifactChain = next.catch(() => {});
    return next;
  };

  const abortFatal = (error) => {
    if (!fatalError) fatalError = error;
    state.requestStop();
  };

  const readSource = async (source) => {
    const bytes = await readFile(source.sourcePath);
    const metadata = inspectSourceImage(bytes, config.transport, source.sourcePath);
    if (metadata.sha256 !== source.sourceSha256) fail('SOURCE_HASH_MISMATCH');
    return bytes;
  };

  const settle = async (promises) => {
    const results = await Promise.allSettled(promises);
    for (const result of results) if (result.status === 'rejected') abortFatal(result.reason);
  };

  const markDownloaded = (candidate, stored) => {
    state.updateCandidate(candidate.candidateId, {
      state: 'downloaded', tempPath: stored.tempPath, resultSha256: stored.sha256, lastError: null,
      reviewVerdict: null, reviewReasonCode: null, reviewOutcome: null, reviewCacheKey: null, finalRelativePath: null
    });
  };

  const downloadCandidate = async (candidate) => {
    const current = state.getCandidate(candidate.candidateId);
    if (current.state !== 'download_pending') return;
    if (current.responseKind === 'base64') {
      await publication.verifyTemporaryImage(current.tempPath, current.resultSha256, config.transport);
      markDownloaded(current, { tempPath: current.tempPath, sha256: current.resultSha256 });
      return;
    }
    let bytes;
    try {
      bytes = await imageProvider.download({ kind: 'url', url: current.responseReference });
    } catch (error) {
      state.updateCandidate(current.candidateId, { state: 'generation_skipped', lastError: errorCode(error, 'DOWNLOAD_FAILED') });
      return;
    }
    const stored = await publication.storeTemporaryImage({ runtimeDir, candidate: current, bytes, limits: config.transport });
    markDownloaded(current, stored);
  };

  const persistGeneration = async (candidate, attempt, result) => {
    try {
      if (result.kind === 'base64') {
        const stored = await publication.storeTemporaryImage({ runtimeDir, candidate, bytes: result.bytes, limits: config.transport });
        state.updateCandidate(candidate.candidateId, { state: 'download_pending', tempPath: stored.tempPath, resultSha256: stored.sha256, responseKind: 'base64', responseReference: null, lastError: null });
        state.finishAttempt(attempt.attemptId, { status: 'succeeded', httpStatus: result.httpStatus ?? null, usage: result.usage ?? null, resultSha256: stored.sha256 });
      } else {
        state.updateCandidate(candidate.candidateId, { state: 'download_pending', tempPath: path.join(runtimeDir, 'tmp', candidate.candidateId, candidate.outputName), resultSha256: null, responseKind: 'url', responseReference: result.url, lastError: null });
        state.finishAttempt(attempt.attemptId, { status: 'succeeded', httpStatus: result.httpStatus ?? null, usage: result.usage ?? null });
      }
    } catch (error) {
      const latestAttempt = state.listAttempts('generation', candidate.candidateId).find((item) => item.attemptId === attempt.attemptId);
      if (latestAttempt?.status === 'submitting') state.finishAttempt(attempt.attemptId, { status: 'succeeded', httpStatus: result.httpStatus ?? null, usage: result.usage ?? null });
      throw error;
    }
    await downloadCandidate(state.getCandidate(candidate.candidateId));
  };

  const processCandidate = async (candidate, sourceBytes, sourceSha256) => {
    let current = state.getCandidate(candidate.candidateId);
    if (['classified', 'generation_skipped', 'generation_unknown_skipped', 'downloaded', 'reviewing', 'review_pending_human'].includes(current.state)) return;
    if (current.state === 'download_pending') return downloadCandidate(current);
    while (['pending', 'generation_retrying'].includes(current.state) && !state.shouldStop() && !fatalError) {
      const attempt = state.beginGeneration(current.candidateId, config.provider.imageModel ?? 'image-model', sourceSha256);
      if (!attempt) {
        state.updateCandidate(current.candidateId, { state: 'generation_skipped', lastError: 'GENERATION_RETRY_EXHAUSTED' });
        return;
      }
      let result;
      try {
        result = await limitGeneration(() => state.shouldStop() || fatalError ? null : imageProvider.submit({ instruction: current.instruction, source: sourceBytes }));
        if (result === null) {
          state.finishAttempt(attempt.attemptId, { status: 'failed', errorCode: 'GENERATION_STOPPED' });
          state.updateCandidate(current.candidateId, { state: 'generation_retrying', lastError: 'GENERATION_STOPPED' });
          return;
        }
      } catch (error) {
        const unknown = error.acceptance === 'unknown';
        const code = errorCode(error, unknown ? 'SUBMIT_OUTCOME_UNKNOWN' : 'SUBMIT_HTTP_FAILED');
        state.finishAttempt(attempt.attemptId, { status: unknown ? 'unknown' : 'failed', httpStatus: error.httpStatus ?? null, errorCode: code, usage: error.usage ?? null });
        const terminal = attempt.attemptNumber >= 6;
        state.updateCandidate(current.candidateId, { state: terminal ? (unknown ? 'generation_unknown_skipped' : 'generation_skipped') : 'generation_retrying', lastError: code });
        if (terminal) return;
        if (!state.shouldStop()) await sleep(Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : 1000 * (2 ** (attempt.attemptNumber - 1)));
        current = state.getCandidate(candidate.candidateId);
        continue;
      }
      await persistGeneration(current, attempt, result);
      return;
    }
  };

  const publishReady = async (sourceKey, targetId = null) => {
    if (state.shouldStop() || fatalError) return;
    const candidates = state.listCandidates({ sourceKey, targetId });
    await settle(candidates.map(async (candidate) => {
      let route = null;
      if (candidate.state === 'review_pending_human' || candidate.reviewOutcome === 'technical_failure') route = 'human_review/human_pass';
      else if (candidate.state === 'downloaded' && candidate.reviewOutcome === 'valid') route = routeForVerdict(candidate.reviewVerdict);
      if (!route || candidate.state === 'classified') return;
      const published = await publication.publishImage({ outputDir, candidate, route, limits: config.transport });
      state.updateCandidate(candidate.candidateId, { state: 'classified', finalRelativePath: published.relativePath, lastError: null });
    }));
  };

  const processTarget = async (source, sourceBytes, targetId, candidates) => {
    await settle(candidates.map((candidate) => processCandidate(candidate, sourceBytes, source.sourceSha256)));
    if (state.shouldStop() || fatalError) return;
    const latest = state.listCandidates({ sourceKey: source.sourceKey, targetId });
    const reviewOutcomes = (await limitReview(() => state.shouldStop() || fatalError ? [] : reviewer.reviewSourceTargets({
      state, source, sourceBytes, candidates: latest,
      readResult: async (candidate) => {
        await publication.verifyTemporaryImage(candidate.tempPath, candidate.resultSha256, config.transport);
        return readFile(candidate.tempPath);
      }, visionClient: reviewVisionClient,
      model: config.reviewProvider?.model ?? config.provider.visionModel, systemPrompt: reviewSystemPrompt, reviewRulesVersion, maxTokens: config.review.maxTokens,
      planContext: state.getPlanContext(source.sourceKey),
      onValidation: (entry) => logger.error({ event: 'review_validation', ...entry })
    }))).flat();
    reviewCircuit.record(reviewOutcomes);
    await publishReady(source.sourceKey, targetId);
  };

  const processSource = async (source) => {
    if (['planning_skipped', 'planning_no_target'].includes(source.planStatus)) return;
    const existing = state.listCandidates({ sourceKey: source.sourceKey });
    if (source.planStatus === 'planned' && existing.length && existing.every((candidate) => candidate.state === 'classified')) return;
    const sourceBytes = await readSource(source);
    const planned = await limitPlanning(() => state.shouldStop() || fatalError
      ? { status: 'stopped', candidates: [] }
      : planner.planSource({
        state, source, sourceBytes, visionClient, model: config.provider.visionModel,
        systemPrompt: planningSystemPrompt, maxTokens: config.planning.maxTokens, planningLimits: config.planning, sleep
      }));
    if (planned.status === 'planned') await queueArtifacts();
    if (planned.status !== 'planned' || state.shouldStop() || fatalError) return;
    const groups = new Map();
    for (const candidate of state.listCandidates({ sourceKey: source.sourceKey })) {
      if (!groups.has(candidate.targetId)) groups.set(candidate.targetId, []);
      groups.get(candidate.targetId).push(candidate);
    }
    await settle([...groups.entries()].map(([targetId, candidates]) => processTarget(source, sourceBytes, targetId, candidates)));
  };

  const recoverInterrupted = async () => {
    for (const source of state.listSources()) {
      for (const attempt of state.listAttempts('planning', source.sourceKey).filter((item) => item.status === 'submitting')) {
        const recovered = ['planned', 'planning_no_target'].includes(source.planStatus);
        state.finishAttempt(attempt.attemptId, { status: recovered ? 'succeeded' : 'failed', errorCode: recovered ? null : 'PLANNING_INTERRUPTED' });
      }
    }
    for (const candidate of state.listCandidates({ states: ['submitting'] })) {
      const pendingAttempts = state.listAttempts('generation', candidate.candidateId).filter((item) => item.status === 'submitting');
      const tempPath = path.join(runtimeDir, 'tmp', candidate.candidateId, candidate.outputName);
      let recovered = null;
      try {
        const bytes = await readFile(tempPath);
        const resultSha256 = createHash('sha256').update(bytes).digest('hex');
        recovered = await publication.verifyTemporaryImage(tempPath, resultSha256, config.transport);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (recovered) {
        for (const attempt of pendingAttempts) state.finishAttempt(attempt.attemptId, { status: 'succeeded', resultSha256: recovered.sha256 });
        markDownloaded(candidate, { tempPath, sha256: recovered.sha256 });
      } else {
        for (const attempt of pendingAttempts) state.finishAttempt(attempt.attemptId, { status: 'unknown', errorCode: 'GENERATION_INTERRUPTED' });
        state.updateCandidate(candidate.candidateId, { state: candidate.generationAttempts >= 6 ? 'generation_unknown_skipped' : 'generation_retrying', lastError: 'GENERATION_INTERRUPTED' });
      }
    }
    for (const candidate of state.listCandidates({ states: ['download_pending', 'downloaded', 'reviewing', 'review_pending_human', 'classified'] })) {
      for (const attempt of state.listAttempts('generation', candidate.candidateId).filter((item) => item.status === 'submitting')) {
        state.finishAttempt(attempt.attemptId, { status: 'succeeded', resultSha256: candidate.resultSha256 ?? null });
      }
    }
  };

  return {
    async run() {
      const initialStatus = state.getBatch().status;
      if (['completed', 'completed_with_skips'].includes(initialStatus)) return { status: initialStatus };
      if (state.shouldStop()) {
        state.setBatchStatus('stopped');
        return { status: 'stopped' };
      }
      try {
        state.setBatchStatus('running');
        await recoverInterrupted();
        await ensureOutputStructure(outputDir, state.listSources().map((source) => source.category));
        await queueArtifacts();
        if (executionScope) {
          const source = state.getSource(executionScope.sourceKey);
          const candidates = source ? state.listCandidates({ sourceKey: executionScope.sourceKey, targetId: executionScope.targetId }) : [];
          if (!source || source.planStatus !== 'planned' || !candidates.length) fail('EXECUTION_SCOPE_NOT_FOUND');
          const sourceBytes = await readSource(source);
          await processTarget(source, sourceBytes, executionScope.targetId, candidates);
        } else {
          await settle(state.listSources().map((source) => processSource(source)));
        }
        if (!fatalError && !state.shouldStop()) await queueArtifacts();
      } catch (error) {
        abortFatal(error);
      }
      try {
        await syncReviewNotes({ state, outputDir, reviewModel: config.reviewProvider?.model ?? config.provider.visionModel });
      } catch (error) {
        logger.error({ event: 'review_notes_failed', code: errorCode(error) });
      }
      if (fatalError) {
        const code = errorCode(fatalError);
        state.setBatchStatus('failed', code);
        logger.error({ event: 'batch_failed', code });
        return { status: 'failed', error: safeError(fatalError) };
      }
      if (state.shouldStop()) {
        if (reviewCircuitStopped) {
          const code = 'REVIEW_TECHNICAL_FAILURE_CIRCUIT_BREAKER';
          state.setBatchStatus('stopped', code);
          logger.error({ event: 'review_circuit_stopped', code });
          return { status: 'stopped', error: { code, message: 'Review stopped after consecutive technical failures' } };
        }
        state.setBatchStatus('stopped');
        return { status: 'stopped' };
      }
      if (executionScope) {
        const candidates = state.listCandidates({ sourceKey: executionScope.sourceKey, targetId: executionScope.targetId });
        const candidateStates = Object.fromEntries([...new Set(candidates.map((candidate) => candidate.state))].map((name) => [name, candidates.filter((candidate) => candidate.state === name).length]));
        state.setBatchStatus('stopped');
        logger.info({ event: 'smoke_completed', scope: executionScope, candidates: candidateStates });
        return { status: 'smoke_completed', scope: executionScope, candidates: candidateStates };
      }
      const skippedSources = state.listSources().some((source) => ['planning_skipped', 'planning_no_target'].includes(source.planStatus));
      const skippedCandidates = state.listCandidates().some((candidate) => ['generation_skipped', 'generation_unknown_skipped'].includes(candidate.state));
      const status = skippedSources || skippedCandidates ? 'completed_with_skips' : 'completed';
      if (config.runtime.cleanupTemporaryImagesOnSuccess) {
        try {
          await publication.cleanupTemporaryImages(runtimeDir);
        } catch (error) {
          const code = errorCode(error);
          state.setBatchStatus('failed', code);
          logger.error({ event: 'cleanup_failed', code });
          return { status: 'failed', error: safeError(error) };
        }
      }
      state.setBatchStatus(status);
      logger.info({ event: 'batch_completed', status });
      return { status };
    }
  };
}
