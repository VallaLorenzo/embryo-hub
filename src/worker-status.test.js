'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const ws = require('./worker-status.js');

const ROOT = path.join(__dirname, '..');
const T = ws.THRESHOLDS;
const NOW = Date.parse('2026-01-10T12:00:00.000Z');
const iso = ms => new Date(ms).toISOString();

function task(id, extra = {}) {
  return {
    id,
    topic: 'tasks',
    from: 'claude',
    to: 'worker-a',
    kind: 'prompt',
    created_at: iso(NOW - 60 * 1000),
    text: 'do work',
    meta: { task: 'worker', ...(extra.meta || {}) },
    ...extra,
    ...(extra.meta ? { meta: { task: 'worker', ...extra.meta } } : {})
  };
}

function claim(id, parent_id, from, stage, extra = {}) {
  return {
    id,
    parent_id,
    topic: 'tasks',
    from,
    to: 'claude',
    kind: 'claim',
    created_at: iso(NOW - 30 * 1000),
    text: 'claim',
    meta: { stage, ...(extra.meta || {}) },
    ...extra,
    ...(extra.meta ? { meta: { stage, ...extra.meta } } : {})
  };
}

// ===== registry unit tests =====

test('registry: accepts only known fields, passport from key, strings trimmed/truncated', () => {
  const reg = ws.createWorkerRegistry();
  const long = 'x'.repeat(500);
  const r = reg.recordHeartbeat('alpha', {
    worker_id: 'w.1_a-b',
    passport: 'spoofed',
    code_commit: `  ${long}  `,
    modes: [' worker ', 42, 'code'],
    state: 'busy',
    task: { id: ' t-1 ', mode: 'worker', stage: 'accepted', started_at: ' s ', deadline: ' d ', text: 'secret' },
    model: ' opencode/m ',
    last_outcome: ' ok ',
    last_outcome_at: ' 2026-01-01T00:00:00Z ',
    last_limit_at: ' 2026-01-01T00:00:00Z ',
    merge: { enabled: true, phases: [' idle ', 'merging'], secret: 'no' },
    secret: 'do-not-store',
    key: 'ak_x.secret'
  }, { nowMs: NOW, startedAtMs: NOW - 10000 });
  assert.strictEqual(r.ok, true);
  const w = r.worker;
  assert.strictEqual(w.passport, 'alpha');
  assert.strictEqual(w.worker_id, 'w.1_a-b');
  assert.strictEqual(w.code_commit.length, 128);
  assert.deepStrictEqual(w.modes, ['worker', 'code']);
  assert.strictEqual(w.state, 'busy');
  assert.deepStrictEqual(w.task, {
    id: 't-1', mode: 'worker', stage: 'accepted', started_at: 's', deadline: 'd'
  });
  assert.strictEqual(w.model, 'opencode/m');
  assert.strictEqual(w.last_outcome, 'ok');
  assert.strictEqual(w.last_outcome_at, '2026-01-01T00:00:00Z');
  assert.strictEqual(w.last_limit_at, '2026-01-01T00:00:00Z');
  assert.deepStrictEqual(w.merge, { enabled: true, phases: ['idle', 'merging'] });
  assert.deepStrictEqual(w.passport, 'alpha');
  assert.strictEqual(w.secret, undefined);
  assert.strictEqual(w.key, undefined);
  assert.strictEqual(w.last_seen, iso(NOW));
  assert.strictEqual(w.online, true);
});

test('registry: rejects invalid worker_id and ignores invalid state', () => {
  const reg = ws.createWorkerRegistry();
  for (const bad of [undefined, '', 'a b', 'a/b', 'x'.repeat(65), 123]) {
    const r = reg.recordHeartbeat('alpha', { worker_id: bad }, { nowMs: NOW });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.status, 400);
  }
  const ok = reg.recordHeartbeat('alpha', { worker_id: 'w1', state: 'sleeping', unknown: 'x' }, { nowMs: NOW });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.worker.state, undefined);
  assert.strictEqual(ok.worker.unknown, undefined);
});

