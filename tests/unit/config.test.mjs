import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateConfig, loadConfig, assertApiKeys, filterEnvironment } from '../../src/config.mjs';
import { FlowError, safeError } from '../../src/errors.mjs';

function validConfig() {
  return {
    schemaVersion: '1.0',
    provider: {
      mode: 'https',
      baseUrl: 'https://api.example.test/v1',
      allowedHosts: ['api.example.test'],
      downloadAllowedHosts: ['cdn.example.test'],
      imageModel: 'image-model-1',
      visionModel: 'vision-model-1'
    },
    reviewProvider: {
      apiFormat: 'anthropic-messages',
      baseUrl: 'https://api.deepseek.com/anthropic',
      allowedHosts: ['api.deepseek.com'],
      model: 'deepseek-flash'
    },
    planning: { imageDetail: 'high', maxRetries: 5, temperature: 0, concurrency: 4, maxTokens: 16384, maxTargetsPerSource: 5, maxVariantsPerTarget: 10, requestTimeoutMs: 120000 },
    generation: { size: 'auto', quality: 'auto', outputFormat: 'png', moderation: 'auto', maxRetries: 5, retryUnknown: true, concurrency: 0, requestTimeoutMs: 300000, downloadRetries: 5, downloadTimeoutMs: 300000 },
    review: { imageDetail: 'auto', groupBy: 'target', temperature: 0, concurrency: 0, maxConsecutiveTechnicalFailures: 3, maxTokens: 4096, requestTimeoutMs: 120000 },
    transport: { maxRedirects: 3, maxVisionResponseBytes: 1048576, maxImageResponseBytes: 15728640, maxImageBytes: 10485760, maxImagePixels: 25000000 },
    runtime: { runtimeDir: '%LOCALAPPDATA%\\Image-plugins-family\\runtime', cleanupTemporaryImagesOnSuccess: true, workerHeartbeatMs: 5000, workerLeaseMs: 30000 }
  };
}

const env = { LOCALAPPDATA: 'F:\\LocalAppData' };

test('validateConfig expands only the runtime root and preserves fixed contracts', () => {
  const config = validateConfig(validConfig(), env);
  assert.equal(config.runtime.runtimeDir, path.resolve(env.LOCALAPPDATA, 'Image-plugins-family', 'runtime'));
  assert.equal(config.planning.maxRetries, 5);
  assert.equal(config.planning.concurrency, 4);
  assert.equal(config.planning.maxTokens, 16384);
  assert.equal(config.planning.maxTargetsPerSource, 5);
  assert.equal(config.planning.maxVariantsPerTarget, 10);
  assert.equal(config.generation.concurrency, 0);
  assert.equal(config.review.concurrency, 0);
  assert.equal(config.review.maxConsecutiveTechnicalFailures, 3);
  assert.equal(config.review.groupBy, 'target');
  assert.equal(config.reviewProvider.model, 'deepseek-flash');
  assert.equal(config.reviewProvider.baseUrl, 'https://api.deepseek.com/anthropic');
});

test('validateConfig rejects insecure provider URLs and hosts', () => {
  for (const mutate of [
    (config) => { config.provider.baseUrl = 'http://api.example.test/v1'; },
    (config) => { config.provider.baseUrl = 'https://other.example.test/v1'; },
    (config) => { config.provider.baseUrl = 'https://user:secret@api.example.test/v1'; },
    (config) => { config.provider.baseUrl = 'https://api.example.test:444/v1'; }
  ]) {
    const config = validConfig();
    mutate(config);
    assert.throws(() => validateConfig(config, env), (error) => error.code === 'INVALID_API_BASE');
  }
});

test('validateConfig rejects an insecure or unsupported review provider', () => {
  const badHost = validConfig();
  badHost.reviewProvider.baseUrl = 'https://other.example.test/anthropic';
  assert.throws(() => validateConfig(badHost, env), (error) => error.code === 'INVALID_API_BASE');
  const badProtocol = validConfig();
  badProtocol.reviewProvider.apiFormat = 'openai-chat';
  assert.throws(() => validateConfig(badProtocol, env), (error) => error.code === 'INVALID_REVIEW_PROVIDER');
  const badModel = validConfig();
  badModel.reviewProvider.model = 'bad model';
  assert.throws(() => validateConfig(badModel, env), (error) => error.code === 'INVALID_MODEL');
});

