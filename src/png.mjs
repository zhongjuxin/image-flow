import { createHash } from 'node:crypto';
import { fail } from './errors.mjs';

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const TABLE = Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit++) crc = (crc & 1) ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1);
  return crc >>> 0;
});

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function inspectPng(bytes, { maxImageBytes = 10 * 1024 * 1024, maxImagePixels = 25_000_000 } = {}) {
  if (!Buffer.isBuffer(bytes) || bytes.length > maxImageBytes) fail('IMAGE_TOO_LARGE', 'PNG exceeds the configured byte limit');
  if (bytes.length < 45 || !bytes.subarray(0, 8).equals(SIGNATURE)) fail('INVALID_PNG', 'Invalid PNG signature or truncated file');
  let offset = 8;
  let width = null;
  let height = null;
  let sawImageData = false;
  let sawEnd = false;
  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) fail('INVALID_PNG', 'Truncated PNG chunk');
    const length = bytes.readUInt32BE(offset);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const crcOffset = dataEnd;
    if (dataEnd < dataStart || crcOffset + 4 > bytes.length) fail('INVALID_PNG', 'Truncated PNG chunk data');
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    const expectedCrc = bytes.readUInt32BE(crcOffset);
    if (crc32(bytes.subarray(offset + 4, dataEnd)) !== expectedCrc) fail('INVALID_PNG_CRC', 'PNG chunk CRC mismatch');
    if (offset === 8) {
      if (type !== 'IHDR' || length !== 13) fail('INVALID_PNG', 'PNG must start with a 13-byte IHDR');
      width = bytes.readUInt32BE(dataStart);
      height = bytes.readUInt32BE(dataStart + 4);
      if (!width || !height) fail('INVALID_PNG_DIMENSIONS');
      if (width > Math.floor(maxImagePixels / height)) fail('TOO_MANY_PIXELS');
      if (bytes[dataStart + 10] !== 0 || bytes[dataStart + 11] !== 0 || ![0, 1].includes(bytes[dataStart + 12])) fail('INVALID_PNG', 'Unsupported PNG compression, filter or interlace method');
    } else if (type === 'IHDR') {
      fail('INVALID_PNG', 'Duplicate IHDR');
    }
    if (type === 'IDAT') sawImageData = true;
    if (type === 'IEND') {
      if (length !== 0 || crcOffset + 4 !== bytes.length) fail('INVALID_PNG', 'Invalid IEND or trailing data');
      sawEnd = true;
    }
    offset = crcOffset + 4;
  }
  if (width === null || !sawImageData || !sawEnd) fail('INVALID_PNG', 'PNG is missing IHDR, IDAT or IEND');
  return { bytes: bytes.length, width, height, sha256: createHash('sha256').update(bytes).digest('hex') };
}
