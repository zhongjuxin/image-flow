import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { FlowError, asFlowError, fail } from '../errors.mjs';
import { inspectPng } from '../png.mjs';

function hostAllowed(hostname, allowedHosts) {
  return Array.isArray(allowedHosts) && allowedHosts.some((candidate) => String(candidate).toLowerCase() === hostname.toLowerCase());
}

function unsafeIpv4(value) {
  const parts = value.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b, c] = parts;
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 0 && c === 0) || (a === 192 && b === 0 && c === 2) ||
    (a === 192 && b === 88 && c === 99) || (a === 192 && b === 168) || (a === 198 && b >= 18 && b <= 19) ||
    (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
}

function unsafeIpv6(value) {
  let host;
  try { host = new URL(`https://[${value}]/`).hostname.slice(1, -1); } catch { return true; }
  return !/^[23][0-9a-f]{3}:/.test(host) || /^200[12]:/.test(host) || host.startsWith('3fff:');
}

function unsafeAddress(address, family = isIP(address)) {
  if (isIP(address) !== family) return true;
  if (family === 4) return unsafeIpv4(address);
  if (family === 6) return unsafeIpv6(address);
  return true;
}

export async function resolvePublicTarget(input, { allowedHosts = [], lookup = dnsLookup, timeoutMs = 30000 } = {}) {
  let url;
  try { url = new URL(input); } catch { fail('INVALID_DOWNLOAD_URL'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !hostAllowed(url.hostname, allowedHosts)) fail('URL_NOT_ALLOWED');
  if (isIP(url.hostname)) fail('UNSAFE_ADDRESS');
  let answers;
  let timer;
  try {
    answers = await Promise.race([
      lookup(url.hostname, { all: true, verbatim: true }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new FlowError('DNS_TIMEOUT')), timeoutMs); })
    ]);
  } catch (error) {
    if (error instanceof FlowError) throw error;
    fail('DNS_LOOKUP_FAILED');
  } finally {
    clearTimeout(timer);
  }
  if (!Array.isArray(answers) || !answers.length || answers.some((answer) => unsafeAddress(answer.address, answer.family))) fail('UNSAFE_ADDRESS');
  return { url, hostname: url.hostname, address: answers[0].address, family: answers[0].family };
}

export function createHttpsExchange({ request = httpsRequest } = {}) {
  return ({ url, address = null, family = 4, hostname, servername, headers = {}, method = 'GET', body = null, maxBytes = 10 * 1024 * 1024, timeoutMs = 30000 }) => new Promise((resolve, reject) => {
    let req;
    let response;
    let finished = false;
    const controller = new AbortController();
    const finish = (code, value) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (code) reject(code instanceof Error ? code : new FlowError(code));
      else resolve(value);
    };
    const stop = (code) => {
      finish(code);
      controller.abort();
      response?.destroy();
      req?.destroy();
    };
    const timer = setTimeout(() => stop('HTTP_TIMEOUT'), timeoutMs);
    try {
      const target = new URL(url);
      if (target.protocol !== 'https:' || target.hostname !== hostname || servername !== hostname || (address && unsafeAddress(address, family))) return finish('UNSAFE_TARGET');
      const lookup = (_host, options, callback) => options?.all ? callback(null, [{ address, family }]) : callback(null, address, family);
      req = request({ protocol: 'https:', hostname, port: 443, path: `${target.pathname}${target.search}`, method, headers, servername, rejectUnauthorized: true, agent: false, signal: controller.signal, ...(address ? { lookup } : {}) }, (incoming) => {
        response = incoming;
        const chunks = [];
        let length = 0;
        incoming.on('error', () => finish('HTTP_RESPONSE_FAILED'));
        incoming.on('aborted', () => finish('HTTP_RESPONSE_FAILED'));
        incoming.on('close', () => { if (!incoming.complete && !finished) finish('HTTP_RESPONSE_FAILED'); });
        if (Number(incoming.headers['content-length'] ?? 0) > maxBytes) return stop('RESPONSE_TOO_LARGE');
        incoming.on('data', (chunk) => {
          if (finished) return;
          length += chunk.length;
          if (length > maxBytes) return stop('RESPONSE_TOO_LARGE');
          chunks.push(chunk);
        });
        incoming.on('end', () => finish(null, { status: incoming.statusCode, headers: incoming.headers, bytes: Buffer.concat(chunks) }));
      });
      req.on('error', () => finish(controller.signal.aborted ? 'HTTP_TIMEOUT' : 'HTTP_REQUEST_FAILED'));
      req.end(body);
    } catch {
      finish('HTTP_REQUEST_FAILED');
    }
  });
}

