import { FlowError, fail } from '../errors.mjs';
import { retryAfterMs } from './transport.mjs';
import { splitImageDataUrl } from '../source-image.mjs';

const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

export function validUsage(value, depth = 0) {
  if (value === null || value === undefined) return true;
  if (depth > 4 || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 30) return false;
  return Object.values(value).every((item) => typeof item === 'number' ? Number.isSafeInteger(item) && item >= 0 : typeof item === 'object' && validUsage(item, depth + 1));
}

export function validateMessages(messages) {
  if (!Array.isArray(messages) || !messages.length) fail('INVALID_VISION_MESSAGE');
  for (const message of messages) {
    if (!message || !['system', 'user'].includes(message.role)) fail('INVALID_VISION_MESSAGE');
    if (typeof message.content === 'string') {
      if (!message.content.trim() || message.content.length > 20000) fail('INVALID_VISION_MESSAGE');
      continue;
    }
    if (!Array.isArray(message.content) || !message.content.length) fail('INVALID_VISION_MESSAGE');
    for (const part of message.content) {
      if (part.type === 'text' && typeof part.text === 'string' && part.text.trim() && part.text.length <= 20000) continue;
      if (part.type !== 'image_url' || !splitImageDataUrl(part.image_url?.url) || !['high', 'auto'].includes(part.image_url.detail)) fail('INVALID_VISION_MESSAGE');
    }
  }
}

function httpError(code, status, headers) {
  const error = new FlowError(code);
  error.httpStatus = status;
  error.retryAfterMs = retryAfterMs(headers?.['retry-after']);
  return error;
}

export function createVisionClient({ baseUrl, model, apiKey, transport, timeoutMs = 120000, maxResponseBytes = 1024 * 1024 }) {
  let url;
  try { url = new URL(baseUrl); } catch { fail('INVALID_API_BASE'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash || !MODEL_PATTERN.test(model) || typeof transport?.post !== 'function') fail('INVALID_API_BASE');
  const endpoint = `${url.href.replace(/\/+$/, '')}/chat/completions`;
  return {
    async complete({ messages, maxTokens = 4096, model: requestedModel = model, onResponse = () => {} }) {
      if (requestedModel !== model) fail('VISION_MODEL_CONFLICT');
      if (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > 32768) fail('INVALID_MAX_TOKENS');
      validateMessages(messages);
      const body = Buffer.from(JSON.stringify({ model, messages, max_tokens: maxTokens, temperature: 0, stream: false }));
      if (body.length > 100 * 1024 * 1024) fail('VISION_PAYLOAD_TOO_LARGE');
      const response = await transport.post(endpoint, { body, contentType: 'application/json', apiKey, timeoutMs, maxBytes: maxResponseBytes });
      if (response.status === 401 || response.status === 403) throw httpError('AUTHENTICATION_REJECTED', response.status, response.headers);
      if (response.status === 429) throw httpError('RATE_LIMITED', response.status, response.headers);
      if (response.status !== 200) throw httpError('VISION_HTTP_FAILED', response.status, response.headers);
      if (!/^application\/json(?:;|$)/i.test(response.headers?.['content-type'] ?? '')) fail('INVALID_RESPONSE_TYPE');
      if (!Buffer.isBuffer(response.bytes) || response.bytes.length > maxResponseBytes) fail('RESPONSE_TOO_LARGE');
      let parsed;
      try { parsed = JSON.parse(response.bytes.toString('utf8')); } catch { fail('INVALID_RESPONSE'); }
      const choice = parsed?.choices?.[0];
      if (choice?.finish_reason && choice.finish_reason !== 'stop') fail('TRUNCATED_VISION_RESPONSE');
      const content = choice?.message?.content;
      if (typeof content !== 'string' || !content.trim()) fail('INVALID_RESPONSE');
      if (!validUsage(parsed.usage)) fail('INVALID_VISION_USAGE');
      onResponse({ usage: parsed.usage ?? null, httpStatus: response.status, model });
      return content;
    }
  };
}
