import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { scanSourceDirectory } from '../../src/scanner.mjs';
import { makePng } from '../helpers/png-fixture.mjs';
import { useTempDir } from '../helpers/temp-dir.mjs';

const limits = { maxImageBytes: 1024 * 1024, maxImagePixels: 25_000_000 };

test('scanSourceDirectory reads only category PNG files and preserves Chinese identity', async (t) => {
  const root = await useTempDir(t);
  const source = path.join(root, '原图集01');
  await mkdir(path.join(source, '漏油'), { recursive: true });
  await mkdir(path.join(source, '螺栓缺失'), { recursive: true });
  await writeFile(path.join(source, '漏油', 'group_000207.png'), makePng({ width: 3, height: 2 }));
  await writeFile(path.join(source, '螺栓缺失', 'group_000219.png'), makePng());
  const before = (await stat(path.join(source, '漏油', 'group_000207.png'))).mtimeMs;
  const records = await scanSourceDirectory(source, limits);
  assert.equal(records.length, 2);
  const leak = records.find((record) => record.category === '漏油');
  assert.equal(leak.sourceGroup, 'group_000207');
  assert.equal(leak.width, 3);
  assert.equal(leak.height, 2);
  assert.equal(leak.sourcePath, path.join(source, '漏油', 'group_000207.png'));
  assert.match(leak.sourceKey, /^[a-f0-9]{64}$/);
  assert.equal((await stat(leak.sourcePath)).mtimeMs, before);
});

test('scanSourceDirectory reports unsupported files and nested directories', async (t) => {
  const root = await useTempDir(t);
  const source = path.join(root, 'source');
  await mkdir(path.join(source, '漏油'), { recursive: true });
  await writeFile(path.join(source, '漏油', 'notes.txt'), 'not an image');
  await assert.rejects(scanSourceDirectory(source, limits), (error) => error.code === 'UNSUPPORTED_IMAGE');
  await mkdir(path.join(source, '漏油', 'nested'));
  await assert.rejects(scanSourceDirectory(source, limits), (error) => error.code === 'NESTED_SOURCE_DIRECTORY');
});

test('scanSourceDirectory rejects a file used as the source root', async (t) => {
  const root = await useTempDir(t);
  const source = path.join(root, 'source.png');
  await writeFile(source, makePng());
  await assert.rejects(scanSourceDirectory(source, limits), (error) => error.code === 'SOURCE_NOT_FOUND');
});

test('scanSourceDirectory rejects unknown categories, English IDs and aliases before processing images', async (t) => {
  for (const category of ['腐蚀', 'boltloose', '部件变形']) {
    const root = await useTempDir(t);
    const source = path.join(root, 'source');
    await mkdir(path.join(source, category), { recursive: true });
    await assert.rejects(scanSourceDirectory(source, limits), (error) => error.code === 'UNSUPPORTED_CATEGORY');
  }
});
