import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { preflightOutput } from '../../src/publication.mjs';
import { useTempDir } from '../helpers/temp-dir.mjs';

test('preflightOutput verifies wx, fsync, hard-link no-replace publication on the output volume', async (t) => {
  const root = await useTempDir(t);
  const outputDir = path.join(root, 'output');
  const result = await preflightOutput(outputDir, 'batch-preflight-test');
  assert.equal(result.hardLinks, true);
  assert.deepEqual(await readdir(outputDir), ['ai_fail', 'ai_pass', 'human_review']);
});
