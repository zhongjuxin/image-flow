import { createHash } from 'node:crypto';
import { errorCode } from './errors.mjs';
import { parseReviewResults, reviewCacheKey, reviewOutputInstructions } from './review-contract.mjs';
import { defectRules, ruleForCategory } from './defect-rules.mjs';
import { sourceImageDataUrl } from './source-image.mjs';

export function buildReviewSystemPrompt(systemPrompt) {
  return `${systemPrompt.trimEnd()}\n\n${reviewOutputInstructions()}`;
}

export function makeReviewGroupId(sourceKey, targetId) {
  return createHash('sha256').update(JSON.stringify(['review', sourceKey, targetId])).digest('hex');
}

export function buildReviewMessages({ systemPrompt, source, sourceBytes, candidates, resultBytes, planContext = null }) {
  const target = candidates[0];
  const metadata = {
    category: source.category,
    source_group: source.sourceGroup,
    target_id: target.targetId,
    target_description: target.targetDescription,
    subject: planContext?.subject ?? null,
    preserves: planContext?.preserves ?? [],
    category_rule: ruleForCategory(source.category),
    common_rules: defectRules.common,
    candidates: candidates.map((candidate) => ({ output_name: candidate.outputName, variant_id: candidate.variantId, variation: candidate.variation, instruction: candidate.instruction }))
  };
  const content = [
    { type: 'text', text: JSON.stringify(metadata) },
    { type: 'text', text: `原图：${source.sourceGroup}；后续候选结果图均与此原图比较。` },
    { type: 'image_url', image_url: { url: sourceImageDataUrl(sourceBytes), detail: 'auto' } }
  ];
  for (const candidate of candidates) {
    content.push({ type: 'text', text: `候选结果图：${candidate.outputName}` });
    content.push({ type: 'image_url', image_url: { url: `data:image/png;base64,${resultBytes.get(candidate.candidateId).toString('base64')}`, detail: 'auto' } });
  }
  return [{ role: 'system', content: buildReviewSystemPrompt(systemPrompt) }, { role: 'user', content }];
}

export async function reviewGroup({ state, reviewGroupId, source, sourceBytes, candidates, readResult, visionClient, model, systemPrompt, reviewRulesVersion, maxTokens = 4096, planContext = null, onValidation = () => {} }) {
  const pending = candidates.filter((candidate) => ['downloaded', 'reviewing'].includes(candidate.state) && !candidate.reviewOutcome);
  if (!pending.length) return candidates;
  const resultBytes = new Map();
  for (const candidate of pending) resultBytes.set(candidate.candidateId, await readResult(candidate));
  const messages = buildReviewMessages({ systemPrompt, source, sourceBytes, candidates: pending, resultBytes, planContext });
  const groupId = reviewGroupId ?? makeReviewGroupId(source.sourceKey, pending[0].targetId);
  const attempt = state.beginReview(groupId, pending.map((candidate) => candidate.candidateId), model, source.sourceSha256);
  if (!attempt) {
    for (const candidate of pending) state.updateCandidate(candidate.candidateId, { state: 'review_pending_human', reviewOutcome: 'technical_failure', reviewReasonCode: 'REVIEW_INTERRUPTED', lastError: 'REVIEW_INTERRUPTED' });
    return pending.map((candidate) => ({ candidateId: candidate.candidateId, verdict: 'technical_failure', valid: false }));
  }
  let responseMetadata = null;
  const markTechnical = (code) => {
    for (const candidate of pending) {
      state.updateCandidate(candidate.candidateId, {
        state: 'review_pending_human', reviewOutcome: 'technical_failure', reviewVerdict: null, reviewReasonCode: code, lastError: code,
        reviewCacheKey: reviewCacheKey({ sourceSha256: source.sourceSha256, resultSha256: candidate.resultSha256, instruction: candidate.instruction, reviewRulesVersion, model })
      });
    }
  };
  try {
    const raw = await visionClient.complete({ model, messages, maxTokens, onResponse: (value) => { responseMetadata = value; } });
    const parsed = parseReviewResults(raw, pending);
    const invalid = parsed.invalidCandidateIds.length;
    if (Object.keys(parsed.diagnostics).length) onValidation({ groupId, httpStatus: responseMetadata?.httpStatus ?? null, candidateCount: pending.length, invalidCandidates: invalid, diagnostics: parsed.diagnostics });
    state.finishAttempt(attempt.attemptId, {
      status: invalid === pending.length ? 'failed' : 'succeeded', httpStatus: responseMetadata?.httpStatus ?? null,
      errorCode: invalid ? 'INVALID_REVIEW_RESPONSE' : null, usage: responseMetadata?.usage ?? null
    });
    for (const outcome of parsed.outcomes) {
      const candidate = pending.find((item) => item.candidateId === outcome.candidateId);
      const cacheKey = reviewCacheKey({ sourceSha256: source.sourceSha256, resultSha256: candidate.resultSha256, instruction: candidate.instruction, reviewRulesVersion, model });
      if (outcome.valid) {
        state.transaction(() => {
          state.updateCandidate(candidate.candidateId, { state: 'downloaded', reviewVerdict: outcome.verdict, reviewReasonCode: outcome.reasonCode, reviewOutcome: 'valid', reviewCacheKey: cacheKey, lastError: null });
          if (outcome.observedLocation) state.saveReviewLocation(candidate.candidateId, outcome.observedLocation);
        });
      } else {
        state.updateCandidate(candidate.candidateId, { state: 'review_pending_human', reviewVerdict: null, reviewReasonCode: 'INVALID_REVIEW_RESPONSE', reviewOutcome: 'technical_failure', reviewCacheKey: cacheKey, lastError: 'INVALID_REVIEW_RESPONSE' });
      }
    }
    return parsed.outcomes;
  } catch (error) {
    const code = errorCode(error, 'REVIEW_CALL_FAILED');
    const httpStatus = error.httpStatus ?? responseMetadata?.httpStatus ?? null;
    const diagnostic = error.details?.diagnostic;
    if (['INVALID_JSON', 'MISSING_RESULTS_ARRAY'].includes(diagnostic)) onValidation({ groupId, httpStatus, candidateCount: pending.length, invalidCandidates: pending.length, diagnostics: { [diagnostic]: 1 } });
    state.finishAttempt(attempt.attemptId, { status: 'failed', httpStatus, errorCode: code, usage: responseMetadata?.usage ?? null });
    markTechnical(code);
    return pending.map((candidate) => ({ candidateId: candidate.candidateId, verdict: 'technical_failure', valid: false }));
  }
}

export async function reviewSourceTargets({ state, source, sourceBytes, candidates, readResult, visionClient, model, systemPrompt, reviewRulesVersion, maxTokens = 4096, planContext = null, onValidation = () => {} }) {
  const groups = new Map();
  for (const candidate of candidates.filter((item) => item.sourceKey === source.sourceKey)) {
    if (!groups.has(candidate.targetId)) groups.set(candidate.targetId, []);
    groups.get(candidate.targetId).push(candidate);
  }
  return Promise.all([...groups.entries()].map(([targetId, group]) => reviewGroup({ state, reviewGroupId: makeReviewGroupId(source.sourceKey, targetId), source, sourceBytes, candidates: group, readResult, visionClient, model, systemPrompt, reviewRulesVersion, maxTokens, planContext, onValidation })));
}