test('registry: max 20 records per passport and 24h TTL pruning', () => {
  const reg = ws.createWorkerRegistry();
  for (let i = 0; i < T.MAX_RECORDS_PER_PASSPORT; i++) {
    assert.strictEqual(reg.recordHeartbeat('alpha', { worker_id: `w${i}` }, { nowMs: NOW }).ok, true);
  }
  const full = reg.recordHeartbeat('alpha', { worker_id: 'overflow' }, { nowMs: NOW });
  assert.strictEqual(full.ok, false);
  assert.strictEqual(full.status, 429);
  assert.strictEqual(reg.recordHeartbeat('beta', { worker_id: 'overflow' }, { nowMs: NOW }).ok, true);
  // Updating an existing record still works at the limit.
  assert.strictEqual(reg.recordHeartbeat('alpha', { worker_id: 'w0', state: 'idle' }, { nowMs: NOW + 1000 }).ok, true);
  // After 24h old records are removed (w0 was refreshed at NOW+1000, so it stays until then).
  const later = NOW + 1000 + T.RECORD_TTL_MS + 1;
  assert.strictEqual(reg.recordHeartbeat('alpha', { worker_id: 'fresh' }, { nowMs: later }).ok, true);
  assert.strictEqual(reg.size(), 1);
});

test('registry: online true/false/unknown with startup grace', () => {
  const reg = ws.createWorkerRegistry();
  reg.recordHeartbeat('alpha', { worker_id: 'w1' }, { nowMs: NOW, startedAtMs: NOW });
  const fresh = reg.listWorkers(NOW + 60 * 1000, NOW);
  assert.strictEqual(fresh[0].online, true);
  const stale = reg.listWorkers(NOW + T.ONLINE_MS + 1, NOW);
  assert.strictEqual(stale[0].online, false);
  // First 5 minutes after server start: missing/old pulse is unknown, not offline.
  const early = reg.listWorkers(NOW + T.ONLINE_MS + 1, NOW + T.ONLINE_MS);
  assert.strictEqual(early[0].online, 'unknown');
});

// ===== task states with fake time =====

