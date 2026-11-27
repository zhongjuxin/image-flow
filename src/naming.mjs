import { createHash } from 'node:crypto';
import { fail } from './errors.mjs';
import { validatePathSegment } from './paths.mjs';

function hashIdentity(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function sourceKeyFor(sourceGroup, category) {
  return hashIdentity(['source', sourceGroup, category]);
}

export function makeCandidateId(sourceKey, targetId, variantId) {
  return hashIdentity(['candidate', sourceKey, targetId, variantId]);
}

function sequence(value, code) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 99) fail(code, 'Target and variant numbers must fit the two-digit filename contract');
  return String(value).padStart(2, '0');
}

export function assignCandidateNames(plan) {
  validatePathSegment(plan.sourceGroup);
  validatePathSegment(plan.category);
  const sourceKey = plan.sourceKey ?? sourceKeyFor(plan.sourceGroup, plan.category);
  const outputNames = new Set();
  const candidates = [];
  plan.targets.forEach((target, targetIndex) => {
    const targetSeq = targetIndex + 1;
    const targetId = `target${sequence(targetSeq, 'INVALID_TARGET_NUMBER')}`;
    target.variants.forEach((variant, variantIndex) => {
      const variantSeq = variantIndex + 1;
      const variantId = `v${sequence(variantSeq, 'INVALID_VARIANT_NUMBER')}`;
      const outputName = `${plan.sourceGroup}_${plan.category}_${targetId}_${variantId}.png`;
      validatePathSegment(outputName);
      if (outputNames.has(outputName)) fail('OUTPUT_NAME_CONFLICT');
      outputNames.add(outputName);
      candidates.push({
        candidateId: makeCandidateId(sourceKey, targetId, variantId),
        sourceKey,
        sourceGroup: plan.sourceGroup,
        category: plan.category,
        targetId,
        targetSeq,
        variantId,
        variantSeq,
        targetDescription: target.targetDescription,
        variation: variant.variation,
        instruction: variant.instruction,
        outputName
      });
    });
  });
  return candidates;
}
