import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from '../../src/config.mjs';
import { makePng } from './png-fixture.mjs';
import { useTempDir } from './temp-dir.mjs';

export async function makeProcessContext(t, { delayMs = 20 } = {}) {
  const root = await useTempDir(t);
  const sourceDir = path.join(root, '原图集A');
  const outputParentDir = path.join(root, 'downloads');
  await mkdir(path.join(sourceDir, '漏油'), { recursive: true });
  await mkdir(outputParentDir);
  await writeFile(path.join(sourceDir, '漏油', 'group_000207.png'), makePng());
  const configValue = JSON.parse(await readFile(new URL('../../config/fake.json', import.meta.url), 'utf8'));
  configValue.runtime.runtimeDir = path.join(root, 'runtime');
  configValue.runtime.workerHeartbeatMs = 100;
  configValue.runtime.workerLeaseMs = 1000;
  const configPath = path.join(root, 'fake-config.json');
  await writeFile(configPath, JSON.stringify(configValue), 'utf8');
  const env = {
    LOCALAPPDATA: root,
    IMAGE_FLOW_ALLOW_FAKE: '1',
    IMAGE_FLOW_FAKE_DELAY_MS: String(delayMs),
    PATH: process.env.PATH ?? '',
    SystemRoot: process.env.SystemRoot
  };
  const config = await loadConfig(configPath, env);
  return { root, sourceDir, outputParentDir, config, env };
}

export async function addSource(root, name = '原图集B') {
  const sourceDir = path.join(root, name);
  await mkdir(path.join(sourceDir, '漏油'), { recursive: true });
  await writeFile(path.join(sourceDir, '漏油', 'group_000208.png'), makePng());
  return sourceDir;
}

export async function waitFor(callback, { timeoutMs = 120000, intervalMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let value;
  while (Date.now() < deadline) {
    value = await callback();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Condition was not met within ${timeoutMs}ms; last value: ${JSON.stringify(value)}`);
}
