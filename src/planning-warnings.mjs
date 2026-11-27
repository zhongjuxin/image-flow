export function collectPlanningWarnings(candidates, { maxTargetsPerSource = 5, maxVariantsPerTarget = 10 } = {}) {
  const sources = new Map();
  const targets = new Map();
  for (const candidate of candidates) {
    if (!sources.has(candidate.sourceKey)) sources.set(candidate.sourceKey, {
      sourceKey: candidate.sourceKey,
      sourceGroup: candidate.sourceGroup,
      category: candidate.category,
      targetIds: new Set()
    });
    sources.get(candidate.sourceKey).targetIds.add(candidate.targetId);
    const targetKey = `${candidate.sourceKey}\n${candidate.targetId}`;
    if (!targets.has(targetKey)) targets.set(targetKey, {
      sourceKey: candidate.sourceKey,
      sourceGroup: candidate.sourceGroup,
      category: candidate.category,
      targetId: candidate.targetId,
      targetDescription: candidate.targetDescription,
      variantIds: new Set()
    });
    targets.get(targetKey).variantIds.add(candidate.variantId);
  }
  const sourceWarnings = [];
  for (const source of sources.values()) {
    if (source.targetIds.size > maxTargetsPerSource) sourceWarnings.push({
      code: 'TARGET_SOFT_LIMIT_EXCEEDED',
      sourceKey: source.sourceKey,
      sourceGroup: source.sourceGroup,
      category: source.category,
      targetCount: source.targetIds.size,
      maxTargetsPerSource
    });
  }
  const targetWarnings = [];
  for (const target of targets.values()) {
    if (target.variantIds.size > maxVariantsPerTarget) targetWarnings.push({
      code: 'VARIANT_SOFT_LIMIT_EXCEEDED',
      sourceKey: target.sourceKey,
      sourceGroup: target.sourceGroup,
      category: target.category,
      targetId: target.targetId,
      targetDescription: target.targetDescription,
      variantCount: target.variantIds.size,
      maxVariantsPerTarget
    });
  }
  return { sources: sourceWarnings, targets: targetWarnings };
}

export function hasPlanningWarnings(warnings) {
  return Boolean(warnings?.sources?.length || warnings?.targets?.length);
}
