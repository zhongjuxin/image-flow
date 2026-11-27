import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fail } from './errors.mjs';
import { inspectSourceImage, sourceMediaTypeForPath } from './source-image.mjs';
import { sourceKeyFor } from './naming.mjs';
import { validatePathSegment } from './paths.mjs';
import { categoryNames } from './defect-rules.mjs';

function byName(left, right) {
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
}

export async function scanSourceDirectory(sourceDir, limits, allowedCategories = categoryNames) {
  const allowed = new Set(allowedCategories);
  let rootMetadata;
  try { rootMetadata = await lstat(sourceDir); } catch { fail('SOURCE_NOT_FOUND'); }
  if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink()) fail('SOURCE_NOT_FOUND');
  const categories = (await readdir(sourceDir, { withFileTypes: true })).sort(byName);
  const records = [];
  for (const categoryEntry of categories) {
    const categoryPath = path.join(sourceDir, categoryEntry.name);
    const metadata = await lstat(categoryPath);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) fail('INVALID_SOURCE_LAYOUT', 'Source root may contain only real category directories');
    const category = validatePathSegment(categoryEntry.name);
    if (!allowed.has(category)) fail('UNSUPPORTED_CATEGORY', `Unsupported defect category directory: ${category}`);
    const files = (await readdir(categoryPath, { withFileTypes: true })).sort(byName);
    const sourceNames = new Set();
    for (const fileEntry of files) {
      const sourcePath = path.join(categoryPath, fileEntry.name);
      const fileMetadata = await lstat(sourcePath);
      if (fileMetadata.isDirectory() && !fileMetadata.isSymbolicLink()) fail('NESTED_SOURCE_DIRECTORY', 'Nested source directories are outside the input contract');
      if (!fileMetadata.isFile() || fileMetadata.isSymbolicLink() || !sourceMediaTypeForPath(fileEntry.name)) fail('UNSUPPORTED_IMAGE', `Unsupported source entry: ${fileEntry.name}`);
      const sourceGroup = validatePathSegment(fileEntry.name.slice(0, -path.extname(fileEntry.name).length));
      const stem = sourceGroup.toLowerCase();
      if (sourceNames.has(stem)) fail('DUPLICATE_SOURCE_GROUP', 'Source filenames within a category must have distinct stems');
      sourceNames.add(stem);
      const bytes = await readFile(sourcePath);
      const image = inspectSourceImage(bytes, limits, fileEntry.name);
      records.push({
        sourceKey: sourceKeyFor(sourceGroup, category),
        sourceGroup,
        category,
        sourcePath,
        sourceSha256: image.sha256,
        bytes: image.bytes,
        width: image.width,
        height: image.height
      });
    }
  }
  if (!records.length) fail('SOURCE_EMPTY', 'No PNG or JPEG source images were found');
  return records;
}
