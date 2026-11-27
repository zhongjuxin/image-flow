import { createHash } from 'node:crypto';
import { fail } from './errors.mjs';

const VISIBLE = ['visible'];
const ANY_VISIBILITY = ['visible', 'subtle', 'not_visible'];
const RULES = {
  pass: { MATCHES_INSTRUCTION: VISIBLE },
  fail: {
    ...Object.fromEntries(['CATEGORY_MISMATCH', 'WRONG_TARGET', 'VARIANT_MISMATCH', 'SUBJECT_CHANGED', 'TEXT_CHANGED', 'ARTIFACTS', 'EXTRA_OBJECTS'].map((reason) => [reason, VISIBLE])),
    CONFIRMED_NO_DEFECT: ['absent']
  },
  uncertain: {
    INSTRUCTION_NOT_EXECUTED: ANY_VISIBILITY,
    DEFECT_TOO_SUBTLE: ['subtle'],
    BORDERLINE: ANY_VISIBILITY,
    NOT_VISIBLE: ['not_visible'],
    UNCERTAIN: ANY_VISIBILITY
  }
};

export function reviewOutputInstructions() {
  const rows = Object.entries(RULES).flatMap(([verdict, reasons]) => {
    const grouped = Map.groupBy(Object.entries(reasons), ([, visibility]) => visibility.join(' / '));
    return Array.from(grouped, ([visibility, entries]) => `${verdict} | ${entries.map(([reason]) => reason).join(' / ')} | ${visibility}`);
  });
  return [
    '输出字段使用固定英文枚举，不翻译、不造新值。只返回 JSON，不用代码围栏。原样复制输入中每个候选的 output_name（含扩展名），每个文件恰好出现一次。',
    '每个结果必须同时包含 output_name、verdict、reason_code 和 defect_visibility。下表每行只可从相应列选择一个值：',
    'verdict | reason_code | defect_visibility',
    ...rows,
    'absent 仅表示目标区域看得清且确认没有生成要求的缺陷；not_visible 表示看不清、不能确认。判 WRONG_TARGET 时另加 observed_location，用一句不超过 160 字的纯文本描述实际看到的缺陷位置；位置拿不准就返回 uncertain/BORDERLINE。',
    '格式示例（实际必须替换为输入中的文件名）：{"results":[{"output_name":"example.png","verdict":"pass","reason_code":"MATCHES_INSTRUCTION","defect_visibility":"visible"}]}'
  ].join('\n');
}

export function routeForVerdict(verdict) {
  if (verdict === 'pass') return 'ai_pass';
  if (verdict === 'fail') return 'ai_fail';
  if (verdict === 'uncertain' || verdict === 'technical_failure') return 'human_review/human_pass';
  fail('INVALID_REVIEW_VERDICT');
}

function reviewProblem(result) {
  const fields = ['verdict', 'reason_code', 'defect_visibility'];
  if (fields.some((key) => !Object.hasOwn(result, key))) return 'MISSING_REVIEW_FIELDS';
  if (fields.some((key) => typeof result[key] !== 'string')) return 'INVALID_REVIEW_FIELD_TYPE';
  const rules = Object.hasOwn(RULES, result.verdict) ? RULES[result.verdict] : null;
  if (!rules || !Object.hasOwn(rules, result.reason_code)) return 'INVALID_VERDICT_REASON';
  if (!rules[result.reason_code].includes(result.defect_visibility)) return 'INVALID_VISIBILITY';
  return null;
}

function observedLocation(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text && text.length <= 160 && !/[\x00-\x1f\x7f]|https?:|data:|bearer\s|\bsk-/i.test(text) ? text : null;
}

export function parseReviewResults(raw, candidates) {
  let value;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); } catch { fail('INVALID_REVIEW_RESPONSE', 'Invalid review JSON', { diagnostic: 'INVALID_JSON' }); }
  } else value = raw;
  if (!value || !Array.isArray(value.results)) fail('INVALID_REVIEW_RESPONSE', 'Missing review results array', { diagnostic: 'MISSING_RESULTS_ARRAY' });
  const candidateByName = new Map(candidates.map((candidate) => [candidate.outputName, candidate]));
  const matches = new Map(candidates.map((candidate) => [candidate.candidateId, []]));
  const warnings = new Set();
  const diagnostics = {};
  const record = (code) => { diagnostics[code] = (diagnostics[code] ?? 0) + 1; };
  for (const result of value.results) {
    if (typeof result?.output_name !== 'string' || !result.output_name) {
      warnings.add('UNKNOWN_OUTPUT_NAME');
      record('MISSING_OUTPUT_NAME');
      continue;
    }
    const candidate = candidateByName.get(result.output_name);
    if (!candidate) {
      warnings.add('UNKNOWN_OUTPUT_NAME');
      record('UNKNOWN_OUTPUT_NAME');
      continue;
    }
    matches.get(candidate.candidateId).push(result);
  }
  const outcomes = [];
  const invalidCandidateIds = [];
  for (const candidate of candidates) {
    const entries = matches.get(candidate.candidateId);
    const problem = entries.length === 0 ? 'MISSING_RESULT' : entries.length > 1 ? 'DUPLICATE_RESULT' : reviewProblem(entries[0]);
    if (problem) {
      record(problem);
      invalidCandidateIds.push(candidate.candidateId);
      outcomes.push({ candidateId: candidate.candidateId, verdict: 'technical_failure', route: routeForVerdict('technical_failure'), valid: false });
    } else {
      const result = entries[0];
      const wrongTarget = result.verdict === 'fail' && result.reason_code === 'WRONG_TARGET';
      const observed = wrongTarget ? observedLocation(result.observed_location) : null;
      if (wrongTarget && !observed) record('MISSING_WRONG_TARGET_EVIDENCE');
      const verdict = wrongTarget && !observed ? 'uncertain' : result.verdict;
      const reasonCode = wrongTarget && !observed ? 'BORDERLINE' : result.reason_code;
      outcomes.push({ candidateId: candidate.candidateId, verdict, reasonCode, route: routeForVerdict(verdict), valid: true, ...(observed ? { observedLocation: observed } : {}) });
    }
  }
  return { outcomes, invalidCandidateIds, warnings: [...warnings], diagnostics };
}

export function reviewCacheKey({ sourceSha256, resultSha256, instruction, reviewRulesVersion, model }) {
  return createHash('sha256').update(JSON.stringify([sourceSha256, resultSha256, instruction, reviewRulesVersion, model])).digest('hex');
}