export function retryAfterMs(value, now = Date.now()) {
  if (typeof value !== 'string' || value.length > 100) return null;
  const text = value.trim();
  const delay = /^\d+(?:\.\d+)?$/.test(text) ? Math.ceil(Number(text) * 1000) : Date.parse(text) - now;
  return Number.isFinite(delay) && delay >= 0 && delay <= 86400000 ? delay : null;
}

export class SecureHttpsTransport {
  constructor({ allowedHosts = [], downloadAllowedHosts = allowedHosts, lookup = dnsLookup, exchange = createHttpsExchange(), maxBytes = 15 * 1024 * 1024, maxRedirects = 3, timeoutMs = 300000, maxImageBytes = 10 * 1024 * 1024, maxImagePixels = 25_000_000 } = {}) {
    if (typeof exchange !== 'function' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 10 || timeoutMs > 600000) fail('INVALID_TRANSPORT');
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || !Number.isSafeInteger(maxRedirects) || maxRedirects < 0 || maxRedirects > 5) fail('INVALID_TRANSPORT');
    this.allowedHosts = allowedHosts;
    this.downloadAllowedHosts = downloadAllowedHosts;
    this.lookup = lookup;
    this.exchange = exchange;
    this.maxBytes = maxBytes;
    this.maxRedirects = maxRedirects;
    this.timeoutMs = timeoutMs;
    this.maxImageBytes = maxImageBytes;
    this.maxImagePixels = maxImagePixels;
  }

  async post(input, { body, contentType, apiKey, timeoutMs = this.timeoutMs, maxBytes = this.maxBytes }) {
    if (!Buffer.isBuffer(body) || body.length > 100 * 1024 * 1024 || typeof contentType !== 'string' || /[\r\n]/.test(contentType) || typeof apiKey !== 'string' || !apiKey || /[\r\n]/.test(apiKey)) fail('INVALID_SUBMIT_REQUEST');
    let target;
    try {
      target = await resolvePublicTarget(input, { allowedHosts: this.allowedHosts, lookup: this.lookup, timeoutMs });
    } catch (error) {
      const wrapped = asFlowError(error, 'URL_NOT_ALLOWED');
      wrapped.acceptance = 'not_sent';
      wrapped.requestSent = false;
      throw wrapped;
    }
    try {
      const response = await this.exchange({ url: target.url.href, hostname: target.hostname, servername: target.hostname, address: target.address, family: target.family, method: 'POST', body, headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json', 'user-agent': 'image-flow-plugin/0.1.0', 'content-type': contentType, 'content-length': String(body.length) }, maxBytes, timeoutMs });
      if (!Buffer.isBuffer(response.bytes) || response.bytes.length > maxBytes) fail('RESPONSE_TOO_LARGE');
      if (response.status >= 300 && response.status < 400) fail('SUBMIT_REDIRECT_BLOCKED');
      return response;
    } catch (error) {
      const wrapped = asFlowError(error, 'HTTP_REQUEST_FAILED');
      wrapped.acceptance = 'unknown';
      wrapped.requestSent = true;
      throw wrapped;
    }
  }

  async download(input) {
    let current = input;
    for (let redirects = 0; redirects <= this.maxRedirects; redirects++) {
      const target = await resolvePublicTarget(current, { allowedHosts: this.downloadAllowedHosts, lookup: this.lookup, timeoutMs: this.timeoutMs });
      const response = await this.exchange({ url: target.url.href, address: target.address, hostname: target.hostname, servername: target.hostname, family: target.family, headers: {}, maxBytes: this.maxImageBytes, timeoutMs: this.timeoutMs });
      const status = Number(response?.status);
      if (status >= 300 && status < 400 && response?.headers?.location) {
        if (redirects === this.maxRedirects) fail('REDIRECT_LIMIT');
        current = new URL(response.headers.location, target.url).href;
        continue;
      }
      if (status !== 200) fail(`DOWNLOAD_HTTP_${Number.isInteger(status) ? status : 'INVALID'}`);
      const bytes = Buffer.isBuffer(response.bytes) ? response.bytes : Buffer.from(response.bytes ?? '');
      if (bytes.length > this.maxImageBytes) fail('RESPONSE_TOO_LARGE');
      const contentType = String(response.headers?.['content-type'] ?? '').split(';', 1)[0].toLowerCase();
      if (contentType && contentType !== 'image/png') fail('INVALID_IMAGE_TYPE');
      inspectPng(bytes, { maxImageBytes: this.maxImageBytes, maxImagePixels: this.maxImagePixels });
      return bytes;
    }
    fail('REDIRECT_LIMIT');
  }
}
