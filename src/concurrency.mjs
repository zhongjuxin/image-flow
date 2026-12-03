import { fail } from './errors.mjs';

export function createConcurrencyLimiter(limit = 0) {
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > 64) fail('INVALID_CONCURRENCY_CONTRACT');
  if (limit === 0) return async (operation) => operation();
  let active = 0;
  const waiting = [];
  const acquire = async () => {
    if (active >= limit) return new Promise((resolve) => waiting.push(resolve));
    active++;
  };
  const release = () => {
    const next = waiting.shift();
    // Hand over the occupied slot without exposing it to a new arrival.
    if (next) next();
    else active--;
  };
  return async (operation) => {
    await acquire();
    try { return await operation(); }
    finally { release(); }
  };
}
