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

for (const capacity of [1, 8]) {
  test(`a freed slot is handed to its waiter before a new arrival at capacity ${capacity}`, async () => {
    const limit = createConcurrencyLimiter(capacity);
    const ready = Promise.withResolvers();
    const releaseFirst = Promise.withResolvers();
    const releaseRest = Promise.withResolvers();
    const newcomer = Promise.withResolvers();
    const order = [];
    let active = 0;
    let peak = 0;
    const enter = () => { peak = Math.max(peak, ++active); };
    const hold = async (name) => {
      order.push(name);
      enter();
      await releaseRest.promise;
      active--;
    };
    const first = limit(async () => {
      enter();
      ready.resolve();
      await releaseFirst.promise;
      active--;
      // The new task enters during the handoff, before the waiting task resumes.
      queueMicrotask(() => queueMicrotask(() => newcomer.resolve(limit(() => hold('new')))));
    });
    const rest = Array.from({ length: capacity - 1 }, () => limit(() => hold('initial')));
    await ready.promise;
    const waiter = limit(() => hold('waiting'));
    releaseFirst.resolve();
    await first;
    await new Promise((resolve) => setImmediate(resolve));
    releaseRest.resolve();
    await Promise.all([...rest, waiter, newcomer.promise]);
    assert.equal(peak, capacity);
    assert.deepEqual(order.slice(-2), ['waiting', 'new']);
  });
}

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