test('validateConfig rejects invalid models and retry changes', () => {
  const badModel = validConfig();
  badModel.provider.imageModel = 'bad model';
  assert.throws(() => validateConfig(badModel, env), (error) => error.code === 'INVALID_MODEL');
  const badRetries = validConfig();
  badRetries.planning.maxRetries = 4;
  assert.throws(() => validateConfig(badRetries, env), (error) => error.code === 'INVALID_RETRY_CONTRACT');
  const badConcurrency = validConfig();
  badConcurrency.generation.concurrency = 65;
  assert.throws(() => validateConfig(badConcurrency, env), (error) => error.code === 'INVALID_CONCURRENCY_CONTRACT');
});

test('validateConfig allows adjustable soft limits but separates planning and review output budgets', () => {
  const adjusted = validConfig();
  adjusted.planning.maxTargetsPerSource = 6;
  adjusted.planning.maxVariantsPerTarget = 12;
  assert.equal(validateConfig(adjusted, env).planning.maxVariantsPerTarget, 12);
  const excessivePlanning = validConfig();
  excessivePlanning.planning.maxTokens = 32769;
  assert.throws(() => validateConfig(excessivePlanning, env), (error) => error.code === 'INVALID_CONFIG');
  const excessiveReview = validConfig();
  excessiveReview.review.maxTokens = 4097;
  assert.throws(() => validateConfig(excessiveReview, env), (error) => error.code === 'INVALID_CONFIG');
});

test('validateConfig requires LOCALAPPDATA for the default runtime root', () => {
  assert.throws(() => validateConfig(validConfig(), {}), (error) => error.code === 'LOCALAPPDATA_REQUIRED');
});

test('assertApiKeys checks presence without exposing secret values', () => {
  const secrets = { IMAGE_API_KEY: 'image-secret-value', VISION_API_KEY: 'vision-secret-value', REVIEW_API_KEY: 'review-secret-value' };
  assert.deepEqual(assertApiKeys(secrets), { imageKeyPresent: true, visionKeyPresent: true, reviewKeyPresent: true });
  assert.throws(() => assertApiKeys({}), (error) => error.code === 'API_KEY_REQUIRED');
  assert.throws(() => assertApiKeys({ IMAGE_API_KEY: 'image', VISION_API_KEY: 'vision' }), (error) => error.code === 'API_KEY_REQUIRED');
  const filtered = filterEnvironment({ ...secrets, PATH: 'safe-path', UNRELATED_SECRET: 'do-not-copy' });
  assert.equal(filtered.PATH, 'safe-path');
  assert.equal(filtered.REVIEW_API_KEY, 'review-secret-value');
  assert.equal(filtered.UNRELATED_SECRET, undefined);
  const serialized = JSON.stringify(filtered);
  assert.ok(!serialized.includes('do-not-copy'));
});

test('loadConfig applies acceptance concurrency overrides without changing defaults', async () => {
  const configPath = fileURLToPath(new URL('../../config/fake.json', import.meta.url));
  const config = await loadConfig(configPath, {
    LOCALAPPDATA: env.LOCALAPPDATA,
    IMAGE_FLOW_ALLOW_FAKE: '1',
    IMAGE_FLOW_PLANNING_CONCURRENCY: '4',
    IMAGE_FLOW_GENERATION_CONCURRENCY: '4',
    IMAGE_FLOW_REVIEW_CONCURRENCY: '4'
  });
  assert.equal(config.planning.concurrency, 4);
  assert.equal(config.generation.concurrency, 4);
  assert.equal(config.review.concurrency, 4);
  assert.equal(config.runtime.runtimeDir, path.win32.normalize('G:/image-flow/生图记录/fake-batches'));
  const production = await loadConfig(fileURLToPath(new URL('../../config/default.json', import.meta.url)), {});
  assert.equal(production.runtime.runtimeDir, path.win32.normalize('G:/image-flow/生图记录/batches'));
});

test('fake mode does not require real keys and cannot silently become https', () => {
  const config = validConfig();
  config.provider.mode = 'fake';
  assert.deepEqual(assertApiKeys({}, config.provider.mode), { imageKeyPresent: false, visionKeyPresent: false, reviewKeyPresent: false });
  config.provider.mode = 'production';
  assert.throws(() => validateConfig(config, env), (error) => error.code === 'INVALID_PROVIDER_MODE');
});

test('safeError preserves structured safe errors but hides unknown internal messages', () => {
  const safe = new FlowError('OUTPUT_NAME_CONFLICT', 'Target already exists');
  assert.deepEqual(safeError(safe), { code: 'OUTPUT_NAME_CONFLICT', message: 'Target already exists' });
  const hidden = safeError(new Error('request failed with image-secret-value'));
  assert.equal(hidden.code, 'INTERNAL_ERROR');
  assert.ok(!JSON.stringify(hidden).includes('image-secret-value'));
});
