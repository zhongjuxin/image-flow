import { createHash } from 'node:crypto';
import path from 'node:path';
import { fail } from './errors.mjs';
import { inspectPng } from './png.mjs';

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const SOURCE_TYPES = new Map([['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg']]);

export function sourceMediaTypeForPath(filename) {
  return SOURCE_TYPES.get(path.extname(filename).toLowerCase());
}

export function detectSourceMediaType(bytes) {
  if (Buffer.isBuffer(bytes)) {
    if (bytes.subarray(0, PNG.length).equals(PNG)) return 'image/png';
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  }
  fail('UNSUPPORTED_IMAGE', 'Expected a PNG or JPEG source image');
}

function inspectJpeg(bytes, { maxImageBytes = 10 * 1024 * 1024, maxImagePixels = 25_000_000 } = {}) {
  if (bytes.length > maxImageBytes) fail('IMAGE_TOO_LARGE');
  let offset = 2;
  let width = 0;
  let height = 0;
  let frameComponents;
  let inScan = false;
  let sawScan = false;
  const check = (condition) => { if (!condition) fail('INVALID_JPEG', 'Invalid or truncated JPEG image'); };
  while (offset < bytes.length) {
    if (inScan) {
      offset = bytes.indexOf(0xff, offset);
      check(offset !== -1);
    }
    check(bytes[offset++] === 0xff);
    while (bytes[offset] === 0xff) offset++;
    check(offset < bytes.length);
    const marker = bytes[offset++];
    if (inScan && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) continue;
    inScan = false;
    if (marker === 0xd9) {
      check(sawScan && offset === bytes.length);
      return { width, height, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    }
    check(marker >= 0xc0 && marker !== 0xd8 && !(marker >= 0xd0 && marker <= 0xd7) && offset + 2 <= bytes.length);
    const size = bytes.readUInt16BE(offset);
    check(size >= 2 && offset + size <= bytes.length);
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      check(!width && !sawScan && size >= 11 && bytes[offset + 2] === 8);
      height = bytes.readUInt16BE(offset + 3);
      width = bytes.readUInt16BE(offset + 5);
      const count = bytes[offset + 7];
      check(width && height && count >= 1 && count <= 4 && size === 8 + count * 3);
      if (width * height > maxImagePixels) fail('TOO_MANY_PIXELS');
      frameComponents = new Set(Array.from({ length: count }, (_, index) => bytes[offset + 8 + index * 3]));
      check(frameComponents.size === count);
    }
    if (marker === 0xda) {
      check(frameComponents && size >= 8);
      const count = bytes[offset + 2];
      check(count >= 1 && count <= frameComponents.size && size === 6 + count * 2);
      const scanComponents = new Set(Array.from({ length: count }, (_, index) => bytes[offset + 3 + index * 2]));
      check(scanComponents.size === count && [...scanComponents].every((id) => frameComponents.has(id)));
      inScan = true;
      sawScan = true;
    }
    offset += size;
  }
  check(false);
}

export function inspectSourceImage(bytes, limits, filename) {
  const mediaType = detectSourceMediaType(bytes);
  if (filename !== undefined && sourceMediaTypeForPath(filename) !== mediaType) fail('SOURCE_FORMAT_MISMATCH', 'Source image contents do not match the filename extension');
  const metadata = mediaType === 'image/png' ? inspectPng(bytes, limits) : inspectJpeg(bytes, limits);
  return { ...metadata, mediaType };
}

export function sourceImageDataUrl(bytes) {
  return `data:${detectSourceMediaType(bytes)};base64,${bytes.toString('base64')}`;
}

export function splitImageDataUrl(value) {
  if (typeof value !== 'string') return null;
  const match = /^data:(image\/(?:png|jpeg));base64,/.exec(value);
  if (!match || match[0].length === value.length) return null;
  return { mediaType: match[1], data: value.slice(match[0].length) };
}
