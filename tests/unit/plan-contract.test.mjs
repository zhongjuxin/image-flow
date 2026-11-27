import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parsePlan } from '../../src/plan-contract.mjs';

const plans = JSON.parse(await readFile(new URL('../fixtures/plans/valid-variable-counts.json', import.meta.url), 'utf8'));
const invalid = JSON.parse(await readFile(new URL('../fixtures/plans/invalid-cases.json', import.meta.url), 'utf8'));
const identity = { sourceKey: 'source-key', sourceGroup: 'group_000207', category: '漏油' };

test('parsePlan accepts AI-selected target and variant counts', () => {
  const counts = plans.map((plan) => parsePlan(plan, identity).candidates.length);
  assert.deepEqual(counts, [1, 4, 6]);
  const normalized = parsePlan(plans[1], identity);
  assert.equal(normalized.targets[0].targetDescription, '中央观察窗');
  assert.equal(normalized.candidates[0].targetId, 'target01');
  assert.equal(normalized.candidates[3].targetId, 'target02');
});

test('parsePlan rejects invalid JSON, missing fields and duplicate instructions', () => {
  assert.throws(() => parsePlan(invalid.invalidJson, identity), (error) => error.code === 'INVALID_PLAN_JSON');
  assert.throws(() => parsePlan(invalid.missingTargets, identity), (error) => error.code === 'INVALID_PLAN_STRUCTURE');
  assert.throws(() => parsePlan(invalid.duplicateInstructions, identity), (error) => error.code === 'DUPLICATE_INSTRUCTION');
  const wrongSource = structuredClone(plans[0]);
  wrongSource.source_group = 'other';
  assert.throws(() => parsePlan(wrongSource, identity), (error) => error.code === 'PLAN_IDENTITY_MISMATCH');
  const emptyVariants = structuredClone(plans[0]);
  emptyVariants.targets[0].variants = [];
  assert.throws(() => parsePlan(emptyVariants, identity), (error) => error.code === 'INVALID_PLAN_STRUCTURE');
  const emptyInstruction = structuredClone(plans[0]);
  emptyInstruction.targets[0].variants[0].instruction = ' ';
  assert.throws(() => parsePlan(emptyInstruction, identity), (error) => error.code === 'INVALID_PLAN_STRUCTURE');
});

test('parsePlan does not impose legacy preserve or fixed-count gates', () => {
  const plan = structuredClone(plans[0]);
  plan.preserves = [];
  plan.targets[0].variants[0].preserves = [];
  plan.extra_model_field = 'ignored';
  assert.equal(parsePlan(plan, identity).candidates.length, 1);
});

test('parsePlan preserves every candidate beyond soft limits and reports precise warnings', () => {
  const plan = structuredClone(plans[0]);
  plan.targets = Array.from({ length: 6 }, (_, targetIndex) => ({
    target_description: `位置${targetIndex + 1}`,
    variants: Array.from({ length: targetIndex === 0 ? 11 : 1 }, (_, variantIndex) => ({
      variation: `变化${variantIndex + 1}`,
      instruction: `在位置${targetIndex + 1}生成变化${variantIndex + 1}的漏油缺陷`
    }))
  }));
  const parsed = parsePlan(plan, { ...identity, planningLimits: { maxTargetsPerSource: 5, maxVariantsPerTarget: 10 } });
  assert.equal(parsed.candidates.length, 16);
  assert.equal(parsed.planningWarnings.sources.length, 1);
  assert.equal(parsed.planningWarnings.sources[0].targetCount, 6);
  assert.equal(parsed.planningWarnings.targets.length, 1);
  assert.equal(parsed.planningWarnings.targets[0].targetId, 'target01');
  assert.equal(parsed.planningWarnings.targets[0].variantCount, 11);
  plan.targets = plan.targets.slice(0, 5);
  plan.targets[0].variants = plan.targets[0].variants.slice(0, 10);
  const atLimits = parsePlan(plan, { ...identity, planningLimits: { maxTargetsPerSource: 5, maxVariantsPerTarget: 10 } });
  assert.equal(atLimits.candidates.length, 14);
  assert.deepEqual(atLimits.planningWarnings, { sources: [], targets: [] });
});
