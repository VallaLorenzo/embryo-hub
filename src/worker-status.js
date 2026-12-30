'use strict';

// In-memory worker registry and task response tracking.
// Registry is keyed by (passport from API key, worker_id); nothing is persisted.

const THRESHOLDS = Object.freeze({
  ONLINE_MS: 5 * 60 * 1000,
  STARTUP_GRACE_MS: 5 * 60 * 1000,
  RECORD_TTL_MS: 24 * 60 * 60 * 1000,
  TASK_WINDOW_MS: 48 * 60 * 60 * 1000,
  ACCEPT_TIMEOUT_MS: 10 * 60 * 1000,
  RESULT_GRACE_MS: 5 * 60 * 1000,
  MAX_BODY_BYTES: 4 * 1024,
  MAX_RECORDS_PER_PASSPORT: 20
});

const WORKER_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_FIELDS = {
  code_commit: 128,
  mode: 32,
  stage: 32,
  task_id: 128,
  date: 64,
  model: 200,
  outcome: 100,
  phase: 64
};

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function clipString(value, max) {
  if (typeof value !== 'string') return undefined;
  const s = value.trim();
  if (!s) return undefined;
  return s.length > max ? s.slice(0, max) : s;
}

function sanitizeStringList(value, maxItems, maxLen) {
  if (Array.isArray(value)) {
    const list = [];
    for (const item of value.slice(0, maxItems)) {
      const s = clipString(item, maxLen);
      if (s !== undefined) list.push(s);
    }
    return list;
  }
  return clipString(value, maxLen * maxItems);
}

function sanitizeTask(value) {
  if (!isPlainObject(value)) return undefined;
  const out = {};
  const id = clipString(value.id, MAX_FIELDS.task_id);
  if (id !== undefined) out.id = id;
  const mode = clipString(value.mode, MAX_FIELDS.mode);
  if (mode !== undefined) out.mode = mode;
  const stage = clipString(value.stage, MAX_FIELDS.stage);
  if (stage !== undefined) out.stage = stage;
  const startedAt = clipString(value.started_at, MAX_FIELDS.date);
  if (startedAt !== undefined) out.started_at = startedAt;
  const deadline = clipString(value.deadline, MAX_FIELDS.date);
  if (deadline !== undefined) out.deadline = deadline;
  return out;
}

function sanitizeHeartbeat(body) {
  if (!isPlainObject(body)) {
    return { ok: false, error: 'Body must be a JSON object' };
  }
  if (typeof body.worker_id !== 'string' || !WORKER_ID_RE.test(body.worker_id)) {
    return { ok: false, error: 'worker_id must be 1-64 chars [A-Za-z0-9._-]' };
  }
  const data = { worker_id: body.worker_id };

  const codeCommit = clipString(body.code_commit, MAX_FIELDS.code_commit);
  if (codeCommit !== undefined) data.code_commit = codeCommit;

  if (body.modes !== undefined) {
    const modes = sanitizeStringList(body.modes, 20, 64);
    if (modes !== undefined) data.modes = modes;
  }

  if (typeof body.state === 'string') {
    const state = body.state.trim();
    if (state === 'idle' || state === 'busy') data.state = state;
  }

  if (body.task !== undefined) {
    const task = sanitizeTask(body.task);
    if (task !== undefined) data.task = task;
  }

  const model = clipString(body.model, MAX_FIELDS.model);
  if (model !== undefined) data.model = model;

  const lastOutcome = clipString(body.last_outcome, MAX_FIELDS.outcome);
  if (lastOutcome !== undefined) data.last_outcome = lastOutcome;

  const lastOutcomeAt = clipString(body.last_outcome_at, MAX_FIELDS.date);
  if (lastOutcomeAt !== undefined) data.last_outcome_at = lastOutcomeAt;

  const lastLimitAt = clipString(body.last_limit_at, MAX_FIELDS.date);
  if (lastLimitAt !== undefined) data.last_limit_at = lastLimitAt;

  if (isPlainObject(body.merge)) {
    const merge = {};
    if (typeof body.merge.enabled === 'boolean') merge.enabled = body.merge.enabled;
    if (body.merge.phases !== undefined) {
      const phases = sanitizeStringList(body.merge.phases, 50, MAX_FIELDS.phase);
      if (phases !== undefined) merge.phases = phases;
    }
    if (Object.keys(merge).length > 0) data.merge = merge;
  }

  return { ok: true, data };
}

