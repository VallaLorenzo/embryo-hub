'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const { spawn } = require('node:child_process');

const worker = require('../scripts/hub-worker.js');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-worker-hb-test-'));

const KEY_DEEPSEEK = 'ak_deepseek.SECRETDEEPSEEK';
const KEY_CLAUDE = 'ak_claude.SECRETCLAUDE';
const OC_PASSWORD = 'test-opencode-pass';
const HUB_KEYS = JSON.stringify([
  { id: 'deepseek', passport: 'deepseek', aliases: [], key: KEY_DEEPSEEK, scopes: ['read', 'write'], expires_at: null },
  { id: 'claude', passport: 'claude', aliases: [], key: KEY_CLAUDE, scopes: ['read', 'write'], expires_at: null }
]);

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => constAddr());
    function constAddr() {
      const { port } = s.address();
      s.close(() => resolve(port));
    }
  });
}

function sendJson(res, status, obj) {
  if (res.writableEnded) return;
  const data = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(data);
}

async function startHub() {
  const port = await freePort();
  const env = {
    PATH: process.env.PATH,
    PORT: String(port),
    AUTH_KEYS: HUB_KEYS,
    HUB_API_KEY: '',
    COORDINATOR_API_KEY: '',
    HUB_ALLOW_OPEN: '',
    DATABASE_URL: '',
    INVITE_SECRET: ''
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
  assert.ok(/listening/.test(out) && !exited, 'hub did not start: ' + out);
  const url = `http://127.0.0.1:${port}`;
  async function call(method, pathname, key, body) {
    const res = await fetch(url + pathname, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* ignore */ }
    return { status: res.status, json, text };
  }
  return {
    url,
    port,
    post: (key, msg) => call('POST', '/messages', key, msg),
    get: (key, p) => call('GET', p, key),
    stop: () => new Promise(resolve => {
      if (exited) return resolve();
      child.on('exit', resolve);
      child.kill();
    })
  };
}

function startFakeOpencode({ delayMs = 600, reply = 'готово' } = {}) {
  const state = { sessions: 0, seq: 0, sessionsMap: new Map(), timers: [] };
  const expectedAuth = 'Basic ' + Buffer.from(`opencode:${OC_PASSWORD}`).toString('base64');
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (req.headers.authorization !== expectedAuth) return sendJson(res, 401, { error: 'unauthorized' });
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { /* ignore */ }
      const pathname = req.url.split('?')[0];
      if (req.method === 'GET' && pathname === '/global/health') {
        return sendJson(res, 200, { healthy: true, version: 'test' });
      }
      if (req.method === 'GET' && pathname === '/config') {
        return sendJson(res, 200, { model: 'opencode/fake-model' });
      }
      if (req.method === 'GET' && pathname === '/mcp') {
        return sendJson(res, 200, {});
      }
      if (req.method === 'POST' && pathname === '/session') {
        state.sessions++;
        const id = `ses_${++state.seq}`;
        state.sessionsMap.set(id, { id, status: { type: 'idle' }, messages: [], aborted: false });
        return sendJson(res, 200, { id });
      }
      if (req.method === 'GET' && pathname === '/session/status') {
        const map = {};
        for (const [sid, session] of state.sessionsMap) map[sid] = session.status;
        return sendJson(res, 200, map);
      }
      let m = pathname.match(/^\/session\/([^/]+)\/prompt_async$/);
      if (req.method === 'POST' && m) {
        const session = state.sessionsMap.get(m[1]);
        if (!session) return sendJson(res, 404, { error: 'not found' });
        const now = Date.now();
        session.messages.push({
          info: { id: 'msg_u', sessionID: m[1], role: 'user', time: { created: now } },
          parts: body && Array.isArray(body.parts) ? body.parts : []
        });
        session.status = { type: 'busy' };
        const timer = setTimeout(() => {
          if (session.aborted) return;
          session.messages.push({
            info: {
              role: 'assistant', modelID: 'fake-model', providerID: 'opencode',
              cost: 0, tokens: { total: 1, input: 1, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              time: { created: Date.now(), completed: Date.now() }, finish: 'stop'
            },
            parts: [{ type: 'text', text: reply }]
          });
          session.status = { type: 'idle' };
        }, delayMs);
        state.timers.push(timer);
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === 'GET' && /^\/session\/[^/]+\/message$/.test(pathname)) {
        const sid = pathname.split('/')[2];
        const session = state.sessionsMap.get(sid);
        if (!session) return sendJson(res, 404, { error: 'not found' });
        return sendJson(res, 200, session.messages);
      }
      m = pathname.match(/^\/session\/([^/]+)\/abort$/);
      if (req.method === 'POST' && m) {
        const session = state.sessionsMap.get(m[1]);
        if (session) {
          session.aborted = true;
          session.status = { type: 'idle' };
        }
        return sendJson(res, 200, true);
      }
      return sendJson(res, 404, { error: 'not found' });
    });
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        state,
        stop: () => new Promise(done => {
          for (const t of state.timers) clearTimeout(t);
          server.close(() => done());
          if (server.closeAllConnections) server.closeAllConnections();
        })
      });
    });
  });
}

