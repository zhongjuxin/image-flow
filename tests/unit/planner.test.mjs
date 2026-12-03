import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { BatchState } from '../../src/state.mjs';
import { buildPlanningMessages, planSource } from '../../src/planner.mjs';
import { makePng } from '../helpers/png-fixture.mjs';
import { useTempDir, deferCleanup } from '../helpers/temp-dir.mjs';

const plans = JSON.parse(await readFile(new URL('../fixtures/plans/valid-variable-counts.json', import.meta.url), 'utf8'));
const source = { sourceKey: 'source-key', sourceGroup: 'group_000207', category: '漏油', sourcePath: 'F:\\source\\group_000207.png', sourceSha256: 'a'.repeat(64), bytes: 100, width: 2, height: 1 };

function setup(t, state) {
  deferCleanup(t, () => state.close());
  state.createBatch({ batchId: 'batch-test', status: 'running', providerMode: 'fake' });
  state.insertSources([source]);
}

test('buildPlanningMessages uses one high-detail source image and no chat history', () => {
  const bytes = makePng();
  const messages = buildPlanningMessages({
    systemPrompt: 'fixed-rules', source, sourceBytes: bytes,
    planningLimits: { maxTargetsPerSource: 5, maxVariantsPerTarget: 10 }
  });
  assert.equal(messages.length, 2);
  assert.equal(messages[0].content, 'fixed-rules');
  assert.equal(messages[1].content[1].image_url.detail, 'high');
  assert.ok(messages[1].content[1].image_url.url.startsWith('data:image/png;base64,'));
  const metadata = JSON.parse(messages[1].content[0].text);
  assert.equal(metadata.category_rule.id, 'oilleak');
  assert.equal(metadata.category_rule.category, '漏油');
  assert.ok(metadata.common_rules.requiredPreserves.includes('原有光照、曝光与色彩关系'));
  assert.deepEqual(metadata.planning_limits, { maxTargetsPerSource: 5, maxVariantsPerTarget: 10, enforcement: 'soft' });
});

test('planning receives the square-lock visibility and variant rules', () => {
  const messages = buildPlanningMessages({ systemPrompt: 'fixed-rules', source: { ...source, category: '方孔锁未锁紧' }, sourceBytes: makePng() });
  const rule = JSON.parse(messages[1].content[0].text).category_rule;
  assert.match(rule.applicableTargets.join('\n'), /看不清的锁不选/);
  assert.match(rule.variationAxes.join('\n'), /占比小但.*仍可辨时，跳过微旋转变体/);
  assert.match(rule.allowedChanges.join('\n'), /外圆盘、门板、门缝.*一律不动/);
});

test('planning receives the bolt structure and coupled displacement rules', () => {
  const messages = buildPlanningMessages({ systemPrompt: 'fixed-rules', source: { ...source, category: '螺栓松动' }, sourceBytes: makePng() });
  const rule = JSON.parse(messages[1].content[0].text).category_rule;
  assert.match(rule.allowedChanges.join('\n'), /所有变体保留相同参照和编辑边界/);
  assert.match(rule.variationAxes.join('\n'), /只改变沿原轴线的退出量；头下间隙和螺纹外露随退出量联动/);
  assert.match(rule.avoid.join('\n'), /不得移动、改造或新增垫圈、安装孔、法兰、支架/);
});

test('planSource skips a source after six failed planning calls', async (t) => {
  const root = await useTempDir(t);
  const state = new BatchState(path.join(root, 'state.sqlite'));
  setup(t, state);
  let calls = 0;
  const visionClient = { complete: async () => { calls++; throw new Error('network unavailable'); } };
  const result = await planSource({ state, source, sourceBytes: makePng(), visionClient, model: 'vision-model', systemPrompt: 'rules', sleep: async () => {} });
  assert.equal(result.status, 'planning_skipped');
  assert.equal(calls, 6);
  assert.equal(state.getSource(source.sourceKey).planStatus, 'planning_skipped');
  assert.equal(state.listCandidates().length, 0);
});

test('planSource saves a valid plan after technical retries', async (t) => {
  const root = await useTempDir(t);
  const state = new BatchState(path.join(root, 'state.sqlite'));
  setup(t, state);
  let calls = 0;
  const visionClient = { complete: async () => { calls++; if (calls < 3) return '{bad'; return JSON.stringify(plans[0]); } };
  const result = await planSource({ state, source, sourceBytes: makePng(), visionClient, model: 'vision-model', systemPrompt: 'rules', sleep: async () => {} });
  assert.equal(result.status, 'planned');
  assert.equal(calls, 3);
  assert.equal(result.candidates.length, 1);
  assert.equal(state.listAttempts('planning', source.sourceKey).length, 3);
});

test('planSource persists supplier usage returned by the vision client', async (t) => {
  const root = await useTempDir(t);
  const state = new BatchState(path.join(root, 'state.sqlite'));
  setup(t, state);
  const visionClient = { complete: async ({ onResponse }) => {
    onResponse({ usage: { input_tokens: 12, output_tokens: 3 } });
    return JSON.stringify(plans[0]);
  } };
  await planSource({ state, source, sourceBytes: makePng(), visionClient, model: 'vision-model', systemPrompt: 'rules', sleep: async () => {} });
  const attempts = state.listAttempts('planning', source.sourceKey);
  assert.deepEqual(JSON.parse(attempts[0].usageJson), { input_tokens: 12, output_tokens: 3 });
});
