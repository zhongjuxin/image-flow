import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { loadConfig, assertApiKeys } from './config.mjs';
import { BatchState } from './state.mjs';
import { createRunner } from './runner.mjs';
import { createFakeProviders } from './providers/fake.mjs';
import { SecureHttpsTransport } from './providers/transport.mjs';
import { createVisionClient } from './providers/vision.mjs';
import { createAnthropicVisionClient } from './providers/anthropic-vision.mjs';
import { createImageProvider } from './providers/image.mjs';
import { errorCode, safeError } from './errors.mjs';
import { defectRulesHash } from './defect-rules.mjs';
import { buildReviewSystemPrompt } from './reviewer.mjs';

function sanitized(value, key = '') {
  if (/api.?key|authorization|base64|responseReference/i.test(key)) return '[redacted]';
  if (typeof value === 'string') {
    if (value.startsWith('data:image/') || /Bearer\s+\S+/i.test(value)) return '[redacted]';
    return value.length > 2000 ? `${value.slice(0, 2000)}…` : value;
  }
  if (Array.isArray(value)) return value.map((item) => sanitized(item));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([childKey, child]) => [childKey, sanitized(child, childKey)]));
  return value;
}

function parseArguments(args) {
  const [batchId, ...rest] = args;
  let configPath = null;
  let workerId = randomUUID();
  let scopeSourceKey = null;
  let scopeTargetId = null;
  for (let index = 0; index < rest.length; index++) {
    if (rest[index] === '--config') configPath = rest[++index];
    else if (rest[index] === '--worker-id') workerId = rest[++index];
    else if (rest[index] === '--scope-source-key') scopeSourceKey = rest[++index];
    else if (rest[index] === '--scope-target-id') scopeTargetId = rest[++index];
  }
  if (Boolean(scopeSourceKey) !== Boolean(scopeTargetId)) fail('INVALID_EXECUTION_SCOPE');
  return { batchId, configPath, workerId, executionScope: scopeSourceKey ? { sourceKey: scopeSourceKey, targetId: scopeTargetId } : null };
}

const { batchId, configPath, workerId, executionScope } = parseArguments(process.argv.slice(2));
const config = await loadConfig(configPath, process.env);
assertApiKeys(process.env, config.provider.mode);
const runtimeDir = path.join(config.runtime.runtimeDir, batchId);
const logPath = path.join(runtimeDir, 'logs.jsonl');
const writeLog = (level, value) => {
  const event = typeof value === 'object' && value !== null ? value : { event: 'worker', message: String(value) };
  appendFileSync(logPath, `${JSON.stringify({ timestamp: new Date().toISOString(), level, ...sanitized(event) })}\n`, 'utf8');
};
const logger = { info: (value) => writeLog('info', value), error: (value) => writeLog('error', value) };

let state;
let heartbeatTimer;
let acquired = false;
try {
  state = new BatchState(path.join(runtimeDir, 'state.sqlite'));
  acquired = state.acquireLease({ workerId, pid: process.pid, leaseMs: config.runtime.workerLeaseMs });
  if (acquired) {
    heartbeatTimer = setInterval(() => {
      if (!state.heartbeat({ workerId, pid: process.pid, leaseMs: config.runtime.workerLeaseMs })) state.requestStop();
    }, config.runtime.workerHeartbeatMs);
    heartbeatTimer.unref();
    const batch = state.getBatch();
    let visionClient;
    let reviewVisionClient;
    let imageProvider;
    if (config.provider.mode === 'fake') {
      ({ visionClient, imageProvider } = createFakeProviders());
      reviewVisionClient = visionClient;
      const fakeDelay = Number(process.env.IMAGE_FLOW_FAKE_DELAY_MS ?? 0);
      if (Number.isSafeInteger(fakeDelay) && fakeDelay > 0 && fakeDelay <= 10000) {
        const submit = imageProvider.submit;
        imageProvider.submit = async (input) => {
          await delay(fakeDelay);
          return submit(input);
        };
      }
    } else {
      const transport = new SecureHttpsTransport({
        allowedHosts: config.provider.allowedHosts,
        downloadAllowedHosts: config.provider.downloadAllowedHosts,
        maxBytes: config.transport.maxImageResponseBytes,
        maxRedirects: config.transport.maxRedirects,
        timeoutMs: config.generation.downloadTimeoutMs,
        maxImageBytes: config.transport.maxImageBytes,
        maxImagePixels: config.transport.maxImagePixels
      });
      visionClient = createVisionClient({ baseUrl: config.provider.baseUrl, model: config.provider.visionModel, apiKey: process.env.VISION_API_KEY, transport, timeoutMs: config.planning.requestTimeoutMs, maxResponseBytes: config.transport.maxVisionResponseBytes });
      const reviewTransport = new SecureHttpsTransport({
        allowedHosts: config.reviewProvider.allowedHosts,
        maxBytes: config.transport.maxVisionResponseBytes,
        maxRedirects: config.transport.maxRedirects,
        timeoutMs: config.review.requestTimeoutMs,
        maxImageBytes: config.transport.maxImageBytes,
        maxImagePixels: config.transport.maxImagePixels
      });
      reviewVisionClient = createAnthropicVisionClient({ baseUrl: config.reviewProvider.baseUrl, model: config.reviewProvider.model, apiKey: process.env.REVIEW_API_KEY, transport: reviewTransport, timeoutMs: config.review.requestTimeoutMs, maxResponseBytes: config.transport.maxVisionResponseBytes });
      imageProvider = createImageProvider({ baseUrl: config.provider.baseUrl, model: config.provider.imageModel, apiKey: process.env.IMAGE_API_KEY, transport, maxImageBytes: config.transport.maxImageBytes, maxImagePixels: config.transport.maxImagePixels, maxImageResponseBytes: config.transport.maxImageResponseBytes, timeoutMs: config.generation.requestTimeoutMs, downloadRetries: config.generation.downloadRetries });
    }
    const [planningSystemPrompt, reviewSystemPrompt] = await Promise.all([
      readFile(fileURLToPath(new URL('../prompts/planning-system.txt', import.meta.url)), 'utf8'),
      readFile(fileURLToPath(new URL('../prompts/review-system.txt', import.meta.url)), 'utf8')
    ]);
    const runner = createRunner({
      config, state, outputDir: batch.outputDir, runtimeDir, batchName: path.basename(batch.sourceDir), visionClient, reviewVisionClient, imageProvider,
      planningSystemPrompt, reviewSystemPrompt,
      reviewRulesVersion: createHash('sha256').update(buildReviewSystemPrompt(reviewSystemPrompt)).update(defectRulesHash()).update(JSON.stringify(config.reviewProvider)).digest('hex'), logger,
      executionScope
    });
    const result = await runner.run();
    logger.info({ event: 'worker_exit', status: result.status });
  }
} catch (error) {
  const code = errorCode(error);
  if (state && acquired) state.setBatchStatus('failed', code);
  logger.error({ event: 'worker_failed', error: safeError(error), code });
  process.exitCode = 1;
} finally {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  if (state) {
    if (acquired) state.releaseLease(workerId);
    state.close();
  }
}