function startProxy(targetPort, { heartbeatStatus = 404, heartbeatBodies = [] } = {}) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const pathname = req.url.split('?')[0];
      if (pathname === '/workers/heartbeat') {
        try { heartbeatBodies.push(JSON.parse(body.toString('utf8'))); } catch { /* ignore */ }
        return sendJson(res, heartbeatStatus, { error: 'heartbeat unavailable' });
      }
      const headers = { ...req.headers };
      delete headers.host;
      headers.host = `127.0.0.1:${targetPort}`;
      headers['content-length'] = String(body.length);
      const up = http.request({
        host: '127.0.0.1', port: targetPort, path: req.url, method: req.method, headers
      }, upRes => {
        res.writeHead(upRes.statusCode, upRes.headers);
        upRes.pipe(res);
      });
      up.on('error', err => sendJson(res, 502, { error: err.message }));
      if (body.length) up.write(body);
      up.end();
    });
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        heartbeatBodies,
        stop: () => new Promise(done => {
          server.close(() => done());
          if (server.closeAllConnections) server.closeAllConnections();
        })
      });
    });
  });
}

let stateSeq = 0;
function spawnWorker(hubUrl, ocUrl, env = {}, args = ['--once']) {
  const stateFile = env.WORKER_STATE_FILE || path.join(TMP, `state-${process.pid}-${++stateSeq}.json`);
  const childEnv = {
    PATH: process.env.PATH,
    HUB_URL: hubUrl,
    HUB_API_KEY: KEY_DEEPSEEK,
    WORKER_AGENT: 'deepseek',
    TASK_AUTHORS: 'claude',
    OPENCODE_URL: ocUrl,
    OPENCODE_SERVER_PASSWORD: OC_PASSWORD,
    OPENCODE_MODEL: 'opencode/fake-model',
    TASK_TIMEOUT_MS: '5000',
    HUB_RETRY_DELAYS_MS: '5,5',
    HUB_HTTP_TIMEOUT_MS: '2000',
    OPENCODE_HTTP_TIMEOUT_MS: '2000',
    OPENCODE_POLL_INTERVAL_MS: '50',
    WORKER_STATE_FILE: stateFile,
    ...env
  };
  const child = spawn(process.execPath, [path.join(ROOT, 'scripts/hub-worker.js'), ...args], {
    cwd: ROOT,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', d => { stdout += d; });
  child.stderr.on('data', d => { stderr += d; });
  const done = new Promise(resolve => {
    let killed = false;
    const timer = setTimeout(() => { killed = true; child.kill('SIGKILL'); }, 15000);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, killed, stdout, stderr });
    });
  });
  return { child, done, stdout: () => stdout, stderr: () => stderr };
}

