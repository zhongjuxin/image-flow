import test from 'node:test';
import assert from 'node:assert/strict';
import { defectRules, categoryNames, ruleForCategory, validateDefectRules, defectRulesHash } from '../../src/defect-rules.mjs';

const EXPECTED = {
  螺栓松动: 'boltloose',
  螺栓缺失: 'boltmissing',
  方孔锁未锁紧: 'squarelockunlocked',
  线缆风管松动: 'cablehoseloose',
  部件形变: 'deformation',
  漏油: 'oilleak',
  异物: 'foreignobject',
  油漆剥落: 'paintpeeling',
  裂纹: 'crack'
};

test('the canonical rule pack defines exactly the nine approved Chinese categories and internal IDs', () => {
  assert.deepEqual(Object.fromEntries(defectRules.categories.map((rule) => [rule.category, rule.id])), EXPECTED);
  assert.deepEqual(new Set(categoryNames), new Set(Object.keys(EXPECTED)));
  for (const [category, id] of Object.entries(EXPECTED)) {
    const rule = ruleForCategory(category);
    assert.equal(rule.id, id);
    for (const field of ['applicableTargets', 'allowedChanges', 'variationAxes', 'avoid', 'reviewFocus']) assert.ok(rule[field].length > 0, `${category}.${field}`);
  }
  assert.throws(() => ruleForCategory('部件变形'), (error) => error.code === 'UNSUPPORTED_CATEGORY');
  assert.throws(() => ruleForCategory('boltloose'), (error) => error.code === 'UNSUPPORTED_CATEGORY');
});

test('rule validation rejects missing or duplicate categories', () => {
  const duplicate = structuredClone(defectRules);
  duplicate.categories[1].category = duplicate.categories[0].category;
  assert.throws(() => validateDefectRules(duplicate), (error) => error.code === 'INVALID_DEFECT_RULES');
  const missing = structuredClone(defectRules);
  missing.categories = missing.categories.slice(0, 8);
  assert.throws(() => validateDefectRules(missing), (error) => error.code === 'INVALID_DEFECT_RULES');
});

test('the review rules fingerprint changes with rule content', () => {
  const changed = structuredClone(defectRules);
  changed.categories.find((rule) => rule.id === 'foreignobject').avoid.push('测试新增禁止项');
  assert.notEqual(defectRulesHash(changed), defectRulesHash());
});
