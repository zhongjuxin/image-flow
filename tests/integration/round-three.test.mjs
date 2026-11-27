import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { scanSourceDirectory } from '../../src/scanner.mjs';
import { inspectSourceImage } from '../../src/source-image.mjs';
import { inspectPng } from '../../src/png.mjs';
import { buildEditRequest, parseImageResponse } from '../../src/providers/image.mjs';
import { createAnthropicVisionClient } from '../../src/providers/anthropic-vision.mjs';
import { parsePlan } from '../../src/plan-contract.mjs';
import { parseReviewResults } from '../../src/review-contract.mjs';
import { makeJpeg } from '../helpers/jpeg-fixture.mjs';
import { makePng } from '../helpers/png-fixture.mjs';
import { setupRunnerContext, rawPlan, runnerFor } from '../helpers/runner-fixture.mjs';

const jpgUrl = (bytes) => `data:image/jpeg;base64,${bytes.toString('base64')}`;
const lockWithoutTarget = (source) => ({ source_group: source.sourceGroup, category: source.category, outcome: 'no_suitable_target', targets: [] });

async function addJpeg(context, category, filename) {
  const folder = path.join(context.sourceDir, category);
  await mkdir(folder, { recursive: true });
  const bytes = makeJpeg();
  const sourcePath = path.join(folder, filename);
  await writeFile(sourcePath, bytes);
  const records = await scanSourceDirectory(context.sourceDir, context.limits);
  const source = records.find((record) => record.sourcePath === sourcePath);
  context.state.insertSources([source]);
  return { source, bytes };
}

test('mixed originals use their actual MIME end to end; an unreadable square lock finishes with no candidates', async (t) => {
  const context = await setupRunnerContext(t);
  const { source: jpeg, bytes } = await addJpeg(context, '漏油', 'group_000208.JPG');
  const { source: lock } = await addJpeg(context, '方孔锁未锁紧', 'group_000209.jpeg');
  const reviewSources = new Set();
  const planned = [];
  const uploaded = new Set();
  const png = makePng();
  const visionClient = { async complete({ messages, onResponse }) {
    const meta = JSON.parse(messages[1].content[0].text);
    const images = messages[1].content.filter((part) => part.type === 'image_url');
    onResponse({ httpStatus: 200 });
    if (meta.task) {
      planned.push(meta.source_group);
      const source = context.state.listSources().find((item) => item.sourceGroup === meta.source_group);
      assert.equal(images.length, 1);
      if (source.sourceKey !== context.source.sourceKey) assert.equal(images[0].image_url.url, jpgUrl(bytes));
      if (source.sourceKey === lock.sourceKey) return lockWithoutTarget(source);
      return rawPlan(source);
    }
    reviewSources.add(meta.source_group);
    if (meta.source_group === jpeg.sourceGroup) assert.equal(images[0].image_url.url, jpgUrl(bytes));
    assert.match(images[1].image_url.url, /^data:image\/png;base64,/);
    return { results: meta.candidates.map(({ output_name }) => ({ output_name, verdict: 'pass', reason_code: 'MATCHES_INSTRUCTION', defect_visibility: 'visible' })) };
  } };
  const imageProvider = { async submit({ source, instruction }) {
    const { body } = buildEditRequest({ baseUrl: 'https://example.com/v1', model: 'fake-image', instruction, source });
    const file = body.get('image[]');
    uploaded.add(file.type);
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), source);
    assert.equal(body.get('output_format'), 'png');
    return { kind: 'base64', bytes: png, httpStatus: 200 };
  } };
  assert.equal((await runnerFor(context, { visionClient, imageProvider }).run()).status, 'completed_with_skips');
  assert.equal(context.state.getSource(lock.sourceKey).planStatus, 'planning_no_target');
  assert.equal(context.state.getSource(lock.sourceKey).planAttempts, 1);
  assert.equal(context.state.listAttempts('planning').find((a) => a.ownerId === lock.sourceKey).status, 'succeeded');
  assert.deepEqual(reviewSources, new Set([context.source.sourceGroup, jpeg.sourceGroup]));
  assert.deepEqual(uploaded, new Set(['image/png', 'image/jpeg']));
  assert.equal(context.state.listAttempts('generation').length, 2);
  assert.match(await readFile(path.join(context.outputDir, 'prompts.md'), 'utf8'), /未生成：没有可辨的方孔锁目标/);
  const results = context.state.listCandidates();
  assert.equal(results.length, 2);
  for (const result of results) {
    assert.equal(result.state, 'classified');
    assert.match(result.outputName, /\.png$/);
    assert.equal(inspectPng(await readFile(path.join(context.outputDir, result.finalRelativePath))).sha256, result.resultSha256);
  }
  context.state.setBatchStatus('stopped');
  await runnerFor(context, { visionClient, imageProvider }).run();
  assert.equal(planned.length, 3);
  assert.equal(context.state.listAttempts('generation').length, 2);
});

