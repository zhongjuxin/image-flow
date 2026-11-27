import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.mjs';
import { createProcessManager } from '../src/process-manager.mjs';
import { BatchState } from '../src/state.mjs';
import { scanSourceDirectory } from '../src/scanner.mjs';
import { inspectPng } from '../src/png.mjs';
import { inspectSourceImage } from '../src/source-image.mjs';
import { planSource } from '../src/planner.mjs';
import { SecureHttpsTransport } from '../src/providers/transport.mjs';
import { createVisionClient } from '../src/providers/vision.mjs';
import { createAnthropicVisionClient } from '../src/providers/anthropic-vision.mjs';
import { buildReviewMessages } from '../src/reviewer.mjs';
import { parseReviewResults } from '../src/review-contract.mjs';
import { syncPlanningArtifacts } from '../src/prompts-md.mjs';
import { collectPlanningWarnings } from '../src/planning-warnings.mjs';
import { sourceKeyFor } from '../src/naming.mjs';
import { mapPlanningSources } from '../src/planning-queue.mjs';
import { fail, safeError } from '../src/errors.mjs';

function argumentsFor(argv) {
  const result = { command: argv[0] };
  for (let index = 1; index < argv.length; index += 2) result[argv[index]] = argv[index + 1];
  return result;
}

function required(args, name) {
  const value = args[name];
  if (typeof value !== 'string' || !value) fail('INVALID_ACCEPTANCE_ARGUMENT', `Missing ${name}`);
  return value;
}

function millisecondsSince(start) {
  return Math.round(Number(process.hrtime.bigint() - start) / 1_000_000);
}

function imagesPerCategory(args) {
  const value = Number(args['--images-per-category'] ?? '1');
  if (!Number.isSafeInteger(value) || value < 1 || value > 100) fail('INVALID_ACCEPTANCE_ARGUMENT', '--images-per-category must be an integer from 1 to 100');
  return value;
}

function batchDirectory(config, batchId) {
  if (!/^batch-[A-Za-z0-9-]{1,100}$/.test(batchId)) fail('BATCH_NOT_FOUND');
  return path.join(config.runtime.runtimeDir, batchId);
}

