import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, symlink, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { ensureOutputStructure, storeTemporaryImage, publishImage, verifyTemporaryImage } from '../../src/publication.mjs';
import { makePng } from '../helpers/png-fixture.mjs';
import { useTempDir } from '../helpers/temp-dir.mjs';

const limits = { maxImageBytes: 1024 * 1024, maxImagePixels: 1000000 };

function candidate(tempPath, sha256) {
  return { candidateId: 'candidate-a', category: '漏油', outputName: 'group_000207_漏油_target01_v01.png', tempPath, resultSha256: sha256 };
}

test('storeTemporaryImage verifies and reuses only matching bytes', async (t) => {
  const runtimeDir = await useTempDir(t);
  const png = makePng();
  const first = await storeTemporaryImage({ runtimeDir, candidate: { candidateId: 'candidate-a', outputName: 'result.png' }, bytes: png, limits });
  assert.equal(first.bytes, png.length);
  const second = await storeTemporaryImage({ runtimeDir, candidate: { candidateId: 'candidate-a', outputName: 'result.png' }, bytes: png, limits });
  assert.equal(second.reused, true);
  assert.equal((await verifyTemporaryImage(first.tempPath, first.sha256, limits)).sha256, first.sha256);
  await assert.rejects(verifyTemporaryImage(first.tempPath, '0'.repeat(64), limits), (error) => error.code === 'RESULT_HASH_MISMATCH');
});

test('publishImage routes results and adopts a matching already-published file', async (t) => {
  const root = await useTempDir(t);
  const runtimeDir = path.join(root, 'runtime');
  const outputDir = path.join(root, 'output');
  const stored = await storeTemporaryImage({ runtimeDir, candidate: { candidateId: 'candidate-a', outputName: 'result.png' }, bytes: makePng(), limits });
  const current = candidate(stored.tempPath, stored.sha256);
  const first = await publishImage({ outputDir, candidate: current, route: 'ai_pass', limits });
  assert.equal(first.relativePath, path.join('ai_pass', '漏油', current.outputName));
  assert.deepEqual(await readFile(first.finalPath), makePng());
  const second = await publishImage({ outputDir, candidate: current, route: 'ai_pass', limits });
  assert.equal(second.reused, true);
});

test('publishImage never overwrites a different same-name file', async (t) => {
  const root = await useTempDir(t);
  const runtimeDir = path.join(root, 'runtime');
  const outputDir = path.join(root, 'output');
  const stored = await storeTemporaryImage({ runtimeDir, candidate: { candidateId: 'candidate-a', outputName: 'result.png' }, bytes: makePng(), limits });
  const current = candidate(stored.tempPath, stored.sha256);
  const finalPath = path.join(outputDir, 'ai_fail', '漏油', current.outputName);
  await ensureOutputStructure(outputDir, ['漏油']);
  await writeFile(finalPath, 'old-file-content');
  await assert.rejects(publishImage({ outputDir, candidate: current, route: 'ai_fail', limits }), (error) => error.code === 'OUTPUT_NAME_CONFLICT');
  assert.equal(await readFile(finalPath, 'utf8'), 'old-file-content');
});

test('ensureOutputStructure rejects an existing junction that points outside the output location', async (t) => {
  const root = await useTempDir(t);
  const outside = path.join(root, 'outside');
  const outputDir = path.join(root, 'output');
  await mkdir(outside);
  await symlink(outside, outputDir, 'junction');
  await assert.rejects(ensureOutputStructure(outputDir), (error) => error.code === 'OUTPUT_NOT_WRITABLE');
});

test('ensureOutputStructure creates empty human_fail and rejects automatic publication there', async (t) => {
  const root = await useTempDir(t);
  const outputDir = path.join(root, 'output');
  await ensureOutputStructure(outputDir, ['漏油', '螺栓缺失']);
  assert.ok((await readFile(path.join(outputDir, 'prompts-placeholder'), 'utf8').catch(() => null)) === null);
  const stored = await storeTemporaryImage({ runtimeDir: path.join(root, 'runtime'), candidate: { candidateId: 'candidate-a', outputName: 'result.png' }, bytes: makePng(), limits });
  await assert.rejects(publishImage({ outputDir, candidate: candidate(stored.tempPath, stored.sha256), route: 'human_review/human_fail', limits }), (error) => error.code === 'INVALID_PUBLICATION_ROUTE');
});
