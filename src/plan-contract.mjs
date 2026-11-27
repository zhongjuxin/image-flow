import { fail } from './errors.mjs';
import { assignCandidateNames, sourceKeyFor } from './naming.mjs';
import { collectPlanningWarnings } from './planning-warnings.mjs';

function text(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function structure(condition, message = 'Planning response does not match the executable target/v structure') {
  if (!condition) fail('INVALID_PLAN_STRUCTURE', message);
}

export function parsePlan(raw, { sourceKey = null, sourceGroup, category, planningLimits = {} }) {
  let value;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); } catch { fail('INVALID_PLAN_JSON', 'Planning response is not valid JSON'); }
  } else value = raw;
  structure(value && typeof value === 'object' && !Array.isArray(value));
  if (value.source_group !== sourceGroup || value.category !== category) fail('PLAN_IDENTITY_MISMATCH', 'Planning response belongs to a different source or category');
  if (value.outcome === 'no_suitable_target') {
    structure(category === '方孔锁未锁紧' && Array.isArray(value.targets) && value.targets.length === 0);
    return { outcome: 'no_suitable_target', candidates: [] };
  }
  structure(!Object.hasOwn(value, 'outcome') || value.outcome === 'planned');
  structure(value.subject && typeof value.subject === 'object' && !Array.isArray(value.subject) && text(value.subject.kind) && Array.isArray(value.subject.attributes) && value.subject.attributes.every(text));
  structure(Array.isArray(value.preserves) && value.preserves.every(text));
  structure(Array.isArray(value.targets) && value.targets.length > 0);
  const instructions = new Set();
  const targets = value.targets.map((target) => {
    structure(target && typeof target === 'object' && !Array.isArray(target) && text(target.target_description) && Array.isArray(target.variants) && target.variants.length > 0);
    const variants = target.variants.map((variant) => {
      structure(variant && typeof variant === 'object' && !Array.isArray(variant) && text(variant.variation) && text(variant.instruction) && variant.instruction.length <= 4000);
      const signature = variant.instruction.trim();
      if (instructions.has(signature)) fail('DUPLICATE_INSTRUCTION', 'The same complete instruction cannot represent different variants');
      instructions.add(signature);
      return { variation: variant.variation.trim(), instruction: variant.instruction.trim() };
    });
    return { targetDescription: target.target_description.trim(), variants };
  });
  const normalized = {
    sourceKey: sourceKey ?? sourceKeyFor(sourceGroup, category),
    sourceGroup,
    category,
    subject: { kind: value.subject.kind.trim(), attributes: [...value.subject.attributes] },
    preserves: [...value.preserves],
    targets
  };
  const candidates = assignCandidateNames(normalized);
  return { ...normalized, candidates, planningWarnings: collectPlanningWarnings(candidates, planningLimits) };
}
