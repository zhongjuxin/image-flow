import { createConcurrencyLimiter } from './concurrency.mjs';

export function mapPlanningSources(sources, concurrency, worker) {
  const limit = createConcurrencyLimiter(concurrency);
  return Promise.all(sources.map((source, index) => limit(() => worker(source, index))));
}
