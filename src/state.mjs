import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fail } from './errors.mjs';

const SCHEMA = `
PRAGMA busy_timeout = 120000;
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sources (
  source_key TEXT PRIMARY KEY,
  source_group TEXT NOT NULL,
  category TEXT NOT NULL,
  source_path TEXT NOT NULL,
  source_sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  plan_status TEXT NOT NULL,
  plan_attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  UNIQUE(source_group, category)
);
CREATE TABLE IF NOT EXISTS plan_contexts (
  source_key TEXT PRIMARY KEY REFERENCES sources(source_key),
  subject_kind TEXT NOT NULL,
  subject_attributes_json TEXT NOT NULL,
  preserves_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS candidates (
  candidate_id TEXT PRIMARY KEY,
  source_key TEXT NOT NULL REFERENCES sources(source_key),
  source_group TEXT NOT NULL,
  category TEXT NOT NULL,
  target_id TEXT NOT NULL,
  target_seq INTEGER NOT NULL,
  variant_id TEXT NOT NULL,
  variant_seq INTEGER NOT NULL,
  target_description TEXT NOT NULL,
  variation TEXT NOT NULL,
  instruction TEXT NOT NULL,
  output_name TEXT NOT NULL,
  state TEXT NOT NULL,
  generation_attempts INTEGER NOT NULL DEFAULT 0,
  temp_path TEXT,
  result_sha256 TEXT,
  response_kind TEXT,
  response_reference TEXT,
  review_verdict TEXT,
  review_reason_code TEXT,
  review_outcome TEXT,
  review_cache_key TEXT,
  final_relative_path TEXT,
  last_error TEXT,
  UNIQUE(source_key, target_id, variant_id),
  UNIQUE(source_key, output_name)
);
CREATE TABLE IF NOT EXISTS review_locations (
  candidate_id TEXT PRIMARY KEY REFERENCES candidates(candidate_id),
  observed_location TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS attempts (
  attempt_id TEXT PRIMARY KEY,
  stage TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  attempt_number INTEGER NOT NULL,
  model TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,
  http_status INTEGER,
  error_code TEXT,
  usage_json TEXT,
  source_sha256 TEXT,
  result_sha256 TEXT,
  UNIQUE(stage, owner_id, attempt_number)
);
CREATE TABLE IF NOT EXISTS worker_lease (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  worker_id TEXT,
  pid INTEGER,
  heartbeat_at INTEGER,
  lease_expires_at INTEGER,
  stop_requested INTEGER NOT NULL DEFAULT 0
);
`;

const SOURCE_COLUMNS = {
  sourceKey: 'source_key', sourceGroup: 'source_group', category: 'category', sourcePath: 'source_path', sourceSha256: 'source_sha256',
  bytes: 'bytes', width: 'width', height: 'height', planStatus: 'plan_status', planAttempts: 'plan_attempts', lastError: 'last_error'
};
const CANDIDATE_COLUMNS = {
  candidateId: 'candidate_id', sourceKey: 'source_key', sourceGroup: 'source_group', category: 'category', targetId: 'target_id', targetSeq: 'target_seq',
  variantId: 'variant_id', variantSeq: 'variant_seq', targetDescription: 'target_description', variation: 'variation', instruction: 'instruction',
  outputName: 'output_name', state: 'state', generationAttempts: 'generation_attempts', tempPath: 'temp_path', resultSha256: 'result_sha256',
  responseKind: 'response_kind', responseReference: 'response_reference', reviewVerdict: 'review_verdict', reviewReasonCode: 'review_reason_code',
  reviewOutcome: 'review_outcome', reviewCacheKey: 'review_cache_key', finalRelativePath: 'final_relative_path', lastError: 'last_error'
};
const META_KEYS = new Set(['batchId', 'status', 'sourceDir', 'outputDir', 'providerMode', 'createdAt', 'updatedAt', 'lastError']);
const PLAN_FIELDS = ['candidateId', 'sourceKey', 'sourceGroup', 'category', 'targetId', 'targetSeq', 'variantId', 'variantSeq', 'targetDescription', 'variation', 'instruction', 'outputName'];

function camelKey(key) {
  return key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
}

function mapRow(row) {
  return row ? Object.fromEntries(Object.entries(row).map(([key, value]) => [camelKey(key), value])) : null;
}

function isoNow() {
  return new Date().toISOString();
}

