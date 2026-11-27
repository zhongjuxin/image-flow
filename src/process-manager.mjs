import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertApiKeys, filterEnvironment } from './config.mjs';
import { FlowError, fail } from './errors.mjs';
import { resolveRunPaths } from './paths.mjs';
import { scanSourceDirectory } from './scanner.mjs';
import { preflightOutput } from './publication.mjs';
import { BatchState } from './state.mjs';
import { collectPlanningWarnings } from './planning-warnings.mjs';

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function phaseFor(status) {
  if (status.batch.status !== 'running') return status.batch.status;
  if (Object.entries(status.sources).some(([name]) => ['pending', 'planning'].includes(name))) return 'planning';
  if (Object.entries(status.candidates).some(([name]) => ['pending', 'generation_retrying', 'submitting', 'download_pending'].includes(name))) return 'generation';
  if (Object.entries(status.candidates).some(([name]) => ['downloaded', 'reviewing', 'review_pending_human'].includes(name))) return 'review_or_publication';
  return 'finalizing';
}

export function createProcessManager({ config, env = process.env, workerEntry = fileURLToPath(new URL('./worker.mjs', import.meta.url)), spawnFn = spawn }) {
  const runtimeRoot = config.runtime.runtimeDir;
  const batchDir = (batchId) => {
    if (typeof batchId !== 'string' || !/^batch-[A-Za-z0-9-]{1,100}$/.test(batchId)) fail('BATCH_NOT_FOUND');
    return path.join(runtimeRoot, batchId);
  };

  const withState = async (batchId, callback, mustExist = true) => {
    if (mustExist && !existsSync(path.join(batchDir(batchId), 'state.sqlite'))) fail('BATCH_NOT_FOUND', 'The requested batch does not exist');
    let state;
    try {
      state = new BatchState(path.join(batchDir(batchId), 'state.sqlite'));
      return await callback(state);
    } catch (error) {
      if (error instanceof FlowError) throw error;
      throw new FlowError('BATCH_STATE_CONFLICT', 'Batch state could not be opened or read safely', undefined, { cause: error });
    } finally {
      state?.close();
    }
  };

  const spawnWorker = async (batchId, workerId, scope = null) => {
    const logFd = openSync(path.join(batchDir(batchId), 'worker.log'), 'a');
    let child;
    try {
      const args = [workerEntry, batchId, '--config', config.configPath, '--worker-id', workerId];
      if (scope) args.push('--scope-source-key', scope.sourceKey, '--scope-target-id', scope.targetId);
      child = spawnFn(process.execPath, args, {
        detached: true,
        stdio: ['ignore', logFd, logFd],
        windowsHide: true,
        env: filterEnvironment(env)
      });
      await new Promise((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
      child.on('error', () => {});
      child.unref();
      return child.pid;
    } catch (error) {
      throw new FlowError('PROCESS_START_FAILED', 'Unable to start the batch worker', undefined, { cause: error });
    } finally {
      closeSync(logFd);
    }
  };

  const startWorker = async (state, batchId, scope = null) => {
    const workerId = randomUUID();
    if (!state.acquireLease({ workerId, pid: process.pid, leaseMs: config.runtime.workerLeaseMs })) fail('BATCH_ALREADY_RUNNING');
    try {
      await spawnWorker(batchId, workerId, scope);
    } catch (error) {
      state.releaseLease(workerId);
      state.setBatchStatus('failed', 'PROCESS_START_FAILED');
      throw error;
    }
  };

  const readStatus = async (batchId) => withState(batchId, async (state) => {
    const current = state.readStatus();
    const now = Date.now();
    const lease = current.lease;
    const alive = Boolean(lease?.workerId && lease.leaseExpiresAt > now && processAlive(lease.pid));
    const batch = current.batch;
    const recentErrors = state.listAttempts().filter((attempt) => attempt.errorCode).slice(-5).reverse().map((attempt) => ({ stage: attempt.stage, owner_id: attempt.ownerId, error_code: attempt.errorCode, finished_at: attempt.finishedAt }));
    const planningWarnings = collectPlanningWarnings(state.listCandidates(), config.planning);
    return {
      batch_id: batch.batchId,
      status: batch.status,
      provider_mode: batch.providerMode,
      source_dir: batch.sourceDir,
      output_dir: batch.outputDir,
      current_phase: phaseFor(current),
      sources: current.sources,
      candidates: current.candidates,
      attempts: current.attempts,
      process_alive: alive,
      can_resume: !['completed', 'completed_with_skips'].includes(batch.status) && !alive,
      lease_expires_at: lease?.leaseExpiresAt ?? null,
      last_error: batch.lastError ?? null,
      recent_errors: recentErrors,
      planning_warnings: planningWarnings
    };
  });

  const createBatch = async ({ sourceDir, outputParentDir, outputDir = null, status }) => {
    assertApiKeys(env, config.provider.mode);
    const paths = await resolveRunPaths({ sourceDir, outputParentDir, outputDir });
    const sources = await scanSourceDirectory(paths.sourceDir, config.transport);
    const batchId = `batch-${randomUUID()}`;
    await preflightOutput(paths.outputDir, batchId);
    await mkdir(runtimeRoot, { recursive: true });
    const directory = batchDir(batchId);
    await mkdir(directory);
    const createdAt = new Date().toISOString();
    const manifest = { batchId, status, sourceDir: paths.sourceDir, outputDir: paths.outputDir, providerMode: config.provider.mode, createdAt };
    await writeFile(path.join(directory, 'batch.json'), `${JSON.stringify({ schemaVersion: '1.0', ...manifest, configPath: config.configPath }, null, 2)}\n`, { flag: 'wx' });
    await withState(batchId, async (state) => {
      state.createBatch(manifest);
      state.insertSources(sources);
    }, false);
    return { batch_id: batchId, status, output_dir: paths.outputDir, provider_mode: config.provider.mode };
  };

  return {
    async run({ sourceDir, outputParentDir }) {
      const created = await createBatch({ sourceDir, outputParentDir, status: 'running' });
      await withState(created.batch_id, async (state) => startWorker(state, created.batch_id));
      return created;
    },

    async prepare({ sourceDir, outputParentDir, outputDir = null }) {
      return createBatch({ sourceDir, outputParentDir, outputDir, status: 'stopped' });
    },

    async status({ batchId = null } = {}) {
      if (batchId) return readStatus(batchId);
      await mkdir(runtimeRoot, { recursive: true });
      const entries = await readdir(runtimeRoot, { withFileTypes: true });
      const active = [];
      for (const entry of entries) {
        if (!entry.isDirectory() || !entry.name.startsWith('batch-') || !existsSync(path.join(runtimeRoot, entry.name, 'state.sqlite'))) continue;
        try {
          const status = await readStatus(entry.name);
          if (['running', 'stopping'].includes(status.status)) active.push(status);
        } catch {}
      }
      return { batches: active };
    },

    async resume({ batchId, scope = null }) {
      if (scope && (!/^[a-f0-9]{64}$/.test(scope.sourceKey ?? '') || !/^target\d{2,}$/.test(scope.targetId ?? ''))) fail('INVALID_EXECUTION_SCOPE');
      const current = await readStatus(batchId);
      if (['completed', 'completed_with_skips'].includes(current.status)) return current;
      if (current.process_alive) fail('BATCH_ALREADY_RUNNING');
      await withState(batchId, async (state) => {
        if (state.acquireLease === undefined) fail('BATCH_STATE_CONFLICT');
        if (scope) {
          const source = state.getSource(scope.sourceKey);
          if (!source || source.planStatus !== 'planned' || !state.listCandidates({ sourceKey: scope.sourceKey, targetId: scope.targetId }).length) fail('EXECUTION_SCOPE_NOT_FOUND');
        }
        state.clearStop();
        state.setBatchStatus('running');
        await startWorker(state, batchId, scope);
      });
      return { batch_id: batchId, status: 'running', output_dir: current.output_dir, provider_mode: current.provider_mode, scope };
    },

    async stop({ batchId }) {
      return withState(batchId, async (state) => {
        const batch = state.getBatch();
        if (['completed', 'completed_with_skips'].includes(batch.status)) return { batch_id: batchId, status: batch.status };
        const lease = state.getLease();
        const alive = Boolean(lease?.workerId && lease.leaseExpiresAt > Date.now() && processAlive(lease.pid));
        state.requestStop();
        if (!alive) {
          state.setBatchStatus('stopped');
          if (lease?.workerId) state.releaseLease(lease.workerId);
        }
        return { batch_id: batchId, status: alive ? 'stopping' : 'stopped' };
      });
    }
  };
}
