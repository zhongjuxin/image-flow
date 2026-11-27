import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseReviewResults, routeForVerdict, reviewCacheKey } from '../../src/review-contract.mjs';

const valid = JSON.parse(await readFile(new URL('../fixtures/reviews/valid-results.json', import.meta.url), 'utf8'));
const invalid = JSON.parse(await readFile(new URL('../fixtures/reviews/invalid-cases.json', import.meta.url), 'utf8'));
const candidates = [
  { candidateId: 'candidate-a', outputName: 'group_000207_漏油_target01_v01.png' },
  { candidateId: 'candidate-b', outputName: 'group_000207_漏油_target01_v02.png' }
];

test('parseReviewResults maps independent pass and uncertain conclusions', () => {
  const parsed = parseReviewResults(valid, candidates);
  assert.equal(parsed.outcomes[0].verdict, 'pass');
  assert.equal(parsed.outcomes[0].route, 'ai_pass');
  assert.equal(parsed.outcomes[1].route, 'human_review/human_pass');
  assert.equal(parsed.invalidCandidateIds.length, 0);
});

test('parseReviewResults preserves valid candidates when another is missing or unknown', () => {
  const missing = parseReviewResults({ results: [valid.results[0], { output_name: 'invented.png', verdict: 'fail', reason_code: 'ARTIFACTS' }] }, candidates);
  assert.equal(missing.outcomes[0].verdict, 'pass');
  assert.deepEqual(missing.invalidCandidateIds, ['candidate-b']);
  assert.ok(missing.warnings.includes('UNKNOWN_OUTPUT_NAME'));
});

test('parseReviewResults invalidates duplicates and verdict/reason mismatches only for their candidate', () => {
  const duplicate = parseReviewResults({ results: [valid.results[0], valid.results[0]] }, candidates);
  assert.deepEqual(duplicate.invalidCandidateIds.sort(), ['candidate-a', 'candidate-b']);
  assert.deepEqual(duplicate.diagnostics, { DUPLICATE_RESULT: 1, MISSING_RESULT: 1 });
  const wrong = parseReviewResults(invalid.wrongReason, candidates);
  assert.deepEqual(wrong.invalidCandidateIds.sort(), ['candidate-a', 'candidate-b']);
  assert.throws(() => parseReviewResults(invalid.invalidJson, candidates), (error) => error.code === 'INVALID_REVIEW_RESPONSE');
});

test('reviewCacheKey binds source, result, instruction, rules and model', () => {
  const input = { sourceSha256: 'a', resultSha256: 'b', instruction: 'prompt', reviewRulesVersion: 'v1', model: 'vision' };
  assert.equal(reviewCacheKey(input), reviewCacheKey(input));
  assert.notEqual(reviewCacheKey(input), reviewCacheKey({ ...input, resultSha256: 'c' }));
  assert.equal(routeForVerdict('technical_failure'), 'human_review/human_pass');
});

test('visibility, verdict and reason combinations are enforced independently', () => {
  const outputName = candidates[0].outputName;
  const result = (verdict, reasonCode, visibility) => ({ output_name: outputName, verdict, reason_code: reasonCode, defect_visibility: visibility });
  const validCases = [
    result('pass', 'MATCHES_INSTRUCTION', 'visible'),
    result('fail', 'CATEGORY_MISMATCH', 'visible'),
    result('uncertain', 'DEFECT_TOO_SUBTLE', 'subtle'),
    result('uncertain', 'BORDERLINE', 'visible'),
    result('uncertain', 'INSTRUCTION_NOT_EXECUTED', 'visible'),
    result('uncertain', 'NOT_VISIBLE', 'not_visible')
  ];
  for (const item of validCases) {
    const parsed = parseReviewResults({ results: [item] }, [candidates[0]]);
    assert.equal(parsed.outcomes[0].valid, true, JSON.stringify(item));
  }
  const invalidCases = [
    result('pass', 'MATCHES_INSTRUCTION', 'subtle'),
    result('fail', 'DEFECT_TOO_SUBTLE', 'visible'),
    result('fail', 'INSTRUCTION_NOT_EXECUTED', 'visible'),
    result('fail', 'ARTIFACTS', 'not_visible'),
    result('uncertain', 'NOT_VISIBLE', 'visible'),
    { ...result('pass', 'MATCHES_INSTRUCTION', 'visible'), defect_visibility: undefined }
  ];
  for (const item of invalidCases) {
    const parsed = parseReviewResults({ results: [item] }, [candidates[0]]);
    assert.equal(parsed.outcomes[0].valid, false, JSON.stringify(item));
    assert.equal(parsed.outcomes[0].verdict, 'technical_failure');
  }
});
