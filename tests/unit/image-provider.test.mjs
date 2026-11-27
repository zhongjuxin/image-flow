import test from 'node:test';
import assert from 'node:assert/strict';
import { buildEditRequest, parseImageResponse, createImageProvider } from '../../src/providers/image.mjs';
import { FlowError } from '../../src/errors.mjs';
import { makePng } from '../helpers/png-fixture.mjs';

const limits = { maxImageBytes: 1024 * 1024, maxImagePixels: 1000000 };

test('buildEditRequest constructs the verified images/edits multipart contract', async () => {
  const source = makePng();
  const request = buildEditRequest({ baseUrl: 'https://api.example.test/v1', model: 'image-model', instruction: '生成少量渗油', source, size: 'auto', quality: 'auto', outputFormat: 'png', moderation: 'auto' });
  assert.equal(request.url, 'https://api.example.test/v1/images/edits');
  const multipart = await new Response(request.body).text();
  const fields = [...multipart.matchAll(/(?<![A-Za-z])name="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(fields, ['model', 'prompt', 'image[]', 'size', 'quality', 'output_format', 'moderation']);
  assert.match(multipart, /name="model"\r\n\r\nimage-model/);
  assert.match(multipart, /name="prompt"\r\n\r\n生成少量渗油/);
  assert.match(multipart, /filename="input-1.png"/);
  assert.match(multipart, /Content-Type: image\/png/i);
  assert.ok(!fields.includes('maxRequests'));
  assert.ok(!fields.includes('approved'));
});

test('parseImageResponse accepts exactly one base64 or HTTPS URL result', () => {
  const png = makePng();
  const base64 = parseImageResponse({ data: [{ b64_json: png.toString('base64') }], usage: { input_tokens: 2 } }, limits);
  assert.equal(base64.kind, 'base64');
  assert.deepEqual(base64.bytes, png);
  const url = parseImageResponse({ data: [{ url: 'https://cdn.example.test/result.png?signature=abc' }] }, limits);
  assert.equal(url.kind, 'url');
  assert.equal(url.url, 'https://cdn.example.test/result.png?signature=abc');
  for (const value of [
    { data: [] },
    { data: [{ b64_json: png.toString('base64'), url: 'https://cdn.example.test/a' }] },
    { data: [{}] },
    { data: [{ b64_json: png.toString('base64') }, { b64_json: png.toString('base64') }] },
    { data: [{ b64_json: 'not-base64!' }] },
    { data: [{ b64_json: Buffer.from('not-png').toString('base64') }] },
    { data: [{ url: 'http://cdn.example.test/a' }] },
    { data: [{ url: 'https://cdn.example.test/a' }], usage: { input_tokens: -1 } }
  ]) {
    assert.throws(() => parseImageResponse(value, limits), (error) => ['INVALID_IMAGE_RESPONSE', 'INVALID_BASE64', 'INVALID_PNG', 'INVALID_IMAGE_URL', 'UNSAFE_IMAGE_URL', 'INVALID_USAGE'].includes(error.code));
  }
});

test('submit returns decoded results and classifies HTTP and unknown failures', async () => {
  const png = makePng();
  const success = createImageProvider({ baseUrl: 'https://api.example.test/v1', model: 'image-model', apiKey: 'key', transport: { post: async () => ({ status: 200, headers: { 'content-type': 'application/json' }, bytes: Buffer.from(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] })) }) }, limits });
  const result = await success.submit({ instruction: '生成缺陷', source: makePng() });
  assert.equal(result.kind, 'base64');
  assert.deepEqual(result.bytes, png);
  const httpFailure = createImageProvider({ baseUrl: 'https://api.example.test/v1', model: 'image-model', apiKey: 'key', transport: { post: async () => ({ status: 500, headers: {}, bytes: Buffer.from('{}') }) }, limits });
  await assert.rejects(httpFailure.submit({ instruction: '生成缺陷', source: makePng() }), (error) => error.code === 'SUBMIT_HTTP_FAILED' && error.acceptance === 'failed' && error.httpStatus === 500);
  const unknown = createImageProvider({ baseUrl: 'https://api.example.test/v1', model: 'image-model', apiKey: 'key', transport: { post: async () => { const error = new FlowError('HTTP_TIMEOUT'); error.acceptance = 'unknown'; throw error; } }, limits });
  await assert.rejects(unknown.submit({ instruction: '生成缺陷', source: makePng() }), (error) => error.code === 'HTTP_TIMEOUT' && error.acceptance === 'unknown');
});

test('submit rejects wrong response types and oversized JSON responses', async () => {
  const wrongType = createImageProvider({ baseUrl: 'https://api.example.test/v1', model: 'image-model', apiKey: 'key', transport: { post: async () => ({ status: 200, headers: { 'content-type': 'text/plain' }, bytes: Buffer.from('{}') }) }, limits });
  await assert.rejects(wrongType.submit({ instruction: '生成缺陷', source: makePng() }), (error) => error.code === 'INVALID_RESPONSE_TYPE');
  const oversized = createImageProvider({ baseUrl: 'https://api.example.test/v1', model: 'image-model', apiKey: 'key', maxImageResponseBytes: 16, transport: { post: async () => ({ status: 200, headers: { 'content-type': 'application/json' }, bytes: Buffer.alloc(17, 123) }) }, limits });
  await assert.rejects(oversized.submit({ instruction: '生成缺陷', source: makePng() }), (error) => error.code === 'RESPONSE_TOO_LARGE');
});

test('download retries only the same URL and never submits a new generation', async () => {
  let downloads = 0;
  let posts = 0;
  const provider = createImageProvider({ baseUrl: 'https://api.example.test/v1', model: 'image-model', apiKey: 'key', transport: {
    post: async () => { posts++; throw new Error('must not submit'); },
    download: async () => { downloads++; throw new FlowError('HTTP_TIMEOUT'); }
  }, limits, sleep: async () => {} });
  await assert.rejects(provider.download({ kind: 'url', url: 'https://cdn.example.test/result.png' }), (error) => error.code === 'DOWNLOAD_FAILED');
  assert.equal(downloads, 6);
  assert.equal(posts, 0);
});

test('download returns stored base64 without network access', async () => {
  const png = makePng();
  const provider = createImageProvider({ baseUrl: 'https://api.example.test/v1', model: 'image-model', apiKey: 'key', transport: { download: async () => { throw new Error('must not download'); } }, limits });
  assert.deepEqual(await provider.download({ kind: 'base64', bytes: png }), png);
});
