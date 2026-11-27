import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FlowError, fail } from './errors.mjs';

const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const HOST_PATTERN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const ENVIRONMENT_WHITELIST = ['SystemRoot', 'PATH', 'PATHEXT', 'TEMP', 'TMP', 'LOCALAPPDATA', 'IMAGE_API_KEY', 'VISION_API_KEY', 'REVIEW_API_KEY', 'IMAGE_FLOW_CONFIG', 'IMAGE_FLOW_ALLOW_FAKE', 'IMAGE_FLOW_FAKE_DELAY_MS', 'IMAGE_FLOW_PLANNING_CONCURRENCY', 'IMAGE_FLOW_GENERATION_CONCURRENCY', 'IMAGE_FLOW_REVIEW_CONCURRENCY'];

function knownKeys(value, allowed, location) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('INVALID_CONFIG', `${location} must be an object`);
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail('INVALID_CONFIG', `${location}.${key} is not supported`);
  }
}

function integer(value, minimum, maximum, code = 'INVALID_CONFIG') {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) fail(code);
  return value;
}

function boolean(value, code = 'INVALID_CONFIG') {
  if (typeof value !== 'boolean') fail(code);
  return value;
}

function hosts(value, field) {
  if (!Array.isArray(value) || !value.length) fail('INVALID_API_BASE', `${field} must not be empty`);
  const normalized = value.map((host) => {
    if (typeof host !== 'string' || !HOST_PATTERN.test(host)) fail('INVALID_API_BASE', `${field} contains an invalid host`);
    return host.toLowerCase();
  });
  if (new Set(normalized).size !== normalized.length) fail('INVALID_API_BASE', `${field} contains duplicates`);
  return normalized;
}