test('tasks: queued, accepted, done, no_response (both reasons), foreign acc/res ignored', () => {
  const reg = ws.createWorkerRegistry();
  reg.recordHeartbeat('worker-a', {
    worker_id: 'w1',
    state: 'busy',
    task: { id: 't-accepted', mode: 'worker', stage: 'accepted' }
  }, { nowMs: NOW, startedAtMs: NOW - T.STARTUP_GRACE_MS * 2 });

  const messages = [
    // queued: no acc, 2 minutes old
    task('t-queued', { created_at: iso(NOW - 2 * 60 * 1000) }),
    // accepted: acc exists, deadline still in future; worker has it in pulse
    task('t-accepted', { created_at: iso(NOW - 20 * 60 * 1000) }),
    claim('acc-accepted', 't-accepted', 'worker-a', 'accepted', {
      created_at: iso(NOW - 15 * 60 * 1000),
      meta: { deadline: iso(NOW + 10 * 60 * 1000) }
    }),
    // done with outcome
    task('t-done', { created_at: iso(NOW - 30 * 60 * 1000), meta: { task: 'code' } }),
    claim('acc-done', 't-done', 'worker-a', 'accepted', {
      created_at: iso(NOW - 29 * 60 * 1000),
      meta: { deadline: iso(NOW - 10 * 60 * 1000) }
    }),
    claim('res-done', 't-done', 'worker-a', 'result', {
      created_at: iso(NOW - 25 * 60 * 1000),
      meta: { outcome: 'ok' }
    }),
    // no_response: not accepted within 10 minutes
    task('t-noacc', { created_at: iso(NOW - T.ACCEPT_TIMEOUT_MS) }),
    // no_response: accepted, deadline + 5min passed without res
    task('t-deadline', { created_at: iso(NOW - 30 * 60 * 1000) }),
    claim('acc-deadline', 't-deadline', 'worker-a', 'accepted', {
      created_at: iso(NOW - 25 * 60 * 1000),
      meta: { deadline: iso(NOW - T.RESULT_GRACE_MS) }
    }),
    // foreign acc/res from another passport must not count
    task('t-foreign', { created_at: iso(NOW - 20 * 60 * 1000) }),
    claim('acc-foreign', 't-foreign', 'mallory', 'accepted', {
      created_at: iso(NOW - 19 * 60 * 1000),
      meta: { deadline: iso(NOW + 60 * 60 * 1000) }
    }),
    claim('res-foreign', 't-foreign', 'mallory', 'result', {
      created_at: iso(NOW - 18 * 60 * 1000),
      meta: { outcome: 'ok' }
    }),
    // acc by addressee but wrong kind/parent/stage must not count
    { ...claim('acc-wrong-kind', 't-wrong', 'worker-a', 'accepted'), kind: 'critique' },
    task('t-wrong', { created_at: iso(NOW - 20 * 60 * 1000) }),
    // older than 48h: excluded entirely
    task('t-old', { created_at: iso(NOW - T.TASK_WINDOW_MS - 1) })
  ];
  const before = JSON.stringify(messages);
  const status = reg.getStatus({ messages, nowMs: NOW, startedAtMs: NOW - T.STARTUP_GRACE_MS * 2 });
  assert.strictEqual(JSON.stringify(messages), before, 'computing tasks must not mutate messages');

  const byId = Object.fromEntries(status.tasks.map(t => [t.id, t]));
  assert.strictEqual(byId['t-old'], undefined);
  assert.strictEqual(byId['t-queued'].state, 'queued');
  assert.strictEqual(byId['t-accepted'].state, 'accepted');
  assert.strictEqual(byId['t-accepted'].reason, 'accepted');
  assert.strictEqual(byId['t-accepted'].online, true);
  assert.strictEqual(byId['t-accepted'].worker_id, 'w1');
  assert.strictEqual(byId['t-done'].state, 'done');
  assert.strictEqual(byId['t-done'].outcome, 'ok');
  assert.strictEqual(byId['t-noacc'].state, 'no_response');
  assert.strictEqual(byId['t-noacc'].reason, 'not_accepted');
  assert.strictEqual(byId['t-noacc'].online, 'unknown');
  assert.strictEqual(byId['t-deadline'].state, 'no_response');
  assert.strictEqual(byId['t-deadline'].reason, 'deadline_exceeded');
  // foreign acc/res did not turn it into accepted/done: 20m old => not_accepted
  assert.strictEqual(byId['t-foreign'].state, 'no_response');
  assert.strictEqual(byId['t-foreign'].reason, 'not_accepted');
  assert.strictEqual(byId['t-wrong'].state, 'no_response');
});

test('tasks: boundary thresholds', () => {
  const reg = ws.createWorkerRegistry();
  const mk = (id, createdOffset, accOffset, deadlineOffset, resOffset) => {
    const out = [task(id, { created_at: iso(NOW + createdOffset) })];
    if (accOffset !== undefined) {
      out.push(claim('acc-' + id, id, 'worker-a', 'accepted', {
        created_at: iso(NOW + accOffset),
        meta: { deadline: iso(NOW + deadlineOffset) }
      }));
    }
    if (resOffset !== undefined) {
      out.push(claim('res-' + id, id, 'worker-a', 'result', {
        created_at: iso(NOW + resOffset),
        meta: { outcome: 'ok' }
      }));
    }
    return out;
  };
  const msgs = [
    ...mk('before10', -(T.ACCEPT_TIMEOUT_MS - 1), undefined),
    ...mk('at10', -T.ACCEPT_TIMEOUT_MS, undefined),
    ...mk('deadlineBeforeGrace', -1000000, -100000, -T.RESULT_GRACE_MS + 1),
    ...mk('deadlineAtGrace', -1000000, -100000, -T.RESULT_GRACE_MS)
  ];
  const status = reg.getStatus({ messages: msgs, nowMs: NOW, startedAtMs: NOW - 10000000 });
  const byId = Object.fromEntries(status.tasks.map(t => [t.id, t]));
  assert.strictEqual(byId.before10.state, 'queued');
  assert.strictEqual(byId.at10.state, 'no_response');
  assert.strictEqual(byId.deadlineBeforeGrace.state, 'accepted');
  assert.strictEqual(byId.deadlineAtGrace.state, 'no_response');
});

