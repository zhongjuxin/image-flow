import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { fail } from './errors.mjs';

const INVALID_SEGMENT = /[<>:"/\\|?*\x00-\x1f]/;
const DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export function validatePathSegment(value) {
  if (typeof value !== 'string' || !value || value === '.' || value === '..' || INVALID_SEGMENT.test(value) || DEVICE_NAME.test(value) || /[. ]$/.test(value)) fail('INVALID_PATH_SEGMENT', 'A path segment contains unsupported Windows characters or traversal');
  return value;
}

export function safeJoin(root, ...segments) {
  if (!path.isAbsolute(root)) fail('INVALID_ABSOLUTE_PATH');
  for (const segment of segments) validatePathSegment(segment);
  const resolved = path.resolve(root, ...segments);
  const relative = path.relative(path.resolve(root), resolved);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    if (relative === '' && segments.length === 0) return resolved;
    fail('PATH_OUTSIDE_ROOT');
  }
  return resolved;
}

function inside(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

async function existingDirectory(value, code) {
  let metadata;
  try { metadata = await lstat(value); } catch { fail(code); }
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) fail(code);
}

export async function resolveRunPaths({ sourceDir, outputParentDir, outputDir: requestedOutputDir = null }) {
  if (!path.isAbsolute(sourceDir ?? '') || !path.isAbsolute(outputParentDir ?? '')) fail('INVALID_ABSOLUTE_PATH', 'source_dir and output_parent_dir must be absolute paths');
  if (requestedOutputDir !== null && !path.isAbsolute(requestedOutputDir)) fail('INVALID_ABSOLUTE_PATH', 'output_dir must be an absolute path');
  const source = path.resolve(sourceDir);
  const outputParent = path.resolve(outputParentDir);
  await existingDirectory(source, 'SOURCE_NOT_FOUND');
  await existingDirectory(outputParent, 'OUTPUT_PARENT_NOT_FOUND');
  const outputDir = requestedOutputDir === null
    ? path.resolve(outputParent, `Image_${validatePathSegment(path.basename(source))}`)
    : path.resolve(requestedOutputDir);
  validatePathSegment(path.basename(outputDir));
  if (requestedOutputDir !== null && !inside(outputParent, outputDir)) fail('OUTPUT_OUTSIDE_PARENT', 'The explicit output directory must be inside output_parent_dir');
  if (inside(source, outputDir) || path.resolve(source) === path.resolve(outputDir)) fail('OUTPUT_INSIDE_SOURCE', 'Output directory must not be inside the source directory');
  return { sourceDir: source, outputParentDir: outputParent, outputDir };
}
