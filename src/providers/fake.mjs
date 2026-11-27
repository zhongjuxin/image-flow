import { deflateSync } from 'node:zlib';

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

function chunk(type, data) {
  const name = Buffer.from(type, 'ascii');
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length, 0);
  name.copy(result, 4);
  data.copy(result, 8);
  result.writeUInt32BE(crc32(Buffer.concat([name, data])), data.length + 8);
  return result;
}

export function fakePng() {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.from([0, 64, 96, 128, 255]))), chunk('IEND', Buffer.alloc(0))]);
}

export function createFakeProviders({ planForSource = null, generate = null, review = null, imageBytes = null } = {}) {
  const defaultPlan = (source) => ({
    source_group: source.sourceGroup,
    category: source.category,
    subject: { kind: '工业设备', attributes: [] },
    preserves: [],
    targets: [{ target_description: `${source.category}目标位置`, variants: [{ variation: '可辨缺陷', instruction: `在${source.category}目标位置生成可辨缺陷并保持非目标结构` }] }]
  });
  const visionClient = {
    mode: 'fake',
    async complete({ messages, onResponse = () => {} }) {
      const metadata = JSON.parse(messages[1].content[0].text);
      onResponse({ usage: { input_tokens: 1, output_tokens: 1 }, httpStatus: 200, model: 'fake-vision' });
      if (metadata.task) return JSON.stringify(await (planForSource ?? defaultPlan)({ sourceGroup: metadata.source_group, category: metadata.category }));
      const result = review ? await review(metadata) : { results: metadata.candidates.map((candidate) => ({ output_name: candidate.output_name, verdict: 'pass', reason_code: 'MATCHES_INSTRUCTION', defect_visibility: 'visible' })) };
      return typeof result === 'string' ? result : JSON.stringify(result);
    }
  };
  const imageProvider = {
    mode: 'fake',
    async submit({ instruction, source }) {
      const result = generate ? await generate({ instruction, source }) : { kind: 'base64', bytes: imageBytes ?? fakePng() };
      return { ...result, usage: result.usage ?? { input_tokens: 1, output_tokens: 1 }, httpStatus: result.httpStatus ?? 200 };
    },
    async download(result) {
      return result.kind === 'base64' ? result.bytes : (imageBytes ?? fakePng());
    }
  };
  return { visionClient, imageProvider };
}
