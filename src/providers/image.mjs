import { setTimeout as delay } from 'node:timers/promises';
import { FlowError, asFlowError, fail } from '../errors.mjs';
import { inspectPng } from '../png.mjs';
import { inspectSourceImage } from '../source-image.mjs';
import { validUsage } from './vision.mjs';
import { retryAfterMs } from './transport.mjs';

const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

export function buildEditRequest({ baseUrl, model, instruction, source, size = 'auto', quality = 'auto', outputFormat = 'png', moderation = 'auto', maxImageBytes = 10 * 1024 * 1024, maxImagePixels = 25_000_000 }) {
  let url;
  try { url = new URL(baseUrl); } catch { fail('INVALID_API_BASE'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) fail('INVALID_API_BASE');
  if (!MODEL_PATTERN.test(model)) fail('INVALID_MODEL');
  if (typeof instruction !== 'string' || !instruction.trim() || instruction.length > 4000) fail('INVALID_INSTRUCTION');
  if (size !== 'auto' || quality !== 'auto' || outputFormat !== 'png' || moderation !== 'auto') fail('UNVERIFIED_PARAMETERS');
  const { mediaType } = inspectSourceImage(source, { maxImageBytes, maxImagePixels });
  const body = new FormData();
  body.append('model', model);
  body.append('prompt', instruction);
  body.append('image[]', new Blob([source], { type: mediaType }), mediaType === 'image/jpeg' ? 'input-1.jpg' : 'input-1.png');
  body.append('size', size);
  body.append('quality', quality);
  body.append('output_format', outputFormat);
  body.append('moderation', moderation);
  return { url: `${url.href.replace(/\/+$/, '')}/images/edits`, body };
}

export function parseImageResponse(value, { maxImageBytes = 10 * 1024 * 1024, maxImagePixels = 25_000_000 } = {}) {
  if (!value || !Array.isArray(value.data) || value.data.length !== 1) fail('INVALID_IMAGE_RESPONSE');
  const image = value.data[0];
  if (!image || typeof image !== 'object' || Array.isArray(image) || Object.hasOwn(image, 'b64_json') === Object.hasOwn(image, 'url')) fail('INVALID_IMAGE_RESPONSE');
  if (!validUsage(value.usage)) fail('INVALID_USAGE');
  const usage = value.usage ?? null;
  if (Object.hasOwn(image, 'b64_json')) {
    const encoded = image.b64_json;
    if (typeof encoded !== 'string' || !encoded.length || encoded.length % 4 || encoded.length > Math.ceil(maxImageBytes / 3) * 4) fail('INVALID_BASE64');
    const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
    for (let index = 0; index < encoded.length - padding; index++) {
      const code = encoded.charCodeAt(index);
      if (!(code >= 65 && code <= 90 || code >= 97 && code <= 122 || code >= 48 && code <= 57 || code === 43 || code === 47)) fail('INVALID_BASE64');
    }
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded) fail('INVALID_BASE64');
    inspectPng(bytes, { maxImageBytes, maxImagePixels });
    return { kind: 'base64', bytes, usage };
  }
  if (typeof image.url !== 'string' || image.url.length > 8192) fail('INVALID_IMAGE_URL');
  let url;
  try { url = new URL(image.url); } catch { fail('INVALID_IMAGE_URL'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) fail('UNSAFE_IMAGE_URL');
  return { kind: 'url', url: url.href, usage };
}

function submitHttpError(code, status, headers) {
  const error = new FlowError(code);
  error.httpStatus = status;
  error.retryAfterMs = retryAfterMs(headers?.['retry-after']);
  error.acceptance = 'failed';
  return error;
}

function retryableDownload(error) {
  return ['HTTP_TIMEOUT', 'HTTP_REQUEST_FAILED', 'HTTP_RESPONSE_FAILED', 'DNS_TIMEOUT', 'DNS_LOOKUP_FAILED', 'DOWNLOAD_HTTP_429'].includes(error.code) || /^DOWNLOAD_HTTP_5\d\d$/.test(error.code ?? '');
}

export function createImageProvider({ baseUrl, model, apiKey, transport, maxImageBytes = 10 * 1024 * 1024, maxImagePixels = 25_000_000, maxImageResponseBytes = 15 * 1024 * 1024, timeoutMs = 300000, downloadRetries = 5, sleep = (ms) => delay(ms) }) {
  const limits = { maxImageBytes, maxImagePixels };
  return {
    async submit({ instruction, source }) {
      const request = buildEditRequest({ baseUrl, model, instruction, source, ...limits });
      const encoded = new Response(request.body);
      const body = Buffer.from(await encoded.arrayBuffer());
      let response;
      try {
        response = await transport.post(request.url, { body, contentType: encoded.headers.get('content-type'), apiKey, timeoutMs, maxBytes: maxImageResponseBytes });
      } catch (error) {
        if (error instanceof FlowError) throw error;
        const wrapped = new FlowError('SUBMIT_OUTCOME_UNKNOWN');
        wrapped.acceptance = 'unknown';
        throw wrapped;
      }
      if (response.status === 429) throw submitHttpError('RATE_LIMITED', response.status, response.headers);
      if (response.status !== 200) throw submitHttpError('SUBMIT_HTTP_FAILED', response.status, response.headers);
      try {
        if (!Buffer.isBuffer(response.bytes) || response.bytes.length > maxImageResponseBytes) fail('RESPONSE_TOO_LARGE');
        if (!/^application\/json(?:;|$)/i.test(response.headers?.['content-type'] ?? '')) fail('INVALID_RESPONSE_TYPE');
        const parsed = JSON.parse(response.bytes.toString('utf8'));
        return { ...parseImageResponse(parsed, limits), httpStatus: response.status };
      } catch (error) {
        const wrapped = asFlowError(error, 'INVALID_IMAGE_RESPONSE');
        wrapped.httpStatus = response.status;
        wrapped.acceptance = 'failed';
        throw wrapped;
      }
    },

    async download(result) {
      if (result.kind === 'base64') {
        inspectPng(result.bytes, limits);
        return result.bytes;
      }
      if (result.kind !== 'url') fail('INVALID_IMAGE_RESPONSE');
      for (let attempt = 1; attempt <= downloadRetries + 1; attempt++) {
        try {
          return await transport.download(result.url);
        } catch (error) {
          const wrapped = asFlowError(error, 'DOWNLOAD_FAILED');
          if (!retryableDownload(wrapped) || attempt > downloadRetries) {
            if (retryableDownload(wrapped)) {
              const exhausted = new FlowError('DOWNLOAD_FAILED', 'Image URL download did not recover');
              exhausted.lastErrorCode = wrapped.code;
              throw exhausted;
            }
            throw wrapped;
          }
          await sleep(1000 * (2 ** (attempt - 1)));
        }
      }
      fail('DOWNLOAD_FAILED');
    }
  };
}
