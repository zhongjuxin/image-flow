import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';

const CLEANUPS = new WeakMap();

export function deferCleanup(t, callback) {
  const callbacks = CLEANUPS.get(t);
  if (!callbacks) throw new Error('deferCleanup requires useTempDir on the same test context');
  callbacks.push(callback);
}

export async function useTempDir(t, prefix = 'image-flow-test-') {
  const root = process.env.IMAGE_FLOW_TEST_TEMP_ROOT ?? 'G:\\image-flow\\生图记录\\test-tmp';
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(path.join(root, prefix));
  CLEANUPS.set(t, []);
  t.after(async () => {
    for (const callback of CLEANUPS.get(t).reverse()) await callback();
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  return directory;
}