async function seedTask(hub, id, text = 'Задача') {
  const r = await hub.post(KEY_CLAUDE, {
    id, parent_id: null, topic: 'hub-worker', to: 'deepseek',
    kind: 'prompt', text, meta: { task: 'worker' }
  });
  assert.strictEqual(r.status, 201, r.text);
}

async function waitFor(fn, timeoutMs = 6000, stepMs = 30) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await new Promise(r => setTimeout(r, stepMs));
  }
  return last;
}

after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('unit: WORKER_ID default from hostname is sanitized; env WORKER_ID respected', () => {
  const sanitize = worker.sanitizeWorkerId;
  assert.strictEqual(sanitize('host name/With:Bad*Chars'), 'host-name-With-Bad-Chars');
  assert.strictEqual(sanitize(''), 'worker');
  assert.ok(sanitize('a'.repeat(100)).length <= 64);
  assert.ok(/^[A-Za-z0-9._-]{1,64}$/.test(sanitize(os.hostname())));

  const base = {
    HUB_API_KEY: 'k',
    OPENCODE_URL: 'http://127.0.0.1:4096',
    OPENCODE_SERVER_PASSWORD: 'p'
  };
  const cfgDefault = worker.loadConfig(base);
  assert.ok(/^[A-Za-z0-9._-]{1,64}$/.test(cfgDefault.workerId));
  assert.strictEqual(cfgDefault.workerId, sanitize(os.hostname()));
  const cfgCustom = worker.loadConfig({ ...base, WORKER_ID: 'my worker/1' });
  assert.strictEqual(cfgCustom.workerId, 'my-worker-1');
  assert.strictEqual(cfgCustom.heartbeatIntervalMs, 60 * 1000);
  const cfgFast = worker.loadConfig({ ...base, WORKER_HEARTBEAT_INTERVAL_MS: '50' });
  assert.strictEqual(cfgFast.heartbeatIntervalMs, 50);
});

test('unit: heartbeat payload has only safe fields and stop() does not hang on unreachable endpoint', async () => {
  const deadPort = await freePort();
  const logs = [];
  const cfg = {
    hubUrl: `http://127.0.0.1:${deadPort}`,
    hubKey: 'SECRET_KEY_SHOULD_NOT_LEAK',
    workerId: 'w-unit',
    heartbeatIntervalMs: 30,
    hubHttpTimeoutMs: 200,
    codeEnabled: false,
    opencodeModel: 'opencode/model',
    codeModel: null
  };
  const hb = worker.createHeartbeatController(cfg, {
    intervalMs: 30,
    log: (...a) => logs.push(a.join(' '))
  });
  hb.onAccept({
    id: 'task-1',
    mode: 'worker',
    started_at: new Date().toISOString(),
    deadline: new Date(Date.now() + 60000).toISOString()
  });
  const payload = hb.buildPayload();
  const allowedKeys = ['code_commit', 'merge', 'model', 'modes', 'state', 'task', 'worker_id'];
  assert.ok(Object.keys(payload).every(k => allowedKeys.includes(k)));
  assert.strictEqual(payload.worker_id, 'w-unit');
  assert.strictEqual(payload.state, 'busy');
  assert.strictEqual(payload.task.id, 'task-1');
  const text = JSON.stringify(payload);
  assert.ok(!text.includes('SECRET_KEY_SHOULD_NOT_LEAK'));
  assert.ok(!text.includes('test-opencode-pass'));
  assert.ok(!text.includes('/home/'));

  hb.start();
  await new Promise(r => setTimeout(r, 120));
  const started = Date.now();
  await hb.stop();
  assert.ok(Date.now() - started < 1000, 'stop() must not hang because of timers/fetch');
  // Error log is throttled (at most one message within 10 minutes).
  assert.strictEqual(logs.filter(l => /heartbeat failed/.test(l)).length, 1);
});

