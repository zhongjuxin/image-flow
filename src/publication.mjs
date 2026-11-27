import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { FlowError, asFlowError, fail } from './errors.mjs';
import { inspectPng } from './png.mjs';
import { safeJoin, validatePathSegment } from './paths.mjs';

const ROUTES = new Map([
  ['ai_pass', ['ai_pass']],
  ['ai_fail', ['ai_fail']],
  ['human_review/human_pass', ['human_review', 'human_pass']]
]);

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function ensureRealDirectory(directory, recursive = false) {
  try {
    const metadata = await lstat(directory);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) fail('OUTPUT_NOT_WRITABLE', 'Output directories must be real directories, not links');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await mkdir(directory, { recursive });
  }
}

export async function ensureOutputStructure(outputDir, categories = []) {
  for (const category of categories) validatePathSegment(category);
  try {
    await ensureRealDirectory(outputDir, true);
    for (const route of [...ROUTES.values(), ['human_review', 'human_fail']]) {
      let parent = outputDir;
      for (const segment of route) {
        parent = path.join(parent, segment);
        await ensureRealDirectory(parent);
      }
      for (const category of categories) await ensureRealDirectory(path.join(parent, category));
    }
  } catch (error) {
    throw asFlowError(error, 'OUTPUT_NOT_WRITABLE', 'Unable to create the output directory structure');
  }
}

export async function verifyTemporaryImage(tempPath, expectedSha256, limits) {
  const bytes = await readFile(tempPath);
  const metadata = inspectPng(bytes, limits);
  if (metadata.sha256 !== expectedSha256) fail('RESULT_HASH_MISMATCH', 'Temporary image hash does not match the registered candidate');
  return metadata;
}

export async function storeTemporaryImage({ runtimeDir, candidate, bytes, limits }) {
  validatePathSegment(candidate.candidateId);
  validatePathSegment(candidate.outputName);
  const expected = inspectPng(bytes, limits);
  const directory = path.join(runtimeDir, 'tmp', candidate.candidateId);
  await mkdir(directory, { recursive: true });
  const tempPath = path.join(directory, candidate.outputName);
  try {
    const current = await verifyTemporaryImage(tempPath, expected.sha256, limits);
    if (current.bytes !== expected.bytes) fail('RESULT_HASH_MISMATCH');
    return { tempPath, ...current, reused: true };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const publishingPath = path.join(directory, `.download-${randomUUID()}.tmp`);
  const handle = await open(publishingPath, 'wx');
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await verifyTemporaryImage(publishingPath, expected.sha256, limits);
    await rename(publishingPath, tempPath);
  } catch (error) {
    await rm(publishingPath, { force: true });
    throw error;
  }
  return { tempPath, ...expected, reused: false };
}

async function existingMatch(finalPath, expectedSha256) {
  try {
    const bytes = await readFile(finalPath);
    if (sha256(bytes) !== expectedSha256) fail('OUTPUT_NAME_CONFLICT', 'A different same-name output file already exists');
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export async function publishImage({ outputDir, candidate, route, limits }) {
  const routeParts = ROUTES.get(route);
  if (!routeParts) fail('INVALID_PUBLICATION_ROUTE');
  validatePathSegment(candidate.category);
  validatePathSegment(candidate.outputName);
  await ensureOutputStructure(outputDir, [candidate.category]);
  const directory = safeJoin(outputDir, ...routeParts, candidate.category);
  const finalPath = safeJoin(outputDir, ...routeParts, candidate.category, candidate.outputName);
  if (await existingMatch(finalPath, candidate.resultSha256)) return { finalPath, relativePath: path.relative(outputDir, finalPath), resultSha256: candidate.resultSha256, reused: true };
  const bytes = await readFile(candidate.tempPath);
  const metadata = inspectPng(bytes, limits);
  if (metadata.sha256 !== candidate.resultSha256) fail('RESULT_HASH_MISMATCH');
  const publishingPath = path.join(directory, `.${candidate.outputName}.${randomUUID()}.publishing`);
  const handle = await open(publishingPath, 'wx');
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    const publishedBytes = await readFile(publishingPath);
    if (sha256(publishedBytes) !== candidate.resultSha256) fail('RESULT_HASH_MISMATCH');
    try {
      await link(publishingPath, finalPath);
    } catch (error) {
      if (error.code === 'EEXIST') {
        await existingMatch(finalPath, candidate.resultSha256);
        return { finalPath, relativePath: path.relative(outputDir, finalPath), resultSha256: candidate.resultSha256, reused: true };
      }
      throw new FlowError('OUTPUT_NOT_WRITABLE', 'The output volume does not support safe hard-link publication', undefined, { cause: error });
    }
  } finally {
    await rm(publishingPath, { force: true });
  }
  return { finalPath, relativePath: path.relative(outputDir, finalPath), resultSha256: candidate.resultSha256, reused: false };
}

export async function preflightOutput(outputDir, batchId) {
  await ensureOutputStructure(outputDir);
  const token = `${batchId}-${randomUUID()}`;
  const source = path.join(outputDir, `.image-flow-${token}.preflight`);
  const target = path.join(outputDir, `.image-flow-${token}.linked`);
  try {
    const handle = await open(source, 'wx');
    try {
      await handle.writeFile(token, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await link(source, target);
    const [sourceBytes, targetBytes] = await Promise.all([readFile(source), readFile(target)]);
    if (!sourceBytes.equals(targetBytes) || sha256(sourceBytes) !== sha256(targetBytes)) fail('RESULT_HASH_MISMATCH');
    return { hardLinks: true };
  } catch (error) {
    if (error instanceof FlowError && error.code === 'RESULT_HASH_MISMATCH') throw error;
    throw new FlowError('OUTPUT_NOT_WRITABLE', 'Output preflight could not verify non-overwriting hard-link publication', undefined, { cause: error });
  } finally {
    await Promise.all([rm(source, { force: true }), rm(target, { force: true })]);
  }
}

export async function cleanupTemporaryImages(runtimeDir) {
  await rm(path.join(runtimeDir, 'tmp'), { recursive: true, force: true });
}
