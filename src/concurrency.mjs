import { fail } from './errors.mjs';

export function createConcurrencyLimiter(limit = 0) {
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > 64) fail('INVALID_CONCURRENCY_CONTRACT');
  if (limit === 0) return async (operation) => operation();
  let active = 0;
  const waiting = [];
  const acquire = async () => {
    if (active >= limit) await new Promise((resolve) => waiting.push(resolve));
    active++;
  };
  const release = () => {
    active--;
    waiting.shift()?.();
  };
  return async (operation) => {
    await acquire();
    try { return await operation(); }
    finally { release(); }
  };
}
