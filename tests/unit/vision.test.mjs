import test from 'node:test';
import assert from 'node:assert/strict';
import { createVisionClient } from '../../src/providers/vision.mjs';
import { makePng } from '../helpers/png-fixture.mjs';

function responseWith(content, extra = {}) {
  return {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    bytes: Buffer.from(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content } }], usage: { input_tokens: 10, output_tokens: 2 }, ...extra }))
  };
}

function image(detail = 'auto') {
  return { type: 'image_url', image_url: { url: `data:image/png;base64,${makePng().toString('base64')}`, detail } };
}

test('createVisionClient sends a single-round temperature-zero request and returns content', async () => {
  let requestBody;
  let metadata;
  const client = createVisionClient({ baseUrl: 'https://api.example.test/v1', model: 'vision-model', apiKey: 'test-key', transport: { post: async (url, options) => {
    assert.equal(url, 'https://api.example.test/v1/chat/completions');
    requestBody = JSON.parse(options.body.toString('utf8'));
    return responseWith('{"results":[]}');
  } } });
  const messages = [{ role: 'system', content: 'rules' }, { role: 'user', content: [{ type: 'text', text: 'review' }, image('high'), image('auto'), image('auto'), image('auto')] }];
  const content = await client.complete({ messages, maxTokens: 600, onResponse: (value) => { metadata = value; } });
  assert.equal(content, '{"results":[]}');
  assert.equal(requestBody.model, 'vision-model');
  assert.equal(requestBody.temperature, 0);
  assert.equal(requestBody.stream, false);
  assert.equal(requestBody.max_tokens, 600);
  assert.equal(requestBody.messages[1].content.filter((part) => part.type === 'image_url').length, 4);
  assert.deepEqual(metadata.usage, { input_tokens: 10, output_tokens: 2 });
});

test('createVisionClient rejects truncated, malformed and wrong-type responses', async () => {
  const cases = [
    { response: { status: 200, headers: { 'content-type': 'text/plain' }, bytes: Buffer.from('{}') }, code: 'INVALID_RESPONSE_TYPE' },
    { response: { status: 200, headers: { 'content-type': 'application/json' }, bytes: Buffer.from('{bad') }, code: 'INVALID_RESPONSE' },
    { response: responseWith('{"x":1}', { choices: [{ finish_reason: 'length', message: { content: '{"x":1}' } }] }), code: 'TRUNCATED_VISION_RESPONSE' },
    { response: responseWith(''), code: 'INVALID_RESPONSE' }
  ];
  for (const item of cases) {
    const client = createVisionClient({ baseUrl: 'https://api.example.test/v1', model: 'vision-model', apiKey: 'key', transport: { post: async () => item.response } });
    await assert.rejects(client.complete({ messages: [{ role: 'user', content: 'json' }] }), (error) => error.code === item.code);
  }
});

test('createVisionClient exposes safe HTTP errors and Retry-After', async () => {
  const client = createVisionClient({ baseUrl: 'https://api.example.test/v1', model: 'vision-model', apiKey: 'key', transport: { post: async () => ({ status: 429, headers: { 'content-type': 'application/json', 'retry-after': '3' }, bytes: Buffer.from('{}') }) } });
  await assert.rejects(client.complete({ messages: [{ role: 'user', content: 'json' }] }), (error) => {
    assert.equal(error.code, 'RATE_LIMITED');
    assert.equal(error.httpStatus, 429);
    assert.equal(error.retryAfterMs, 3000);
    assert.ok(!JSON.stringify(error).includes('test-key'));
    return true;
  });
});
