import { setTimeout as delay } from 'node:timers/promises';
import { errorCode } from './errors.mjs';
import { parsePlan } from './plan-contract.mjs';
import { defectRules, ruleForCategory } from './defect-rules.mjs';
import { sourceImageDataUrl } from './source-image.mjs';

export function buildPlanningMessages({ systemPrompt, source, sourceBytes, planningLimits = {} }) {
  return [
    { role: 'system', content: systemPrompt },
    {
      role: 'user',
      content: [
        { type: 'text', text: JSON.stringify({
          source_group: source.sourceGroup,
          category: source.category,
          task: '分析这一张原图，返回该图全部物理合理的 target/v 和可独立执行的完整提示词。只输出 JSON。',
          category_rule: ruleForCategory(source.category),
          common_rules: defectRules.common,
          planning_limits: {
            maxTargetsPerSource: planningLimits.maxTargetsPerSource ?? 5,
            maxVariantsPerTarget: planningLimits.maxVariantsPerTarget ?? 10,
            enforcement: 'soft'
          }
        }) },
        { type: 'image_url', image_url: { url: sourceImageDataUrl(sourceBytes), detail: 'high' } }
      ]
    }
  ];
}

export async function planSource({ state, source, sourceBytes, visionClient, model, systemPrompt, maxTokens = 4096, planningLimits = {}, sleep = (ms) => delay(ms) }) {
  const current = state.getSource(source.sourceKey);
  if (current.planStatus === 'planned') return { status: 'planned', candidates: state.listCandidates({ sourceKey: source.sourceKey }) };
  if (['planning_skipped', 'planning_no_target'].includes(current.planStatus)) return { status: current.planStatus, candidates: [] };
  const messages = buildPlanningMessages({ systemPrompt, source, sourceBytes, planningLimits });
  while (!state.shouldStop()) {
    const attempt = state.beginPlanning(source.sourceKey, model);
    if (!attempt) {
      state.setSourceStatus(source.sourceKey, 'planning_skipped', 'PLANNING_RETRY_EXHAUSTED');
      return { status: 'planning_skipped', candidates: [] };
    }
    let responseMetadata = null;
    try {
      const raw = await visionClient.complete({ model, messages, maxTokens, onResponse: (value) => { responseMetadata = value; } });
      const plan = parsePlan(raw, { ...source, planningLimits });
      if (plan.outcome === 'no_suitable_target') {
        state.transaction(() => {
          state.setSourceStatus(source.sourceKey, 'planning_no_target');
          state.finishAttempt(attempt.attemptId, { status: 'succeeded', httpStatus: responseMetadata?.httpStatus ?? null, usage: responseMetadata?.usage ?? null });
        });
        return { status: 'planning_no_target', candidates: [] };
      }
      const candidates = state.savePlan(source.sourceKey, plan);
      state.finishAttempt(attempt.attemptId, { status: 'succeeded', httpStatus: responseMetadata?.httpStatus ?? null, usage: responseMetadata?.usage ?? null });
      return { status: 'planned', candidates, planningWarnings: plan.planningWarnings };
    } catch (error) {
      const code = errorCode(error, 'PLANNER_CALL_FAILED');
      state.finishAttempt(attempt.attemptId, { status: 'failed', httpStatus: error.httpStatus ?? responseMetadata?.httpStatus ?? null, errorCode: code, usage: responseMetadata?.usage ?? null });
      if (attempt.attemptNumber >= 6) {
        state.setSourceStatus(source.sourceKey, 'planning_skipped', code);
        return { status: 'planning_skipped', candidates: [] };
      }
      if (state.shouldStop()) break;
      const waitMs = Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : 1000 * (2 ** (attempt.attemptNumber - 1));
      await sleep(waitMs);
    }
  }
  return { status: 'stopped', candidates: [] };
}