function computeOnline(lastSeenMs, nowMs, startedAtMs) {
  if (Number.isFinite(lastSeenMs) && nowMs - lastSeenMs <= THRESHOLDS.ONLINE_MS) return true;
  if (!Number.isFinite(startedAtMs) || nowMs - startedAtMs < THRESHOLDS.STARTUP_GRACE_MS) return 'unknown';
  return false;
}

function formatWorker(record, nowMs, startedAtMs) {
  const out = {};
  for (const key of Object.keys(record)) {
    if (key === '_lastSeenMs') continue;
    out[key] = record[key];
  }
  out.online = computeOnline(record._lastSeenMs, nowMs, startedAtMs);
  return out;
}

function createWorkerRegistry({ now = () => Date.now() } = {}) {
  const records = new Map();

  function keyFor(passport, workerId) {
    return `${passport}\u0000${workerId}`;
  }

  function prune(nowMs) {
    for (const [key, record] of records) {
      if (nowMs - record._lastSeenMs > THRESHOLDS.RECORD_TTL_MS) records.delete(key);
    }
  }

  function countForPassport(passport) {
    let count = 0;
    for (const record of records.values()) {
      if (record.passport === passport) count++;
    }
    return count;
  }

  function recordHeartbeat(passport, body, opts = {}) {
    if (typeof passport !== 'string' || !passport.trim()) {
      return { ok: false, status: 401, error: 'Unauthorized: valid API key required' };
    }
    const sanitized = sanitizeHeartbeat(body);
    if (!sanitized.ok) return { ok: false, status: 400, error: sanitized.error };

    const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : now();
    const startedAtMs = Number.isFinite(opts.startedAtMs) ? opts.startedAtMs : nowMs;
    prune(nowMs);

    const workerId = sanitized.data.worker_id;
    const key = keyFor(passport, workerId);
    const existing = records.get(key);
    if (!existing && countForPassport(passport) >= THRESHOLDS.MAX_RECORDS_PER_PASSPORT) {
      return { ok: false, status: 429, error: 'Too many workers for this passport' };
    }

    const record = {
      ...sanitized.data,
      passport,
      last_seen: new Date(nowMs).toISOString(),
      _lastSeenMs: nowMs
    };
    records.set(key, record);
    return { ok: true, worker: formatWorker(record, nowMs, startedAtMs) };
  }

  function listWorkers(nowMs, startedAtMs) {
    prune(nowMs);
    return Array.from(records.values())
      .map(r => formatWorker(r, nowMs, startedAtMs))
      .sort((a, b) => {
        if (a.passport !== b.passport) return a.passport < b.passport ? -1 : 1;
        if (a.worker_id !== b.worker_id) return a.worker_id < b.worker_id ? -1 : 1;
        return 0;
      });
  }

  function getStatus({ messages = [], nowMs, startedAtMs } = {}) {
    const t = Number.isFinite(nowMs) ? nowMs : now();
    const started = Number.isFinite(startedAtMs) ? startedAtMs : t;
    const workers = listWorkers(t, started);
    const tasks = computeTasks(messages, workers, { nowMs: t });
    return { workers, tasks };
  }

  function size() {
    return records.size;
  }

  return { recordHeartbeat, listWorkers, getStatus, size };
}

function parseTime(value) {
  if (typeof value !== 'string') return NaN;
  return Date.parse(value);
}

