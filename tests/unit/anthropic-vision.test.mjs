import test from 'node:test';
import assert from 'node:assert/strict';
import { createAnthropicVisionClient } from '../../src/providers/anthropic-vision.mjs';
import { makePng } from '../helpers/png-fixture.mjs';

function responseWith(content, extra = {}) {
  return {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    bytes: Buffer.from(JSON.stringify({ content: [{ type: 'text', text: content }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 2 }, ...extra }))
  };
}

test('Anthropic vision client sends DeepSeek Messages system, text and PNG image blocks', async () => {
  const png = makePng();
  let endpoint;
  let request;
  let metadata;
  const client = createAnthropicVisionClient({
    baseUrl: 'https://api.deepseek.com/anthropic', model: 'deepseek-flash', apiKey: 'test-review-key',
    transport: { post: async (url, options) => {
      endpoint = url;
      request = { ...options, body: JSON.parse(options.body.toString('utf8')) };
      return responseWith('{"results":[]}', { usage: { input_tokens: 10, cache_read_input_tokens: 4, cache_creation_input_tokens: 0, output_tokens: 2, service_tier: 'standard' } });
    } }
  });
  const messages = [
    { role: 'system', content: 'review rules' },
    { role: 'user', content: [
      { type: 'text', text: 'metadata' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}`, detail: 'auto' } }
    ] }
  ];
  const content = await client.complete({ messages, maxTokens: 600, onResponse: (value) => { metadata = value; } });
  assert.equal(content, '{"results":[]}');
  assert.equal(endpoint, 'https://api.deepseek.com/anthropic/v1/messages');
  assert.equal(request.apiKey, 'test-review-key');
  assert.equal(request.body.model, 'deepseek-flash');
  assert.equal(request.body.max_tokens, 600);
  assert.equal(request.body.temperature, 0);
  assert.deepEqual(request.body.thinking, { type: 'disabled' });
  assert.equal(request.body.system, 'review rules');
  assert.equal(request.body.messages.length, 1);
  assert.equal(request.body.messages[0].role, 'user');
  assert.deepEqual(request.body.messages[0].content[0], { type: 'text', text: 'metadata' });
  assert.deepEqual(request.body.messages[0].content[1], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } });
  assert.equal(JSON.stringify(request.body).includes('image_url'), false);
  assert.equal(JSON.stringify(request.body).includes('detail'), false);
  assert.deepEqual(metadata.usage, { input_tokens: 10, cache_read_input_tokens: 4, cache_creation_input_tokens: 0, output_tokens: 2 });
});

test('Anthropic vision client ignores thinking blocks and extracts only final text', async () => {
  const client = createAnthropicVisionClient({
    baseUrl: 'https://api.deepseek.com/anthropic', model: 'deepseek-flash', apiKey: 'key',
    transport: { post: async () => responseWith('{"results":[]}', {
      content: [{ type: 'thinking', thinking: 'internal reasoning not returned' }, { type: 'text', text: '{"results":[]}' }]
    }) }
  });
  const content = await client.complete({ messages: [{ role: 'user', content: 'review' }] });
  assert.equal(content, '{"results":[]}');
  assert.ok(!content.includes('internal reasoning'));
});

test('Anthropic vision client rejects truncated, refused, tool and malformed responses', async () => {
  const cases = [
    { response: { status: 200, headers: { 'content-type': 'text/plain' }, bytes: Buffer.from('{}') }, code: 'INVALID_RESPONSE_TYPE' },
    { response: { status: 200, headers: { 'content-type': 'application/json' }, bytes: Buffer.from('{bad') }, code: 'INVALID_RESPONSE' },
    { response: responseWith('{"x":1}', { stop_reason: 'max_tokens' }), code: 'TRUNCATED_VISION_RESPONSE' },
    { response: responseWith('{"x":1}', { stop_reason: 'refusal' }), code: 'INVALID_RESPONSE' },
    { response: responseWith('{"x":1}', { content: [{ type: 'server_tool_use', name: 'web_search' }] }), code: 'INVALID_RESPONSE' }
  ];
  for (const item of cases) {
    const client = createAnthropicVisionClient({ baseUrl: 'https://api.deepseek.com/anthropic', model: 'deepseek-flash', apiKey: 'key', transport: { post: async () => item.response } });
    await assert.rejects(client.complete({ messages: [{ role: 'user', content: 'json' }] }), (error) => error.code === item.code);
  }
});

test('Anthropic response errors include safe structure diagnostics and HTTP status', async () => {
  const client = createAnthropicVisionClient({
    baseUrl: 'https://api.deepseek.com/anthropic', model: 'deepseek-flash', apiKey: 'secret-key',
    transport: { post: async () => responseWith('unused', { content: [{ type: 'server_tool_use', name: 'web_search' }] }) }
  });
  await assert.rejects(client.complete({ messages: [{ role: 'user', content: 'review' }] }), (error) => {
    assert.equal(error.code, 'INVALID_RESPONSE');
    assert.equal(error.httpStatus, 200);
    assert.match(error.message, /content_types=server_tool_use/);
    assert.ok(!error.message.includes('secret-key'));
    return true;
  });
});

test('Anthropic vision client exposes safe HTTP errors without credentials', async () => {
  const client = createAnthropicVisionClient({
    baseUrl: 'https://api.deepseek.com/anthropic', model: 'deepseek-flash', apiKey: 'secret-review-key',
    transport: { post: async () => ({ status: 429, headers: { 'content-type': 'application/json', 'retry-after': '3' }, bytes: Buffer.from('{}') }) }
  });
  await assert.rejects(client.complete({ messages: [{ role: 'user', content: 'json' }] }), (error) => {
    assert.equal(error.code, 'RATE_LIMITED');
    assert.equal(error.httpStatus, 429);
    assert.equal(error.retryAfterMs, 3000);
    assert.ok(!JSON.stringify(error).includes('secret-review-key'));
    return true;
  });
});