function provider(value) {
  knownKeys(value, ['mode', 'baseUrl', 'allowedHosts', 'downloadAllowedHosts', 'imageModel', 'visionModel'], 'provider');
  if (!['https', 'fake'].includes(value.mode)) fail('INVALID_PROVIDER_MODE');
  if (!MODEL_PATTERN.test(value.imageModel) || !MODEL_PATTERN.test(value.visionModel)) fail('INVALID_MODEL');
  const allowedHosts = hosts(value.allowedHosts, 'allowedHosts');
  const downloadAllowedHosts = hosts(value.downloadAllowedHosts, 'downloadAllowedHosts');
  let url;
  try { url = new URL(value.baseUrl); } catch { fail('INVALID_API_BASE'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash || !allowedHosts.includes(url.hostname.toLowerCase())) fail('INVALID_API_BASE');
  return { ...value, baseUrl: url.href.replace(/\/+$/, ''), allowedHosts, downloadAllowedHosts };
}

function reviewProvider(value) {
  knownKeys(value, ['apiFormat', 'baseUrl', 'allowedHosts', 'model'], 'reviewProvider');
  if (value.apiFormat !== 'anthropic-messages') fail('INVALID_REVIEW_PROVIDER');
  if (!MODEL_PATTERN.test(value.model)) fail('INVALID_MODEL');
  const allowedHosts = hosts(value.allowedHosts, 'reviewProvider.allowedHosts');
  let url;
  try { url = new URL(value.baseUrl); } catch { fail('INVALID_API_BASE'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash || !allowedHosts.includes(url.hostname.toLowerCase())) fail('INVALID_API_BASE');
  return { ...value, baseUrl: url.href.replace(/\/+$/, ''), allowedHosts };
}

function expandRuntimeDir(value, env) {
  if (typeof value !== 'string' || !value) fail('INVALID_RUNTIME_DIR');
  let expanded = value;
  if (value.startsWith('%LOCALAPPDATA%')) {
    if (!env.LOCALAPPDATA) fail('LOCALAPPDATA_REQUIRED');
    expanded = path.join(env.LOCALAPPDATA, value.slice('%LOCALAPPDATA%'.length).replace(/^[\\/]/, ''));
  }
  if (expanded.includes('%LOCALAPPDATA%') || !path.isAbsolute(expanded)) fail('INVALID_RUNTIME_DIR');
  return path.resolve(expanded);
}

export function validateConfig(value, env = process.env) {
  knownKeys(value, ['schemaVersion', 'provider', 'reviewProvider', 'planning', 'generation', 'review', 'transport', 'runtime'], 'config');
  if (value.schemaVersion !== '1.0') fail('INVALID_CONFIG_VERSION');
  knownKeys(value.planning, ['imageDetail', 'maxRetries', 'temperature', 'concurrency', 'maxTokens', 'maxTargetsPerSource', 'maxVariantsPerTarget', 'requestTimeoutMs'], 'planning');
  knownKeys(value.generation, ['size', 'quality', 'outputFormat', 'moderation', 'maxRetries', 'retryUnknown', 'concurrency', 'requestTimeoutMs', 'downloadRetries', 'downloadTimeoutMs'], 'generation');
  knownKeys(value.review, ['imageDetail', 'groupBy', 'temperature', 'concurrency', 'maxConsecutiveTechnicalFailures', 'maxTokens', 'requestTimeoutMs'], 'review');
  knownKeys(value.transport, ['maxRedirects', 'maxVisionResponseBytes', 'maxImageResponseBytes', 'maxImageBytes', 'maxImagePixels'], 'transport');
  knownKeys(value.runtime, ['runtimeDir', 'cleanupTemporaryImagesOnSuccess', 'workerHeartbeatMs', 'workerLeaseMs'], 'runtime');

  if (value.planning.imageDetail !== 'high' || value.review.imageDetail !== 'auto' || value.review.groupBy !== 'target') fail('INVALID_IMAGE_DETAIL_CONTRACT');
  if (value.planning.temperature !== 0 || value.review.temperature !== 0) fail('INVALID_TEMPERATURE_CONTRACT');
  if (value.planning.maxRetries !== 5 || value.generation.maxRetries !== 5 || value.generation.downloadRetries !== 5) fail('INVALID_RETRY_CONTRACT');
  integer(value.generation.concurrency, 0, 64, 'INVALID_CONCURRENCY_CONTRACT');
  integer(value.review.concurrency, 0, 64, 'INVALID_CONCURRENCY_CONTRACT');
  integer(value.review.maxConsecutiveTechnicalFailures, 0, 10);
  if (value.generation.size !== 'auto' || value.generation.quality !== 'auto' || value.generation.outputFormat !== 'png' || value.generation.moderation !== 'auto' || value.generation.retryUnknown !== true) fail('INVALID_GENERATION_CONTRACT');
  integer(value.planning.concurrency, 1, 64, 'INVALID_CONCURRENCY_CONTRACT');
  integer(value.planning.maxTokens, 1, 32768);
  integer(value.review.maxTokens, 1, 4096);
  integer(value.planning.maxTargetsPerSource, 1, 1000);
  integer(value.planning.maxVariantsPerTarget, 1, 1000);
  for (const section of [value.planning, value.review]) integer(section.requestTimeoutMs, 1000, 600000);
  integer(value.generation.requestTimeoutMs, 1000, 600000);
  integer(value.generation.downloadTimeoutMs, 1000, 600000);
  integer(value.transport.maxRedirects, 0, 5);
  for (const key of ['maxVisionResponseBytes', 'maxImageResponseBytes', 'maxImageBytes', 'maxImagePixels']) integer(value.transport[key], 1, 100_000_000);
  boolean(value.runtime.cleanupTemporaryImagesOnSuccess);
  integer(value.runtime.workerHeartbeatMs, 100, 60000);
  integer(value.runtime.workerLeaseMs, 1000, 300000);
  if (value.runtime.workerLeaseMs <= value.runtime.workerHeartbeatMs * 2) fail('INVALID_WORKER_LEASE');

  return {
    ...value,
    provider: provider(value.provider),
    reviewProvider: reviewProvider(value.reviewProvider),
    runtime: { ...value.runtime, runtimeDir: expandRuntimeDir(value.runtime.runtimeDir, env) }
  };
}

function applyConcurrencyOverrides(value, env) {
  const read = (name, current) => {
    if (env[name] === undefined) return current;
    if (typeof env[name] !== 'string' || !env[name].trim()) fail('INVALID_CONCURRENCY_CONTRACT');
    return integer(Number(env[name]), 0, 64, 'INVALID_CONCURRENCY_CONTRACT');
  };
  return {
    ...value,
    planning: { ...value.planning, concurrency: read('IMAGE_FLOW_PLANNING_CONCURRENCY', value.planning.concurrency) },
    generation: { ...value.generation, concurrency: read('IMAGE_FLOW_GENERATION_CONCURRENCY', value.generation.concurrency) },
    review: { ...value.review, concurrency: read('IMAGE_FLOW_REVIEW_CONCURRENCY', value.review.concurrency) }
  };
}

export async function loadConfig(configPath = process.env.IMAGE_FLOW_CONFIG, env = process.env) {
  const resolvedPath = configPath ? path.resolve(configPath) : fileURLToPath(new URL('../config/default.json', import.meta.url));
  let parsed;
  try { parsed = JSON.parse(await readFile(resolvedPath, 'utf8')); }
  catch (error) {
    if (error instanceof FlowError) throw error;
    fail('CONFIG_LOAD_FAILED', 'Unable to load plugin configuration');
  }
  const config = applyConcurrencyOverrides(validateConfig(parsed, env), env);
  if (config.provider.mode === 'fake' && env.IMAGE_FLOW_ALLOW_FAKE !== '1') fail('FAKE_MODE_DISABLED', 'Fake provider requires IMAGE_FLOW_ALLOW_FAKE=1');
  return { ...config, configPath: resolvedPath };
}

export function assertApiKeys(env = process.env, mode = 'https') {
  const result = {
    imageKeyPresent: typeof env.IMAGE_API_KEY === 'string' && env.IMAGE_API_KEY.length > 0,
    visionKeyPresent: typeof env.VISION_API_KEY === 'string' && env.VISION_API_KEY.length > 0,
    reviewKeyPresent: typeof env.REVIEW_API_KEY === 'string' && env.REVIEW_API_KEY.length > 0
  };
  if (mode === 'fake') return { imageKeyPresent: false, visionKeyPresent: false, reviewKeyPresent: false };
  if (!result.imageKeyPresent || !result.visionKeyPresent || !result.reviewKeyPresent || [env.IMAGE_API_KEY, env.VISION_API_KEY, env.REVIEW_API_KEY].some((key) => /[\r\n]/.test(key))) {
    fail('API_KEY_REQUIRED', 'IMAGE_API_KEY, VISION_API_KEY and REVIEW_API_KEY must be provided through the process environment');
  }
  return result;
}

export function filterEnvironment(env = process.env) {
  const filtered = {};
  for (const name of ENVIRONMENT_WHITELIST) {
    const actualKey = Object.keys(env).find((key) => key.toLowerCase() === name.toLowerCase());
    if (actualKey && typeof env[actualKey] === 'string') filtered[name] = env[actualKey];
  }
  return filtered;
}