test('a changed but structurally valid JPEG is rejected before any new model request', async (t) => {
  const context = await setupRunnerContext(t);
  const { source, bytes } = await addJpeg(context, '漏油', 'changed.jpeg');
  const already = parsePlan(rawPlan(context.source), context.source);
  context.state.savePlan(context.source.sourceKey, already);
  context.state.updateCandidate(already.candidates[0].candidateId, { state: 'classified' });
  const changed = Buffer.from(bytes);
  changed[13] ^= 1;
  await writeFile(source.sourcePath, changed);
  assert.notEqual(inspectSourceImage(changed).sha256, source.sourceSha256);
  let calls = 0;
  const unexpected = async () => { calls++; throw Error('Unexpected fake call'); };
  assert.equal((await runnerFor(context, { visionClient: { complete: unexpected }, imageProvider: { submit: unexpected } }).run()).status, 'failed');
  assert.equal(context.state.getBatch().lastError, 'SOURCE_HASH_MISMATCH');
  assert.equal(calls, 0);
});

test('JPEG preprocessing validates type, size and complete structure; candidate responses stay PNG-only', () => {
  const jpeg = makeJpeg();
  const image = inspectSourceImage(jpeg, {}, 'sample.JPEG');
  assert.deepEqual([image.width, image.height, image.mediaType], [2, 2, 'image/jpeg']);
  for (const bad of [jpeg.subarray(0, -2), Buffer.from([255, 216, 255, 217])]) assert.throws(() => inspectSourceImage(bad), { code: 'INVALID_JPEG' });
  assert.throws(() => inspectSourceImage(jpeg, {}, 'sample.png'), { code: 'SOURCE_FORMAT_MISMATCH' });
  assert.throws(() => inspectSourceImage(jpeg, { maxImagePixels: 3 }), { code: 'TOO_MANY_PIXELS' });
  assert.throws(() => inspectSourceImage(jpeg, { maxImageBytes: 3 }), { code: 'IMAGE_TOO_LARGE' });
  assert.throws(() => parseImageResponse({ data: [{ b64_json: jpeg.toString('base64') }] }, {}), { code: 'INVALID_PNG' });
});

test('scanner rejects different source formats with the same stem', async (t) => {
  const context = await setupRunnerContext(t);
  await writeFile(path.join(context.sourceDir, '漏油', 'group_000207.jpg'), makeJpeg());
  await assert.rejects(scanSourceDirectory(context.sourceDir, context.limits), { code: 'DUPLICATE_SOURCE_GROUP' });
});

test('review provider packs JPEG originals and PNG candidates with distinct MIME types', async () => {
  const jpeg = makeJpeg();
  const png = makePng();
  const client = createAnthropicVisionClient({ baseUrl: 'https://example.com/anthropic', model: 'fake-review', apiKey: 'fake-test-only', transport: { async post(_url, options) {
    const { messages } = JSON.parse(options.body);
    const parts = messages[0].content;
    assert.deepEqual(parts.map((part) => part.source.media_type), ['image/jpeg', 'image/png']);
    assert.deepEqual(Buffer.from(parts[0].source.data, 'base64'), jpeg);
    assert.deepEqual(Buffer.from(parts[1].source.data, 'base64'), png);
    return { status: 200, headers: { 'content-type': 'application/json' }, bytes: Buffer.from(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: '{}' }] })) };
  } } });
  await client.complete({ messages: [{ role: 'user', content: [jpgUrl(jpeg), `data:image/png;base64,${png.toString('base64')}`].map((url) => ({ type: 'image_url', image_url: { url, detail: 'auto' } })) }] });
});

test('no-target and wrong-target decisions preserve their evidence boundary', () => {
  const lock = { sourceGroup: 'sample', category: '方孔锁未锁紧' };
  const oil = { ...lock, category: '漏油' };
  assert.deepEqual(parsePlan(lockWithoutTarget(lock), lock).candidates, []);
  assert.throws(() => parsePlan(lockWithoutTarget(oil), oil), { code: 'INVALID_PLAN_STRUCTURE' });
  const candidate = { candidateId: 'one', outputName: 'one.png' };
  const review = (result) => parseReviewResults({ results: [{ output_name: candidate.outputName, ...result }] }, [candidate]).outcomes[0];
  assert.equal(review({ verdict: 'fail', reason_code: 'CONFIRMED_NO_DEFECT', defect_visibility: 'absent' }).route, 'ai_fail');
  assert.equal(review({ verdict: 'fail', reason_code: 'CONFIRMED_NO_DEFECT', defect_visibility: 'not_visible' }).valid, false);
  assert.equal(review({ verdict: 'uncertain', reason_code: 'NOT_VISIBLE', defect_visibility: 'not_visible' }).route, 'human_review/human_pass');
  const wrong = { verdict: 'fail', reason_code: 'WRONG_TARGET', defect_visibility: 'visible' };
  assert.equal(review(wrong).reasonCode, 'BORDERLINE');
  assert.equal(review({ ...wrong, observed_location: '目标右侧的另一块盖板' }).observedLocation, '目标右侧的另一块盖板');
});
