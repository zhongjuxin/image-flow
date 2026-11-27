import { createHash } from 'node:crypto';
import rawRules from '../config/defect-rules.json' with { type: 'json' };
import { fail } from './errors.mjs';

function text(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function textArray(value) {
  return Array.isArray(value) && value.length > 0 && value.every(text);
}

export function validateDefectRules(value) {
  if (!value || value.schemaVersion !== '1.0' || !text(value.version) || !value.common || !Array.isArray(value.categories)) fail('INVALID_DEFECT_RULES');
  if (!textArray(value.common.requiredPreserves) || !text(value.common.visibilityStandard) || !textArray(value.common.instructionRequirements)) fail('INVALID_DEFECT_RULES');
  if (value.categories.length !== 9) fail('INVALID_DEFECT_RULES', 'Exactly nine defect categories must be defined');
  const ids = new Set();
  const categories = new Set();
  for (const rule of value.categories) {
    if (!rule || !text(rule.id) || !/^[a-z][a-z0-9]*$/.test(rule.id) || !text(rule.category)) fail('INVALID_DEFECT_RULES');
    if (ids.has(rule.id) || categories.has(rule.category)) fail('INVALID_DEFECT_RULES', 'Defect rule IDs and Chinese categories must be unique');
    ids.add(rule.id);
    categories.add(rule.category);
    for (const field of ['applicableTargets', 'allowedChanges', 'variationAxes', 'avoid', 'reviewFocus']) {
      if (!textArray(rule[field])) fail('INVALID_DEFECT_RULES', `${rule.category}.${field} must be a non-empty string array`);
    }
  }
  return value;
}

export const defectRules = validateDefectRules(rawRules);
export const categoryNames = Object.freeze(defectRules.categories.map((rule) => rule.category));

const rulesByCategory = new Map(defectRules.categories.map((rule) => [rule.category, rule]));

export function ruleForCategory(category) {
  const rule = rulesByCategory.get(category);
  if (!rule) fail('UNSUPPORTED_CATEGORY', `Unsupported defect category: ${category}`);
  return rule;
}

export function defectRulesHash(value = defectRules) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