test('e2e: heartbeat during long task shows busy task and immediate finish outcome', async () => {
  const hub = await startHub();
  const oc = await startFakeOpencode({ delayMs: 700, reply: 'длинный ответ' });
  try {
    await seedTask(hub, 'task-long-hb', 'long task');
    const handle = spawnWorker(hub.url, oc.url, {
      WORKER_ID: 'worker-one',
      WORKER_HEARTBEAT_INTERVAL_MS: '60'
    }, ['--once']);

    const busy = await waitFor(async () => {
      const st = await hub.get(KEY_CLAUDE, '/workers/status');
      if (st.status !== 200) return null;
      const w = st.json.workers.find(x => x.passport === 'deepseek' && x.worker_id === 'worker-one');
      if (w && w.state === 'busy' && w.task && w.task.id === 'task-long-hb') return w;
      return null;
    }, 5000, 40);
    assert.ok(busy, 'heartbeat with busy task must be visible while task is running');
    assert.strictEqual(busy.online, true);
    assert.strictEqual(busy.task.mode, 'worker');
    assert.strictEqual(busy.task.stage, 'accepted');

    const res = await handle.done;
    assert.strictEqual(res.code, 0, res.stdout + res.stderr);

    const final = await waitFor(async () => {
      const st = await hub.get(KEY_CLAUDE, '/workers/status');
      const w = st.json.workers.find(x => x.passport === 'deepseek' && x.worker_id === 'worker-one');
      if (w && w.state === 'idle' && w.last_outcome === 'ok') return w;
      return null;
    }, 2000, 40);
    assert.ok(final, 'finish heartbeat must be delivered before --once exits');
    assert.ok(!final.task || !final.task.id, 'task must be cleared after finish');
    assert.ok(!Number.isNaN(Date.parse(final.last_outcome_at)));
    assert.strictEqual(final.online, true);
  } finally {
    await oc.stop();
    await hub.stop();
  }
});

test('e2e: 404 heartbeat does not affect task, logs throttled, payload has no secrets/texts/paths', async () => {
  const hub = await startHub();
  const oc = await startFakeOpencode({ delayMs: 350, reply: 'ответ при 404 пульсе' });
  const heartbeatBodies = [];
  const proxy = await startProxy(hub.port, { heartbeatStatus: 404, heartbeatBodies });
  try {
    const taskText = 'SECRET_TASK_TEXT_XYZ';
    await seedTask(hub, 'task-404-hb', taskText);
    const res = await spawnWorker(proxy.url, oc.url, {
      WORKER_ID: 'proxy-worker',
      WORKER_HEARTBEAT_INTERVAL_MS: '40'
    }, ['--once']).done;
    assert.strictEqual(res.code, 0, res.stdout + res.stderr);

    const status = await hub.get(KEY_CLAUDE, '/workers/status');
    const task = status.json.tasks.find(t => t.id === 'task-404-hb');
    assert.ok(task);
    assert.strictEqual(task.state, 'done');
    assert.strictEqual(task.outcome, 'ok');

    const out = res.stdout + res.stderr;
    const failures = out.split('\n').filter(l => l.includes('heartbeat failed'));
    assert.strictEqual(failures.length, 1, 'heartbeat failure must be logged at most once per 10 min: ' + out);

    assert.ok(heartbeatBodies.length >= 2, 'worker should send immediate heartbeats');
    const allowed = new Set([
      'worker_id', 'code_commit', 'modes', 'state', 'task', 'model',
      'last_outcome', 'last_outcome_at', 'last_limit_at', 'merge'
    ]);
    const allText = JSON.stringify(heartbeatBodies);
    assert.ok(!allText.includes(KEY_DEEPSEEK), 'API key must not be sent in heartbeat body');
    assert.ok(!allText.includes(OC_PASSWORD), 'password must not be sent');
    assert.ok(!allText.includes(taskText), 'task text must not be sent');
    assert.ok(!allText.includes('STATE_FILE_PATH_SENTINEL'));
    for (const b of heartbeatBodies) {
      for (const k of Object.keys(b)) assert.ok(allowed.has(k), 'unexpected heartbeat field: ' + k);
      assert.strictEqual(b.worker_id, 'proxy-worker');
    }
  } finally {
    await proxy.stop();
    await oc.stop();
    await hub.stop();
  }
});