function normalizeTaskMode(meta) {
  if (!isPlainObject(meta)) return null;
  const raw = typeof meta.task === 'string' ? meta.task.trim().toLowerCase() : '';
  if (raw === 'worker' || raw === 'code') return raw;
  return null;
}

function findWorkerForTask(workers, taskId, taskTo) {
  let fallback = null;
  for (const w of workers) {
    if (!w || !w.task || w.task.id !== taskId) continue;
    if (w.passport === taskTo) return w;
    if (!fallback) fallback = w;
  }
  return fallback;
}

function computeTasks(messages, workers, { nowMs } = {}) {
  const all = Array.isArray(messages) ? messages : [];
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const cutoff = now - THRESHOLDS.TASK_WINDOW_MS;
  const workerList = Array.isArray(workers) ? workers : [];
  const claims = all.filter(m => m && m.kind === 'claim' && isPlainObject(m.meta));

  const tasks = [];
  for (const task of all) {
    if (!task || task.kind !== 'prompt') continue;
    const mode = normalizeTaskMode(task.meta);
    if (!mode) continue;
    const createdMs = parseTime(task.created_at);
    if (!Number.isFinite(createdMs) || createdMs < cutoff) continue;

    const acceptable = claims.filter(m =>
      m.from === task.to &&
      m.parent_id === task.id &&
      (m.meta.stage === 'accepted' || m.meta.stage === 'result')
    ).sort((a, b) => {
      const ta = parseTime(a.created_at);
      const tb = parseTime(b.created_at);
      return (Number.isFinite(ta) ? ta : 0) - (Number.isFinite(tb) ? tb : 0);
    });
    const acc = acceptable.find(m => m.meta.stage === 'accepted') || null;
    const res = acceptable.find(m => m.meta.stage === 'result') || null;

    const out = {
      id: task.id,
      mode,
      from: task.from != null ? task.from : null,
      to: task.to != null ? task.to : null,
      topic: task.topic != null ? task.topic : null,
      created_at: task.created_at || null
    };

    let state;
    let reason = null;
    if (res) {
      state = 'done';
      out.outcome = res.meta.outcome !== undefined ? res.meta.outcome : null;
      out.finished_at = res.created_at || null;
    } else if (acc) {
      const deadlineRaw = acc.meta.deadline;
      const deadlineMs = parseTime(deadlineRaw);
      if (Number.isFinite(deadlineMs) && now >= deadlineMs + THRESHOLDS.RESULT_GRACE_MS) {
        state = 'no_response';
        reason = 'deadline_exceeded';
      } else {
        state = 'accepted';
        reason = 'accepted';
      }
    } else if (now >= createdMs + THRESHOLDS.ACCEPT_TIMEOUT_MS) {
      state = 'no_response';
      reason = 'not_accepted';
    } else {
      state = 'queued';
    }

    out.state = state;
    if (acc) {
      out.accepted_at = acc.created_at || null;
      if (typeof acc.meta.deadline === 'string') out.deadline = acc.meta.deadline;
    }
    if (state === 'accepted' || state === 'no_response') {
      out.reason = reason;
      const w = findWorkerForTask(workerList, task.id, task.to);
      if (w) {
        out.worker_id = w.worker_id;
        out.worker_passport = w.passport;
        out.online = w.online;
      } else {
        out.worker_id = null;
        out.worker_passport = null;
        out.online = 'unknown';
      }
    }
    tasks.push(out);
  }

  tasks.sort((a, b) => {
    const ta = parseTime(a.created_at);
    const tb = parseTime(b.created_at);
    if (ta !== tb) return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
    return String(b.id).localeCompare(String(a.id));
  });
  return tasks;
}

module.exports = {
  THRESHOLDS,
  WORKER_ID_RE,
  sanitizeHeartbeat,
  computeOnline,
  computeTasks,
  createWorkerRegistry
};
