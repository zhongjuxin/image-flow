import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createConcurrencyLimiter } from '../../src/concurrency.mjs';

test('concurrency limiter caps active operations and releases after errors', async () => {
  const limit = createConcurrencyLimiter(4);
  let active = 0;
  let maximum = 0;
  const operation = async (value) => {
    active++;
    maximum = Math.max(maximum, active);
    await delay(15);
    active--;
    return value;
  };
  const values = await Promise.all(Array.from({ length: 16 }, (_, index) => limit(() => operation(index))));
  assert.deepEqual(values, Array.from({ length: 16 }, (_, index) => index));
  assert.equal(maximum, 4);
  await assert.rejects(limit(async () => { throw new Error('expected'); }), /expected/);
  assert.equal(await limit(() => operation(16)), 16);
});

test('zero preserves unlimited execution and invalid limits are rejected', async () => {
  const limit = createConcurrencyLimiter(0);
  let active = 0;
  let maximum = 0;
  await Promise.all(Array.from({ length: 8 }, async () => limit(async () => {
    active++;
    maximum = Math.max(maximum, active);
    await delay(10);
    active--;
  })));
  assert.equal(maximum, 8);
  assert.throws(() => createConcurrencyLimiter(65), (error) => error.code === 'INVALID_CONCURRENCY_CONTRACT');
});