export class BatchState {
  constructor(databasePath) {
    this.databasePath = databasePath;
    this.db = new DatabaseSync(databasePath);
    this.db.exec(SCHEMA);
    this.inTransaction = false;
    this.closed = false;
  }

  close() {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }

  transaction(callback) {
    if (this.inTransaction) return callback();
    this.db.exec('BEGIN IMMEDIATE');
    this.inTransaction = true;
    try {
      const result = callback();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.inTransaction = false;
    }
  }

  createBatch(manifest) {
    this.transaction(() => {
      if (this.getBatch().batchId) fail('BATCH_STATE_CONFLICT', 'Batch metadata already exists');
      const insert = this.db.prepare('INSERT INTO meta(key,value) VALUES(?,?)');
      for (const [key, value] of Object.entries(manifest)) {
        if (META_KEYS.has(key) && value !== undefined && value !== null) insert.run(key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`), String(value));
      }
      this.db.prepare('INSERT INTO worker_lease(singleton,stop_requested) VALUES(1,0)').run();
      this.setBatch({ updatedAt: isoNow() });
    });
  }

  getBatch() {
    const result = {};
    for (const row of this.db.prepare('SELECT key,value FROM meta').all()) result[camelKey(row.key)] = row.value;
    return result;
  }

  setBatch(patch) {
    const update = this.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
    for (const [key, value] of Object.entries(patch)) {
      if (!META_KEYS.has(key)) fail('INVALID_STATE_FIELD', `Unknown batch field ${key}`);
      if (value === undefined) continue;
      const serialized = value === null ? '' : String(value);
      if (value === null) this.db.prepare('DELETE FROM meta WHERE key=?').run(key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`));
      else update.run(key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`), serialized);
    }
  }

  setBatchStatus(status, lastError = null) {
    this.setBatch({ status, lastError, updatedAt: isoNow() });
  }

  insertSources(records) {
    this.transaction(() => {
      const insert = this.db.prepare(`INSERT INTO sources(${Object.values(SOURCE_COLUMNS).join(',')}) VALUES(${Object.values(SOURCE_COLUMNS).map(() => '?').join(',')})`);
      for (const record of records) insert.run(...Object.keys(SOURCE_COLUMNS).map((key) => key === 'planStatus' ? (record[key] ?? 'pending') : key === 'planAttempts' ? (record[key] ?? 0) : (record[key] ?? null)));
    });
  }

  getSource(sourceKey) {
    return mapRow(this.db.prepare('SELECT * FROM sources WHERE source_key=?').get(sourceKey));
  }

  listSources() {
    return this.db.prepare('SELECT * FROM sources ORDER BY source_group,category').all().map(mapRow);
  }

  setSourceStatus(sourceKey, planStatus, lastError = null) {
    this.db.prepare('UPDATE sources SET plan_status=?,last_error=? WHERE source_key=?').run(planStatus, lastError, sourceKey);
  }

  savePlan(sourceKey, plan) {
    const candidates = Array.isArray(plan) ? plan : plan.candidates;
    const context = Array.isArray(plan) ? null : { subject: plan.subject, preserves: plan.preserves };
    return this.transaction(() => {
      const source = this.getSource(sourceKey);
      if (!source) fail('BATCH_STATE_CONFLICT', 'Cannot save a plan for an unknown source');
      const existing = this.listCandidates({ sourceKey });
      if (source.planStatus === 'planned' || existing.length) {
        const before = existing.map((row) => PLAN_FIELDS.map((field) => row[field]));
        const after = candidates.map((row) => PLAN_FIELDS.map((field) => row[field]));
        if (JSON.stringify(before) !== JSON.stringify(after)) fail('BATCH_STATE_CONFLICT', 'A different plan is already stored for this source');
        return existing;
      }
      const insert = this.db.prepare(`INSERT INTO candidates(${Object.values(CANDIDATE_COLUMNS).join(',')}) VALUES(${Object.values(CANDIDATE_COLUMNS).map(() => '?').join(',')})`);
      for (const candidate of candidates) {
        insert.run(...Object.keys(CANDIDATE_COLUMNS).map((key) => key === 'state' ? 'pending' : key === 'generationAttempts' ? 0 : (candidate[key] ?? null)));
      }
      if (context) {
        this.db.prepare('INSERT INTO plan_contexts(source_key,subject_kind,subject_attributes_json,preserves_json) VALUES(?,?,?,?)')
          .run(sourceKey, context.subject.kind, JSON.stringify(context.subject.attributes), JSON.stringify(context.preserves));
      }
      this.setSourceStatus(sourceKey, 'planned', null);
      return this.listCandidates({ sourceKey });
    });
  }

  getPlanContext(sourceKey) {
    const row = this.db.prepare('SELECT * FROM plan_contexts WHERE source_key=?').get(sourceKey);
    if (!row) return null;
    return {
      subject: { kind: row.subject_kind, attributes: JSON.parse(row.subject_attributes_json) },
      preserves: JSON.parse(row.preserves_json)
    };
  }

  saveReviewLocation(candidateId, location) {
    this.db.prepare('INSERT INTO review_locations(candidate_id,observed_location) VALUES (?,?) ON CONFLICT(candidate_id) DO UPDATE SET observed_location=excluded.observed_location').run(candidateId, location);
  }

  getReviewLocation(candidateId) {
    return this.db.prepare('SELECT observed_location FROM review_locations WHERE candidate_id=?').get(candidateId)?.observed_location ?? null;
  }

  getCandidate(candidateId) {
    return mapRow(this.db.prepare('SELECT * FROM candidates WHERE candidate_id=?').get(candidateId));
  }

  listCandidates({ sourceKey = null, states = null, targetId = null } = {}) {
    const conditions = [];
    const values = [];
    if (sourceKey) { conditions.push('source_key=?'); values.push(sourceKey); }
    if (targetId) { conditions.push('target_id=?'); values.push(targetId); }
    if (states) {
      if (!states.length) return [];
      conditions.push(`state IN (${states.map(() => '?').join(',')})`);
      values.push(...states);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    return this.db.prepare(`SELECT * FROM candidates ${where} ORDER BY source_key,target_seq,variant_seq`).all(...values).map(mapRow);
  }

  updateCandidate(candidateId, patch) {
    const entries = Object.entries(patch).filter(([key]) => Object.hasOwn(CANDIDATE_COLUMNS, key) && !['candidateId', 'generationAttempts'].includes(key));
    if (!entries.length || Object.keys(patch).some((key) => !Object.hasOwn(CANDIDATE_COLUMNS, key) || key === 'generationAttempts')) fail('INVALID_STATE_FIELD');
    const assignments = entries.map(([key]) => `${CANDIDATE_COLUMNS[key]}=?`);
    const values = entries.map(([, value]) => value ?? null);
    const result = this.db.prepare(`UPDATE candidates SET ${assignments.join(',')} WHERE candidate_id=?`).run(...values, candidateId);
    if (!result.changes) fail('BATCH_STATE_CONFLICT', `Unknown candidate ${candidateId}`);
  }

  insertAttempt({ stage, ownerId, model, sourceSha256 = null }) {
    const attemptNumber = (this.db.prepare('SELECT COALESCE(MAX(attempt_number),0)+1 AS next FROM attempts WHERE stage=? AND owner_id=?').get(stage, ownerId)).next;
    const attemptId = randomUUID();
    this.db.prepare('INSERT INTO attempts(attempt_id,stage,owner_id,attempt_number,model,started_at,status,source_sha256) VALUES(?,?,?,?,?,?,?,?)')
      .run(attemptId, stage, ownerId, attemptNumber, model, isoNow(), 'submitting', sourceSha256);
    return { attemptId, attemptNumber, stage, ownerId };
  }

  beginAttempt(input) {
    return this.transaction(() => this.insertAttempt(input));
  }

  beginPlanning(sourceKey, model) {
    return this.transaction(() => {
      const source = this.getSource(sourceKey);
      if (!source || source.planAttempts >= 6) return null;
      const attempt = this.insertAttempt({ stage: 'planning', ownerId: sourceKey, model, sourceSha256: source.sourceSha256 });
      this.db.prepare('UPDATE sources SET plan_attempts=?,plan_status=? WHERE source_key=?').run(attempt.attemptNumber, 'planning', sourceKey);
      return attempt;
    });
  }

  beginGeneration(candidateId, model, sourceSha256 = null) {
    return this.transaction(() => {
      const candidate = this.getCandidate(candidateId);
      if (!candidate || candidate.generationAttempts >= 6) return null;
      const attempt = this.insertAttempt({ stage: 'generation', ownerId: candidateId, model, sourceSha256: sourceSha256 ?? candidate.sourceSha256 });
      this.db.prepare('UPDATE candidates SET generation_attempts=?,state=? WHERE candidate_id=?').run(attempt.attemptNumber, 'submitting', candidateId);
      return attempt;
    });
  }

  beginReview(reviewGroupId, candidateIds, model, sourceSha256 = null) {
    return this.transaction(() => {
      const count = this.db.prepare('SELECT COUNT(*) AS count FROM attempts WHERE stage=? AND owner_id=?').get('review', reviewGroupId).count;
      if (count >= 1) return null;
      const attempt = this.insertAttempt({ stage: 'review', ownerId: reviewGroupId, model, sourceSha256 });
      for (const candidateId of candidateIds) this.updateCandidate(candidateId, { state: 'reviewing' });
      return attempt;
    });
  }

  finishAttempt(attemptId, { status, httpStatus = null, errorCode = null, usage = null, resultSha256 = null }) {
    const usageJson = usage === null || usage === undefined ? null : JSON.stringify(usage);
    const result = this.db.prepare('UPDATE attempts SET finished_at=?,status=?,http_status=?,error_code=?,usage_json=?,result_sha256=? WHERE attempt_id=? AND status=?')
      .run(isoNow(), status, httpStatus, errorCode, usageJson, resultSha256, attemptId, 'submitting');
    if (!result.changes) fail('ATTEMPT_STATE_CONFLICT', 'Attempt is missing or already finished');
  }

  listAttempts(stage = null, ownerId = null) {
    const conditions = [];
    const values = [];
    if (stage) { conditions.push('stage=?'); values.push(stage); }
    if (ownerId) { conditions.push('owner_id=?'); values.push(ownerId); }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    return this.db.prepare(`SELECT * FROM attempts ${where} ORDER BY started_at,attempt_number`).all(...values).map(mapRow);
  }

  requestStop() {
    this.transaction(() => {
      this.db.prepare('UPDATE worker_lease SET stop_requested=1 WHERE singleton=1').run();
      if (this.getBatch().status === 'running') this.setBatchStatus('stopping');
    });
  }

  shouldStop() {
    return Boolean(this.db.prepare('SELECT stop_requested FROM worker_lease WHERE singleton=1').get()?.stop_requested);
  }

  clearStop() {
    this.transaction(() => {
      this.db.prepare('UPDATE worker_lease SET stop_requested=0 WHERE singleton=1').run();
      if (['stopping', 'stopped'].includes(this.getBatch().status)) this.setBatchStatus('running');
    });
  }

  acquireLease({ workerId, pid, now = Date.now(), leaseMs = 30000 }) {
    return this.transaction(() => {
      const result = this.db.prepare(`INSERT INTO worker_lease(singleton,worker_id,pid,heartbeat_at,lease_expires_at,stop_requested) VALUES(1,?,?,?,?,0)
        ON CONFLICT(singleton) DO UPDATE SET worker_id=excluded.worker_id,pid=excluded.pid,heartbeat_at=excluded.heartbeat_at,lease_expires_at=excluded.lease_expires_at
        WHERE worker_lease.worker_id IS NULL OR worker_lease.worker_id=excluded.worker_id OR worker_lease.lease_expires_at<=excluded.heartbeat_at`)
        .run(workerId, pid, now, now + leaseMs);
      return result.changes === 1;
    });
  }

  heartbeat({ workerId, pid, now = Date.now(), leaseMs = 30000 }) {
    const result = this.db.prepare('UPDATE worker_lease SET heartbeat_at=?,lease_expires_at=? WHERE singleton=1 AND worker_id=? AND pid=?').run(now, now + leaseMs, workerId, pid);
    return result.changes === 1;
  }

  releaseLease(workerId) {
    this.db.prepare('UPDATE worker_lease SET worker_id=NULL,pid=NULL,heartbeat_at=NULL,lease_expires_at=NULL WHERE singleton=1 AND worker_id=?').run(workerId);
  }

  getLease() {
    return mapRow(this.db.prepare('SELECT * FROM worker_lease WHERE singleton=1').get());
  }

  readStatus() {
    const groupCounts = (table, column) => Object.fromEntries(this.db.prepare(`SELECT ${column} AS name,COUNT(*) AS count FROM ${table} GROUP BY ${column}`).all().map((row) => [row.name, row.count]));
    return {
      batch: this.getBatch(),
      sources: groupCounts('sources', 'plan_status'),
      candidates: groupCounts('candidates', 'state'),
      attempts: groupCounts('attempts', 'stage'),
      lease: this.getLease()
    };
  }
}