async function prepare({ config, args }) {
  if (args['--confirm-real-planning'] !== 'true') fail('REAL_PLANNING_CONFIRMATION_REQUIRED');
  const sourceDir = path.resolve(required(args, '--source-dir'));
  const explicitOutputDir = args['--output-dir'] ? path.resolve(args['--output-dir']) : null;
  const outputParentDir = explicitOutputDir ? path.dirname(explicitOutputDir) : path.resolve(required(args, '--output-parent-dir'));
  const perCategory = imagesPerCategory(args);
  const sources = await scanSourceDirectory(sourceDir, config.transport);
  const counts = new Map();
  for (const source of sources) counts.set(source.category, (counts.get(source.category) ?? 0) + 1);
  if (sources.length !== 9 * perCategory || counts.size !== 9 || [...counts.values()].some((count) => count !== perCategory)) {
    fail('INVALID_ACCEPTANCE_SET', `Real acceptance requires exactly ${perCategory} source image(s) in each of the nine approved categories`);
  }
  const manager = createProcessManager({ config, env: process.env });
  const created = await manager.prepare({ sourceDir, outputParentDir, outputDir: explicitOutputDir });
  const runtimeDir = batchDirectory(config, created.batch_id);
  const state = new BatchState(path.join(runtimeDir, 'state.sqlite'));
  try {
    const transport = new SecureHttpsTransport({
      allowedHosts: config.provider.allowedHosts,
      downloadAllowedHosts: config.provider.downloadAllowedHosts,
      maxBytes: config.transport.maxImageResponseBytes,
      maxRedirects: config.transport.maxRedirects,
      timeoutMs: config.generation.downloadTimeoutMs,
      maxImageBytes: config.transport.maxImageBytes,
      maxImagePixels: config.transport.maxImagePixels
    });
    const visionClient = createVisionClient({
      baseUrl: config.provider.baseUrl, model: config.provider.visionModel, apiKey: process.env.VISION_API_KEY,
      transport, timeoutMs: config.planning.requestTimeoutMs, maxResponseBytes: config.transport.maxVisionResponseBytes
    });
    const systemPrompt = await readFile(fileURLToPath(new URL('../prompts/planning-system.txt', import.meta.url)), 'utf8');
    const sourceList = state.listSources();
    const planningStartedAt = new Date();
    const planningStarted = process.hrtime.bigint();
    const sourceTimings = await mapPlanningSources(sourceList, config.planning.concurrency ?? 4, async (source, index) => {
      if (state.shouldStop()) return { source_group: source.sourceGroup, category: source.category, status: 'stopped', planning_attempts: state.getSource(source.sourceKey).planAttempts, duration_ms: 0 };
      console.error(JSON.stringify({ event: 'planning_source_started', index: index + 1, total: sourceList.length, source_group: source.sourceGroup, category: source.category }));
      const sourceStarted = process.hrtime.bigint();
      const sourceBytes = await readFile(source.sourcePath);
      if (inspectSourceImage(sourceBytes, config.transport, source.sourcePath).sha256 !== source.sourceSha256) fail('SOURCE_HASH_MISMATCH');
      const planned = await planSource({
        state, source, sourceBytes, visionClient, model: config.provider.visionModel, systemPrompt,
        maxTokens: config.planning.maxTokens, planningLimits: config.planning
      });
      const timing = {
        source_group: source.sourceGroup,
        category: source.category,
        status: planned.status,
        planning_attempts: state.getSource(source.sourceKey).planAttempts,
        duration_ms: millisecondsSince(sourceStarted)
      };
      console.error(JSON.stringify({ event: 'planning_source_finished', index: index + 1, total: sourceList.length, ...timing }));
      return timing;
    });
    const planningDurationMs = millisecondsSince(planningStarted);
    const planningFinishedAt = new Date();
    await syncPlanningArtifacts({ state, runtimeDir, outputDir: created.output_dir, batchName: path.basename(sourceDir), planningLimits: config.planning });
    const candidates = state.listCandidates();
    const targets = new Set(candidates.map((candidate) => `${candidate.sourceKey}\n${candidate.targetId}`));
    const plannedSources = state.listSources().filter((source) => source.planStatus === 'planned').length;
    const planningStoppedSources = state.listSources().filter((source) => ['pending', 'planning'].includes(source.planStatus)).length;
    const summary = {
      batch_id: created.batch_id,
      status: planningStoppedSources ? 'planning_stopped' : 'planning_prepared',
      provider_mode: created.provider_mode,
      output_dir: created.output_dir,
      source_count: sourceList.length,
      images_per_category: perCategory,
      planned_sources: plannedSources,
      planning_no_target_sources: state.listSources().filter((source) => source.planStatus === 'planning_no_target').length,
      planning_skipped_sources: state.listSources().filter((source) => source.planStatus === 'planning_skipped').length,
      planning_stopped_sources: planningStoppedSources,
      targets: targets.size,
      candidates: candidates.length,
      completed_planning_calls: state.listAttempts('planning').length,
      remaining_base_generation_calls: candidates.length,
      remaining_base_review_calls: targets.size,
      planning_started_at: planningStartedAt.toISOString(),
      planning_finished_at: planningFinishedAt.toISOString(),
      planning_duration_ms: planningDurationMs,
      planning_duration_seconds: Number((planningDurationMs / 1000).toFixed(3)),
      source_planning: sourceTimings,
      planning_warnings: collectPlanningWarnings(candidates, config.planning),
      next_step: planningStoppedSources
        ? 'Planning stopped; resume to continue remaining sources without repeating planned sources'
        : 'Review the saved plans and authorize execute separately; no generation or review request has been made by prepare'
    };
    await writeFile(path.join(runtimeDir, 'planning-summary.json'), `${JSON.stringify(summary, null, 2)}\n`, { flag: 'wx' });
    return summary;
  } finally {
    state.close();
  }
}

async function reviewDiagnostic({ config, args }) {
  if (args['--confirm-review-diagnostic'] !== 'true') fail('REVIEW_DIAGNOSTIC_CONFIRMATION_REQUIRED');
  const batchId = required(args, '--batch-id');
  const sourceGroup = required(args, '--source-group');
  const category = required(args, '--category');
  const targetId = required(args, '--target-id');
  const sourceKey = sourceKeyFor(sourceGroup, category);
  const runtimeDir = batchDirectory(config, batchId);
  const state = new BatchState(path.join(runtimeDir, 'state.sqlite'));
  try {
    const source = state.getSource(sourceKey);
    const candidates = state.listCandidates({ sourceKey, targetId });
    if (!source || !candidates.length) fail('EXECUTION_SCOPE_NOT_FOUND');
    const batch = state.getBatch();
    const sourceBytes = await readFile(source.sourcePath);
    if (inspectSourceImage(sourceBytes, config.transport, source.sourcePath).sha256 !== source.sourceSha256) fail('SOURCE_HASH_MISMATCH');
    const resultBytes = new Map();
    for (const candidate of candidates) {
      const resultPath = candidate.finalRelativePath ? path.join(batch.outputDir, candidate.finalRelativePath) : candidate.tempPath;
      const bytes = await readFile(resultPath);
      if (inspectPng(bytes, config.transport).sha256 !== candidate.resultSha256) fail('RESULT_HASH_MISMATCH');
      resultBytes.set(candidate.candidateId, bytes);
    }
    const systemPrompt = await readFile(fileURLToPath(new URL('../prompts/review-system.txt', import.meta.url)), 'utf8');
    const messages = buildReviewMessages({ systemPrompt, source, sourceBytes, candidates, resultBytes, planContext: state.getPlanContext(sourceKey) });
    const transport = new SecureHttpsTransport({
      allowedHosts: config.reviewProvider.allowedHosts,
      maxBytes: config.transport.maxVisionResponseBytes,
      maxRedirects: config.transport.maxRedirects,
      timeoutMs: config.review.requestTimeoutMs,
      maxImageBytes: config.transport.maxImageBytes,
      maxImagePixels: config.transport.maxImagePixels
    });
    const client = createAnthropicVisionClient({
      baseUrl: config.reviewProvider.baseUrl, model: config.reviewProvider.model, apiKey: process.env.REVIEW_API_KEY,
      transport, timeoutMs: config.review.requestTimeoutMs, maxResponseBytes: config.transport.maxVisionResponseBytes
    });
    let responseMetadata = null;
    const raw = await client.complete({ model: config.reviewProvider.model, messages, maxTokens: config.review.maxTokens, onResponse: (value) => { responseMetadata = value; } });
    const parsed = parseReviewResults(raw, candidates);
    return {
      batch_id: batchId,
      source_group: sourceGroup,
      category,
      target_id: targetId,
      model: config.reviewProvider.model,
      http_status: responseMetadata?.httpStatus ?? null,
      usage: responseMetadata?.usage ?? null,
      outcomes: parsed.outcomes,
      invalid_candidate_ids: parsed.invalidCandidateIds,
      warnings: parsed.warnings,
      state_unchanged: true,
      images_unchanged: true,
      attempts_unchanged: true
    };
  } finally {
    state.close();
  }
}

