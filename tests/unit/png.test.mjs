import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectPng } from '../../src/png.mjs';
import { makePng } from '../helpers/png-fixture.mjs';

const limits = { maxImageBytes: 1024 * 1024, maxImagePixels: 25_000_000 };

test('inspectPng returns dimensions, byte size and a stable SHA-256', () => {
  const png = makePng({ width: 3, height: 2 });
  const first = inspectPng(png, limits);
  const second = inspectPng(png, limits);
  assert.equal(first.width, 3);
  assert.equal(first.height, 2);
  assert.equal(first.bytes, png.length);
  assert.equal(first.sha256, second.sha256);
  assert.match(first.sha256, /^[a-f0-9]{64}$/);
});

test('inspectPng rejects a bad signature, truncated IHDR and CRC damage', () => {
  assert.throws(() => inspectPng(Buffer.from('not a png'), limits), (error) => error.code === 'INVALID_PNG');
  assert.throws(() => inspectPng(makePng().subarray(0, 20), limits), (error) => error.code === 'INVALID_PNG');
  const damaged = Buffer.from(makePng());
  damaged[30] ^= 1;
  assert.throws(() => inspectPng(damaged, limits), (error) => error.code === 'INVALID_PNG_CRC');
});

test('inspectPng rejects invalid dimensions and configured safety limits', () => {
  assert.throws(() => inspectPng(makePng({ width: 0 }), limits), (error) => error.code === 'INVALID_PNG_DIMENSIONS');
  assert.throws(() => inspectPng(makePng({ width: 5001, height: 5001, raw: Buffer.from([0]) }), limits), (error) => error.code === 'TOO_MANY_PIXELS');
  assert.throws(() => inspectPng(makePng(), { ...limits, maxImageBytes: 10 }), (error) => error.code === 'IMAGE_TOO_LARGE');
});
