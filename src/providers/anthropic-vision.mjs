import { FlowError, fail } from '../errors.mjs';
import { retryAfterMs } from './transport.mjs';
import { validateMessages, validUsage } from './vision.mjs';
import { splitImageDataUrl } from '../source-image.mjs';

const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const USAGE_FIELDS = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens'];

function httpError(code, status, headers) {
  const error = new FlowError(code);
  error.httpStatus = status;
  error.retryAfterMs = retryAfterMs(headers?.['retry-after']);
  return error;
}

function requestContent(content) {
  if (typeof content === 'string') return content;
  return content.map((part) => {
    if (part.type === 'text') return { type: 'text', text: part.text };
    const { mediaType, data } = splitImageDataUrl(part.image_url.url);
    return { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
  });
}

function anthropicMessages(messages) {
  const system = [];
  const converted = [];
  for (const message of messages) {
    if (message.role === 'system') {
      if (typeof message.content !== 'string') fail('INVALID_VISION_MESSAGE', 'System images are not supported by the review provider');
      system.push(message.content);
    } else {
      converted.push({ role: 'user', content: requestContent(message.content) });
    }
  }
  return { system: system.join('\n\n'), messages: converted };
}

function responseError(code, response, parsed = null) {
  const knownTypes = ['text', 'thinking', 'tool_use', 'server_tool_use', 'web_search_tool_result'];
  const contentTypes = Array.isArray(parsed?.content) ? [...new Set(parsed.content.map((part) => knownTypes.includes(part?.type) ? part.type : 'unknown'))].join(',') : 'none';
  const knownStops = ['end_turn', 'stop_sequence', 'max_tokens', 'refusal', 'tool_use', 'pause_turn'];
  const stopReason = knownStops.includes(parsed?.stop_reason) ? parsed.stop_reason : parsed?.stop_reason == null ? 'missing' : 'unknown';
  const error = new FlowError(code, `${code} (stop_reason=${stopReason}; content_types=${contentTypes})`);
  error.httpStatus = response.status;
  return error;
}

function usageTokens(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object' || Array.isArray(value)) fail('INVALID_VISION_USAGE');
  const usage = {};
  for (const field of USAGE_FIELDS) {
    const item = value[field];
    if (item === undefined) continue;
    if (!Number.isSafeInteger(item) || item < 0) fail('INVALID_VISION_USAGE');
    usage[field] = item;
  }
  if (!validUsage(usage)) fail('INVALID_VISION_USAGE');
  return usage;
}

export function createAnthropicVisionClient({ baseUrl, model, apiKey, transport, timeoutMs = 120000, maxResponseBytes = 1024 * 1024 }) {
  let url;
  try { url = new URL(baseUrl); } catch { fail('INVALID_API_BASE'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash || !MODEL_PATTERN.test(model) || typeof transport?.post !== 'function') fail('INVALID_API_BASE');
  const endpoint = `${url.href.replace(/\/+$/, '')}/v1/messages`;
  return {
    async complete({ messages, maxTokens = 4096, model: requestedModel = model, onResponse = () => {} }) {
      if (requestedModel !== model) fail('VISION_MODEL_CONFLICT');
      if (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > 32768) fail('INVALID_MAX_TOKENS');
      validateMessages(messages);
      const converted = anthropicMessages(messages);
      const body = Buffer.from(JSON.stringify({ model, max_tokens: maxTokens, temperature: 0, thinking: { type: 'disabled' }, ...converted }));
      if (body.length > 100 * 1024 * 1024) fail('VISION_PAYLOAD_TOO_LARGE');
      const response = await transport.post(endpoint, { body, contentType: 'application/json', apiKey, timeoutMs, maxBytes: maxResponseBytes });
      if (response.status === 401 || response.status === 403) throw httpError('AUTHENTICATION_REJECTED', response.status, response.headers);
      if (response.status === 429) throw httpError('RATE_LIMITED', response.status, response.headers);
      if (response.status !== 200) throw httpError('VISION_HTTP_FAILED', response.status, response.headers);
      if (!/^application\/json(?:;|$)/i.test(response.headers?.['content-type'] ?? '')) fail('INVALID_RESPONSE_TYPE');
      if (!Buffer.isBuffer(response.bytes) || response.bytes.length > maxResponseBytes) fail('RESPONSE_TOO_LARGE');
      let parsed;
      try { parsed = JSON.parse(response.bytes.toString('utf8')); } catch { throw responseError('INVALID_RESPONSE', response); }
      if (parsed?.stop_reason === 'max_tokens') throw responseError('TRUNCATED_VISION_RESPONSE', response, parsed);
      if (!['end_turn', 'stop_sequence'].includes(parsed?.stop_reason)) throw responseError('INVALID_RESPONSE', response, parsed);
      if (!Array.isArray(parsed.content) || !parsed.content.length || parsed.content.some((part) => !['text', 'thinking'].includes(part?.type))) throw responseError('INVALID_RESPONSE', response, parsed);
      const textParts = parsed.content.filter((part) => part.type === 'text');
      if (!textParts.length || textParts.some((part) => typeof part.text !== 'string')) throw responseError('INVALID_RESPONSE', response, parsed);
      const content = textParts.map((part) => part.text).join('');
      if (!content.trim()) throw responseError('INVALID_RESPONSE', response, parsed);
      const usage = usageTokens(parsed.usage);
      onResponse({ usage, httpStatus: response.status, model });
      return content;
    }
  };
}