async function smoke({ config, args }) {
  if (args['--confirm-real-smoke'] !== 'true') fail('REAL_SMOKE_CONFIRMATION_REQUIRED');
  const batchId = required(args, '--batch-id');
  const sourceGroup = required(args, '--source-group');
  const category = required(args, '--category');
  const targetId = required(args, '--target-id');
  const scope = { sourceKey: sourceKeyFor(sourceGroup, category), targetId };
  const manager = createProcessManager({ config, env: process.env });
  const before = await manager.status({ batchId });
  const result = await manager.resume({ batchId, scope });
  return {
    ...result,
    source_group: sourceGroup,
    category,
    target_id: targetId,
    candidate_states_before_resume: before.candidates,
    message: 'Only the authorized target group is running; the batch will return to stopped for review and separate full-run authorization'
  };
}

async function execute({ config, args }) {
  if (args['--confirm-real-run'] !== 'true') fail('REAL_RUN_CONFIRMATION_REQUIRED');
  const batchId = required(args, '--batch-id');
  const manager = createProcessManager({ config, env: process.env });
  const before = await manager.status({ batchId });
  const candidates = before.candidates;
  const result = await manager.resume({ batchId });
  return { ...result, message: 'Worker resumed from the saved plan; use status to monitor the separately authorized generation and review run', candidate_states_before_resume: candidates };
}

function applyAcceptanceConcurrency(args) {
  for (const [argument, environment, fallback] of [
    ['--generation-concurrency', 'IMAGE_FLOW_GENERATION_CONCURRENCY', '4'],
    ['--review-concurrency', 'IMAGE_FLOW_REVIEW_CONCURRENCY', '4']
  ]) {
    const value = Number(args[argument] ?? fallback);
    if (!Number.isSafeInteger(value) || value < 1 || value > 64) fail('INVALID_CONCURRENCY_CONTRACT', `${argument} must be an integer from 1 to 64`);
    process.env[environment] = String(value);
  }
}

const args = argumentsFor(process.argv.slice(2));
try {
  if (['smoke', 'execute'].includes(args.command)) applyAcceptanceConcurrency(args);
  const config = await loadConfig(required(args, '--config'), process.env);
  if (config.provider.mode !== 'https') fail('REAL_ACCEPTANCE_REQUIRES_HTTPS');
  if (args.command === 'prepare') console.log(JSON.stringify(await prepare({ config, args }), null, 2));
  else if (args.command === 'review-diagnostic') console.log(JSON.stringify(await reviewDiagnostic({ config, args }), null, 2));
  else if (args.command === 'smoke') console.log(JSON.stringify(await smoke({ config, args }), null, 2));
  else if (args.command === 'execute') console.log(JSON.stringify(await execute({ config, args }), null, 2));
  else if (args.command === 'status') {
    const manager = createProcessManager({ config, env: process.env });
    console.log(JSON.stringify(await manager.status({ batchId: required(args, '--batch-id') }), null, 2));
  } else fail('INVALID_ACCEPTANCE_ARGUMENT', 'Use prepare, review-diagnostic, smoke, execute or status');
} catch (error) {
  console.error(JSON.stringify({ error: safeError(error) }));
  process.exitCode = 1;
}