test('tasks: accepted/no_response online reflects worker pulse online or unknown', () => {
  const reg = ws.createWorkerRegistry();
  const started = NOW - T.STARTUP_GRACE_MS * 2;
  // worker pulse is stale (>5m) => online false for accepted task
  reg.recordHeartbeat('worker-a', {
    worker_id: 'stale',
    task: { id: 't-stale', mode: 'worker', stage: 'accepted' }
  }, { nowMs: NOW - T.ONLINE_MS - 1000, startedAtMs: started });
  // fresh worker for another task
  reg.recordHeartbeat('worker-a', {
    worker_id: 'fresh',
    task: { id: 't-fresh', mode: 'code', stage: 'accepted' }
  }, { nowMs: NOW - 1000, startedAtMs: started });
  const messages = [
    task('t-stale', { created_at: iso(NOW - 60000) }),
    claim('acc-stale', 't-stale', 'worker-a', 'accepted', {
      created_at: iso(NOW - 30000), meta: { deadline: iso(NOW + 600000) }
    }),
    task('t-fresh', { created_at: iso(NOW - 60000) }),
    claim('acc-fresh', 't-fresh', 'worker-a', 'accepted', {
      created_at: iso(NOW - 30000), meta: { deadline: iso(NOW + 600000) }
    })
  ];
  const status = reg.getStatus({ messages, nowMs: NOW, startedAtMs: started });
  const byId = Object.fromEntries(status.tasks.map(t => [t.id, t]));
  assert.strictEqual(byId['t-stale'].online, false);
  assert.strictEqual(byId['t-fresh'].online, true);
});

// ===== HTTP + MCP integration =====

const KEYS = JSON.stringify([
  { id: 'alpha', passport: 'alpha', aliases: [], key: 'ak_alpha.SECRETALPHA', scopes: ['read', 'write'], expires_at: null },
  { id: 'beta', passport: 'beta', aliases: [], key: 'ak_beta.SECRETBETA', scopes: ['read', 'write'], expires_at: null },
  { id: 'reader', passport: 'reader', aliases: [], key: 'ak_reader.SECRETREADER', scopes: ['read'], expires_at: null },
  { id: 'limited', passport: 'limited', aliases: [], key: 'ak_limited.SECRETLIMITED', scopes: ['read', 'write'], allowed_kinds: ['critique'], expires_at: null }
]);
const ALPHA = 'Bearer ak_alpha.SECRETALPHA';
const BETA = 'Bearer ak_beta.SECRETBETA';
const READER = 'Bearer ak_reader.SECRETREADER';
const LIMITED = 'Bearer ak_limited.SECRETLIMITED';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    s.on('error', reject);
  });
}

