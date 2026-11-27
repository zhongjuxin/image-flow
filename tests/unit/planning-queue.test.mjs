import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { mapPlanningSources } from '../../src/planning-queue.mjs';

test('mapPlanningSources keeps at most four active workers and refills independently', async () => {
  const sources = Array.from({ length: 12 }, (_, index) => ({ id: index + 1 }));
  let active = 0;
  let maximum = 0;
  let completed = 0;
  const results = await mapPlanningSources(sources, 4, async (source) => {
    active++;
    maximum = Math.max(maximum, active);
    await delay(source.id <= 4 ? 30 - source.id * 3 : 2);
    completed++;
    active--;
    return source.id;
  });
  assert.deepEqual(results, sources.map((source) => source.id));
  assert.equal(completed, 12);
  assert.equal(maximum, 4);
});
