import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { resolveRunPaths, safeJoin, validatePathSegment } from '../../src/paths.mjs';
import { useTempDir } from '../helpers/temp-dir.mjs';

test('validatePathSegment accepts Chinese names and rejects traversal or Windows device names', () => {
  for (const value of ['漏油', 'group_000207', 'target01_v01.png']) {
    assert.equal(validatePathSegment(value), value);
  }
  for (const value of ['', '.', '..', 'a/b', 'a\\b', 'CON', 'com1.txt', 'trailing.', 'trailing ', 'a:b', 'a\0b']) {
    assert.throws(() => validatePathSegment(value), (error) => error.code === 'INVALID_PATH_SEGMENT');
  }
});

test('safeJoin cannot escape its root', () => {
  const root = path.resolve('F:\\safe-root');
  assert.equal(safeJoin(root, 'ai_pass', '漏油', 'a.png'), path.join(root, 'ai_pass', '漏油', 'a.png'));
  assert.throws(() => safeJoin(root, '..', 'a.png'), (error) => error.code === 'INVALID_PATH_SEGMENT');
});

test('resolveRunPaths requires absolute paths and an existing source', async (t) => {
  const root = await useTempDir(t);
  const output = path.join(root, 'output');
  await mkdir(output);
  await assert.rejects(resolveRunPaths({ sourceDir: 'relative', outputParentDir: output }), (error) => error.code === 'INVALID_ABSOLUTE_PATH');
  await assert.rejects(resolveRunPaths({ sourceDir: path.join(root, 'missing'), outputParentDir: output }), (error) => error.code === 'SOURCE_NOT_FOUND');
});

test('resolveRunPaths derives Image_<source name> and rejects output inside source', async (t) => {
  const root = await useTempDir(t);
  const source = path.join(root, '原图集01');
  const output = path.join(root, 'downloads');
  await mkdir(source);
  await mkdir(output);
  const result = await resolveRunPaths({ sourceDir: source, outputParentDir: output });
  assert.equal(result.outputDir, path.join(output, 'Image_原图集01'));
  await assert.rejects(resolveRunPaths({ sourceDir: source, outputParentDir: source }), (error) => error.code === 'OUTPUT_INSIDE_SOURCE');
  await assert.rejects(resolveRunPaths({ sourceDir: source, outputParentDir: path.join(source, 'missing') }), (error) => error.code === 'OUTPUT_PARENT_NOT_FOUND');
});

test('resolveRunPaths accepts an explicit output root only inside the confirmed parent', async (t) => {
  const root = await useTempDir(t);
  const source = path.join(root, 'data-origin-01');
  const outputParent = path.join(root, 'downloads');
  await mkdir(source);
  await mkdir(outputParent);
  const outputDir = path.join(outputParent, 'Image-data-origin-01');
  const result = await resolveRunPaths({ sourceDir: source, outputParentDir: outputParent, outputDir });
  assert.equal(result.outputDir, outputDir);
  await assert.rejects(resolveRunPaths({ sourceDir: source, outputParentDir: outputParent, outputDir: path.join(root, 'other-output') }), (error) => error.code === 'OUTPUT_OUTSIDE_PARENT');
});