async function startServer() {
  const port = await freePort();
  const env = {
    PATH: process.env.PATH, PORT: String(port), AUTH_KEYS: KEYS,
    HUB_API_KEY: '', COORDINATOR_API_KEY: '', HUB_ALLOW_OPEN: '', DATABASE_URL: '', INVITE_SECRET: ''
  };
  const child = spawn(process.execPath, [
    '--require', path.join(ROOT, 'src/test-support/stub-pg.js'),
    path.join(ROOT, 'src/server.js')
  ], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += d; });
  let exited = false;
  child.on('exit', () => { exited = true; });
  const deadline = Date.now() + 8000;
  while (!/listening/.test(out) && !exited && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 25));
  }
  assert.ok(/listening/.test(out) && !exited, 'server did not start: ' + out);
  const url = `http://127.0.0.1:${port}`;
  async function call(method, pathname, key, body, rawBody) {
    const headers = { ...(key ? { Authorization: key } : {}), Accept: 'application/json' };
    let payload;
    if (rawBody !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = rawBody;
    } else if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(url + pathname, { method, headers, body: payload });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* ignore */ }
    return { status: res.status, json, text };
  }
  return {
    url,
    call,
    stop: () => new Promise(resolve => {
      if (exited) return resolve();
      child.on('exit', resolve);
      child.kill();
    })
  };
}

let srv;
before(async () => { srv = await startServer(); });
after(async () => { if (srv) await srv.stop(); });

test('HTTP: heartbeat requires write/claim permission; no key -> 401, read-only/allowed_kinds -> 403', async () => {
  assert.strictEqual((await srv.call('POST', '/workers/heartbeat', null, { worker_id: 'w1' })).status, 401);
  assert.strictEqual((await srv.call('GET', '/workers/status', null)).status, 401);
  assert.strictEqual((await srv.call('POST', '/workers/heartbeat', READER, { worker_id: 'w1' })).status, 403);
  assert.strictEqual((await srv.call('POST', '/workers/heartbeat', LIMITED, { worker_id: 'w1' })).status, 403);
  assert.strictEqual((await srv.call('GET', '/workers/status', READER)).status, 200);
  const bad = await srv.call('POST', '/workers/heartbeat', 'Bearer invalid', { worker_id: 'w1' });
  assert.strictEqual(bad.status, 401);
});

test('HTTP: heartbeat passport comes from key; spoof ignored; heartbeat not in messages feed', async () => {
  const before = await srv.call('GET', '/messages', READER);
  const countBefore = (before.json.messages || []).length;

  const r = await srv.call('POST', '/workers/heartbeat', ALPHA, {
    worker_id: 'alpha-1',
    passport: 'beta',
    authenticated_as: 'beta',
    secret: 'should-not-store',
    state: 'idle',
    task: { id: 't1', mode: 'worker', stage: 'accepted' }
  });
  assert.strictEqual(r.status, 200, r.text);
  assert.strictEqual(r.json.worker.passport, 'alpha');
  assert.strictEqual(r.json.worker.secret, undefined);
  assert.strictEqual(r.json.worker.passport, 'alpha');

  const status = await srv.call('GET', '/workers/status', READER);
  assert.strictEqual(status.status, 200);
  const a1 = status.json.workers.find(w => w.passport === 'alpha' && w.worker_id === 'alpha-1');
  assert.ok(a1);
  assert.strictEqual(a1.secret, undefined);
  assert.strictEqual(status.json.workers.some(w => w.passport === 'beta'), false);

  const after = await srv.call('GET', '/messages', READER);
  assert.strictEqual((after.json.messages || []).length, countBefore, 'heartbeat must not create messages');
});

test('HTTP: same passport two worker_ids and two passports are independent records', async () => {
  assert.strictEqual((await srv.call('POST', '/workers/heartbeat', ALPHA, { worker_id: 'alpha-2', state: 'busy' })).status, 200);
  assert.strictEqual((await srv.call('POST', '/workers/heartbeat', BETA, { worker_id: 'alpha-1', state: 'idle' })).status, 200);
  const status = await srv.call('GET', '/workers/status', READER);
  const records = status.json.workers.filter(w =>
    (w.passport === 'alpha' && w.worker_id === 'alpha-2') ||
    (w.passport === 'beta' && w.worker_id === 'alpha-1')
  );
  assert.strictEqual(records.length, 2);
  const alpha1 = status.json.workers.find(w => w.passport === 'alpha' && w.worker_id === 'alpha-1');
  assert.ok(alpha1, 'alpha/alpha-1 record remains after beta uses same worker_id');
});

