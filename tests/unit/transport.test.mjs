import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { SecureHttpsTransport, createHttpsExchange, resolvePublicTarget, retryAfterMs } from '../../src/providers/transport.mjs';
import { makePng } from '../helpers/png-fixture.mjs';

const allowedHosts = ['api.example.test'];
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

test('resolvePublicTarget requires HTTPS, an allowed hostname and public DNS answers', async () => {
  const target = await resolvePublicTarget('https://api.example.test/v1', { allowedHosts, lookup: publicLookup });
  assert.equal(target.address, '93.184.216.34');
  for (const url of ['http://api.example.test/v1', 'https://user:pass@api.example.test/v1', 'https://api.example.test:444/v1', 'https://other.example.test/v1', 'https://93.184.216.34/v1']) {
    await assert.rejects(resolvePublicTarget(url, { allowedHosts, lookup: publicLookup }), (error) => ['URL_NOT_ALLOWED', 'UNSAFE_ADDRESS'].includes(error.code));
  }
  for (const address of ['127.0.0.1', '10.0.0.1', '192.168.1.1', '169.254.1.1', '::1']) {
    await assert.rejects(resolvePublicTarget('https://api.example.test/v1', { allowedHosts, lookup: async () => [{ address, family: address.includes(':') ? 6 : 4 }] }), (error) => error.code === 'UNSAFE_ADDRESS');
  }
});

test('post blocks redirects, bounds responses and hides transport internals', async () => {
  let captured;
  const transport = new SecureHttpsTransport({ allowedHosts, lookup: publicLookup, exchange: async (options) => {
    captured = options;
    return { status: 200, headers: {}, bytes: Buffer.from('ok') };
  } });
  await transport.post('https://api.example.test/v1/images', { body: Buffer.from('{}'), contentType: 'application/json', apiKey: 'test-secret' });
  assert.equal(captured.headers.authorization, 'Bearer test-secret');
  const tooLarge = new SecureHttpsTransport({ allowedHosts, lookup: publicLookup, exchange: async () => ({ status: 200, headers: {}, bytes: Buffer.alloc(1025) }), maxBytes: 1024 });
  await assert.rejects(tooLarge.post('https://api.example.test/v1', { body: Buffer.from('{}'), contentType: 'application/json', apiKey: 'key', maxBytes: 1024 }), (error) => error.code === 'RESPONSE_TOO_LARGE');
  const redirect = new SecureHttpsTransport({ allowedHosts, lookup: publicLookup, exchange: async () => ({ status: 302, headers: {}, bytes: Buffer.alloc(0) }) });
  await assert.rejects(redirect.post('https://api.example.test/v1', { body: Buffer.from('{}'), contentType: 'application/json', apiKey: 'key' }), (error) => error.code === 'SUBMIT_REDIRECT_BLOCKED');
  const failure = new SecureHttpsTransport({ allowedHosts, lookup: publicLookup, exchange: async () => { throw new Error('socket contained test-secret'); } });
  await assert.rejects(failure.post('https://api.example.test/v1', { body: Buffer.from('{}'), contentType: 'application/json', apiKey: 'test-secret' }), (error) => {
    assert.equal(error.code, 'HTTP_REQUEST_FAILED');
    assert.equal(error.acceptance, 'unknown');
    assert.ok(!JSON.stringify(error).includes('test-secret'));
    return true;
  });
});

test('download follows only validated redirects and verifies PNG bytes', async () => {
  const png = makePng();
  const hosts = ['cdn.example.test'];
  let calls = 0;
  const transport = new SecureHttpsTransport({ allowedHosts: hosts, downloadAllowedHosts: hosts, lookup: publicLookup, exchange: async () => {
    calls++;
    if (calls === 1) return { status: 302, headers: { location: 'https://cdn.example.test/result.png' }, bytes: Buffer.alloc(0) };
    return { status: 200, headers: { 'content-type': 'image/png' }, bytes: png };
  }, maxImageBytes: 1024 * 1024, maxImagePixels: 1000000 });
  assert.deepEqual(await transport.download('https://cdn.example.test/start'), png);
  const unsafe = new SecureHttpsTransport({ allowedHosts: hosts, downloadAllowedHosts: hosts, lookup: publicLookup, exchange: async () => ({ status: 302, headers: { location: 'https://evil.example.test/result.png' }, bytes: Buffer.alloc(0) }) });
  await assert.rejects(unsafe.download('https://cdn.example.test/start'), (error) => error.code === 'URL_NOT_ALLOWED');
});

test('retryAfterMs accepts bounded seconds and HTTP dates', () => {
  const now = Date.parse('2026-01-01T00:00:00.000Z');
  assert.equal(retryAfterMs('2', now), 2000);
  assert.equal(retryAfterMs('Wed, 01 Jan 2026 00:00:05 GMT', now), 5000);
  assert.equal(retryAfterMs('-1', now), null);
  assert.equal(retryAfterMs('not-a-date', now), null);
});

test('createHttpsExchange enforces response limits and timeouts without a real socket', async () => {
  const oversized = createHttpsExchange({ request: (options, callback) => {
    const request = new EventEmitter();
    request.end = () => {
      const response = new Readable({ read() {} });
      response.statusCode = 200;
      response.headers = {};
      response.complete = true;
      callback(response);
      response.push(Buffer.alloc(11));
      response.push(null);
    };
    request.destroy = () => {};
    return request;
  } });
  await assert.rejects(oversized({ url: 'https://api.example.test/v1', hostname: 'api.example.test', servername: 'api.example.test', address: '93.184.216.34', family: 4, maxBytes: 10, timeoutMs: 100 }), (error) => error.code === 'RESPONSE_TOO_LARGE');
  const timeout = createHttpsExchange({ request: () => {
    const request = new EventEmitter();
    request.end = () => {};
    request.destroy = () => {};
    return request;
  } });
  await assert.rejects(timeout({ url: 'https://api.example.test/v1', hostname: 'api.example.test', servername: 'api.example.test', address: '93.184.216.34', family: 4, timeoutMs: 20 }), (error) => error.code === 'HTTP_TIMEOUT');
});