test('HTTP: body > 4KB -> 413; invalid worker_id -> 400', async () => {
  const huge = JSON.stringify({ worker_id: 'big', model: 'x'.repeat(T.MAX_BODY_BYTES + 100) });
  const r = await srv.call('POST', '/workers/heartbeat', ALPHA, undefined, huge);
  assert.strictEqual(r.status, 413);
  const bad = await srv.call('POST', '/workers/heartbeat', ALPHA, { worker_id: 'bad id!' });
  assert.strictEqual(bad.status, 400);
  const status = await srv.call('GET', '/workers/status', READER);
  assert.strictEqual(status.json.workers.some(w => w.worker_id === 'big'), false);
});

test('HTTP + MCP: task states from real messages; foreign acc/res ignored; same response', async () => {
  // Task to alpha, accepted and finished by alpha => done.
  assert.strictEqual((await srv.call('POST', '/messages', BETA, {
    id: 'e2e-task-done', topic: 'tasks', to: 'alpha', kind: 'prompt', text: 'task', meta: { task: 'worker' }
  })).status, 201);
  assert.strictEqual((await srv.call('POST', '/messages', ALPHA, {
    id: 'e2e-acc-done', parent_id: 'e2e-task-done', topic: 'tasks', to: 'beta', kind: 'claim',
    text: 'acc', meta: { stage: 'accepted', deadline: new Date(Date.now() + 600000).toISOString() }
  })).status, 201);
  assert.strictEqual((await srv.call('POST', '/messages', ALPHA, {
    id: 'e2e-res-done', parent_id: 'e2e-task-done', topic: 'tasks', to: 'beta', kind: 'claim',
    text: 'res', meta: { stage: 'result', outcome: 'ok' }
  })).status, 201);

  // Task to alpha; foreign beta acc/res must not count -> still queued.
  assert.strictEqual((await srv.call('POST', '/messages', BETA, {
    id: 'e2e-task-foreign', topic: 'tasks', to: 'alpha', kind: 'prompt', text: 'task', meta: { task: 'code' }
  })).status, 201);
  assert.strictEqual((await srv.call('POST', '/messages', BETA, {
    id: 'e2e-acc-foreign', parent_id: 'e2e-task-foreign', topic: 'tasks', to: 'beta', kind: 'claim',
    text: 'acc', meta: { stage: 'accepted', deadline: new Date(Date.now() + 600000).toISOString() }
  })).status, 201);
  assert.strictEqual((await srv.call('POST', '/messages', BETA, {
    id: 'e2e-res-foreign', parent_id: 'e2e-task-foreign', topic: 'tasks', to: 'beta', kind: 'claim',
    text: 'res', meta: { stage: 'result', outcome: 'ok' }
  })).status, 201);

  const http = await srv.call('GET', '/workers/status', READER);
  assert.strictEqual(http.status, 200);
  const byId = Object.fromEntries(http.json.tasks.map(t => [t.id, t]));
  assert.strictEqual(byId['e2e-task-done'].state, 'done');
  assert.strictEqual(byId['e2e-task-done'].outcome, 'ok');
  assert.strictEqual(byId['e2e-task-foreign'].state, 'queued');

  const mcp = await srv.call('POST', '/mcp', READER, {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'hub_get_worker_status', arguments: {} }
  });
  assert.strictEqual(mcp.status, 200);
  assert.ok(!mcp.json.error, mcp.text);
  const payload = JSON.parse(mcp.json.result.content[0].text);
  assert.deepStrictEqual(payload.workers, http.json.workers);
  assert.deepStrictEqual(payload.tasks, http.json.tasks);
});
