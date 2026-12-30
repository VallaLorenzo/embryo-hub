'use strict';
// src/hub-worker.test.js
// Тесты scripts/hub-worker.js: юнит-функции + e2e против настоящего src/server.js
// с stub-pg и поддельным OpenCode HTTP-сервером (V1 API) на 127.0.0.1.
// ТЗ: task-hub-worker-1.

const { test, after } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const worker = require('../scripts/hub-worker.js');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-worker-test-'));

const KEY_DEEPSEEK = 'ak_deepseek.SECRETDEEPSEEK';
const KEY_CLAUDE = 'ak_claude.SECRETCLAUDE';
const KEY_MALLORY = 'ak_mallory.SECRETMALLORY';
const OC_PASSWORD = 'test-opencode-pass';

const HUB_KEYS = JSON.stringify([
  { id: 'deepseek', passport: 'deepseek', aliases: [], key: KEY_DEEPSEEK, scopes: ['read', 'write'], expires_at: null },
  { id: 'claude', passport: 'claude', aliases: [], key: KEY_CLAUDE, scopes: ['read', 'write'], expires_at: null },
  { id: 'mallory', passport: 'mallory', aliases: [], key: KEY_MALLORY, scopes: ['read', 'write'], expires_at: null }
]);

function zeroTokens() {
  return { total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    s.on('error', reject);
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
  const clean = {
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
  ], { cwd: ROOT, env: clean, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += d; });
  let exited = false;
  child.on('exit', () => { exited = true; });
  const deadline = Date.now() + 8000;
  while (!/listening/.test(out) && !exited && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 25));
  }
  assert.ok(/listening/.test(out) && !exited, 'hub server did not start: ' + out);

  const url = `http://127.0.0.1:${port}`;
  async function request(method, pathname, key, body) {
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
    post: (key, msg) => request('POST', '/messages', key, msg),
    get: (key, pathname) => request('GET', pathname, key),
    async messages(key, query) {
      const r = await request('GET', '/messages?' + new URLSearchParams(query).toString(), key);
      assert.strictEqual(r.status, 200, 'GET /messages failed: ' + r.text);
      return r.json.messages;
    },
    async allOwnClaimsFromDeepseek() {
      // stub-pg возвращает все строки независимо от фильтров; фильтруем локально.
      const list = await this.messages(KEY_DEEPSEEK, { from: 'deepseek', kind: 'claim' });
      return list.filter(m => m.from === 'deepseek' && m.kind === 'claim');
    },
    stop: () => new Promise(resolve => {
      if (exited) return resolve();
      child.on('exit', resolve);
      child.kill();
    })
  };
}

function startFakeOpencode(opts = {}) {
  const state = {
    mode: opts.mode || 'success',
    aborts: 0,
    abortedSessions: [],
    sessions: 0,
    messages: 0,
    sessionSeq: 0,
    sessionsMap: new Map(),
    timers: []
  };
  const requests = [];
  const expectedAuth = 'Basic ' + Buffer.from(`opencode:${opts.password || OC_PASSWORD}`).toString('base64');

  function addAssistant(session, overrides, parts) {
    const now = Date.now();
    const info = {
      role: 'assistant',
      modelID: session.modelID || opts.modelID || 'fake-model',
      providerID: 'opencode',
      cost: 0,
      tokens: zeroTokens(),
      time: { created: now, completed: now },
      finish: 'stop',
      ...overrides
    };
    session.messages.push({ info, parts: Array.isArray(parts) ? parts : [] });
  }

  function applyMode(session, mode) {
    const now = Date.now();
    if (mode === 'slow-success') {
      session.status = { type: 'busy' };
      const delay = Math.max(1, Number(opts.delayMs) || 200);
      const timer = setTimeout(() => {
        if (session.aborted) return;
        addAssistant(session, {
          cost: 0.002,
          tokens: { total: 20, input: 12, output: 8, reasoning: 0, cache: { read: 0, write: 0 } }
        }, [{ type: 'text', text: opts.reply || 'готово' }]);
        session.status = { type: 'idle' };
      }, delay);
      state.timers.push(timer);
      return;
    }
    if (mode === 'hang') {
      session.status = { type: 'busy' };
      return;
    }
    if (mode === 'limit-retry') {
      session.status = {
        type: 'retry',
        attempt: 1,
        next: now + 1000,
        message: 'Free usage exceeded: free_tier_limit',
        action: {
          reason: 'free_tier_limit',
          provider: 'opencode',
          title: 'Free usage exceeded',
          message: 'Free usage exceeded: free_tier_limit',
          label: 'Free usage exceeded'
        }
      };
      return;
    }
    if (mode === 'limit') {
      addAssistant(session, {
        error: { name: 'APIError', data: { message: 'Free usage exceeded: free_tier_limit', statusCode: 429, isRetryable: false } }
      }, []);
      session.status = { type: 'idle' };
      return;
    }
    if (mode === 'limit-output') {
      addAssistant(session, { error: { name: 'MessageOutputLengthError', data: {} } }, []);
      session.status = { type: 'idle' };
      return;
    }
    if (mode === 'context-overflow') {
      addAssistant(session, { error: { name: 'ContextOverflowError', data: { message: 'context too long' } } }, []);
      session.status = { type: 'idle' };
      return;
    }
    if (mode === 'error') {
      addAssistant(session, { error: { name: 'UnknownError', data: { message: 'boom' } } }, []);
      session.status = { type: 'idle' };
      return;
    }
    if (mode === 'empty') {
      addAssistant(session, { cost: 0.001 }, []);
      session.status = { type: 'idle' };
      return;
    }
    if (mode === 'multi-step') {
      addAssistant(session, {
        cost: 0.001,
        tokens: { total: 99, input: 99, output: 99, reasoning: 99, cache: { read: 99, write: 99 } },
        finish: 'tool-calls'
      }, [
        {
          type: 'step-finish',
          reason: 'tool-calls',
          cost: 0.001,
          tokens: { total: 10, input: 6, output: 4, reasoning: 0, cache: { read: 1, write: 0 } }
        }
      ]);
      addAssistant(session, {
        cost: 0.002,
        tokens: { total: 999, input: 999, output: 999, reasoning: 999, cache: { read: 999, write: 999 } },
        finish: 'stop'
      }, [
        {
          type: 'step-finish',
          reason: 'stop',
          cost: 0.002,
          tokens: { total: 20, input: 12, output: 8, reasoning: 1, cache: { read: 2, write: 1 } }
        },
        { type: 'text', text: opts.reply || 'многошаговый ответ' }
      ]);
      session.status = { type: 'idle' };
      return;
    }
    addAssistant(session, {
      cost: 0.002,
      tokens: { total: 20, input: 12, output: 8, reasoning: 0, cache: { read: 0, write: 0 } }
    }, [{ type: 'text', text: opts.reply || 'готово' }]);
    session.status = { type: 'idle' };
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { /* keep null */ }
      const rec = {
        method: req.method,
        url: req.url,
        body,
        authOk: req.headers.authorization === expectedAuth
      };
      requests.push(rec);
      if (!rec.authOk) return sendJson(res, 401, { error: 'unauthorized' });

      const pathname = req.url.split('?')[0];
      if (req.method === 'GET' && pathname === '/global/health') {
        return sendJson(res, 200, { healthy: true, version: opts.version || '1.19.6' });
      }
      if (req.method === 'GET' && pathname === '/config') {
        return sendJson(res, 200, { model: opts.configModel === undefined ? 'opencode/fake-model' : opts.configModel });
      }
      if (req.method === 'GET' && pathname === '/mcp') {
        return sendJson(res, 200, opts.mcpStatus === undefined ? {} : opts.mcpStatus);
      }
      if (req.method === 'POST' && pathname === '/session') {
        state.sessions++;
        const id = `ses_test_${++state.sessionSeq}`;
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
        state.messages++;
        const session = state.sessionsMap.get(m[1]);
        if (!session) return sendJson(res, 404, { error: 'not found' });
        let chosenModel = body && body.model ? body.model : null;
        if (!chosenModel && body && body.agent && opts.agentModel) {
          chosenModel = { providerID: 'opencode', modelID: opts.agentModel };
        }
        if (chosenModel && typeof chosenModel.modelID === 'string') session.modelID = chosenModel.modelID;
        session.messages.push({
          info: {
            id: `msg_user_${state.messages}`,
            sessionID: m[1],
            role: 'user',
            time: { created: Date.now() },
            agent: (body && body.agent) || 'build',
            model: chosenModel || { providerID: 'opencode', modelID: 'fake-model' }
          },
          parts: body && Array.isArray(body.parts) ? body.parts : []
        });
        applyMode(session, state.mode);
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
        state.aborts++;
        state.abortedSessions.push(m[1]);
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
        requests,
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

function startProxy(targetPort) {
  const state = { failOutcomePosts: true, failAll: false, failFirstAccResponse: false, rejectIds: new Set(), calls: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      let parsed = null;
      try { parsed = body.length ? JSON.parse(body.toString('utf8')) : null; } catch { /* ignore */ }
      state.calls.push({ method: req.method, url: req.url, body: parsed });
      const pathname = req.url.split('?')[0];
      if (state.failAll) {
        return sendJson(res, 503, { error: 'hub unavailable (proxy)' });
      }
      if (state.rejectIds && parsed && typeof parsed.id === 'string' && state.rejectIds.has(parsed.id)) {
        return sendJson(res, 400, { error: 'rejected by proxy' });
      }
      if (state.failOutcomePosts && req.method === 'POST' && pathname === '/messages' &&
          parsed && typeof parsed.id === 'string' && parsed.id.startsWith('res-')) {
        return sendJson(res, 503, { error: 'hub unavailable for outcome (proxy)' });
      }
      const failAccResponse = state.failFirstAccResponse && req.method === 'POST' && pathname === '/messages' &&
        parsed && typeof parsed.id === 'string' && parsed.id.startsWith('acc-');
      const headers = { ...req.headers };
      delete headers.host;
      headers.host = `127.0.0.1:${targetPort}`;
      headers['content-length'] = String(body.length);
      const up = http.request({
        host: '127.0.0.1', port: targetPort, path: req.url, method: req.method, headers
      }, upRes => {
        if (failAccResponse) {
          state.failFirstAccResponse = false;
          upRes.resume();
          upRes.on('end', () => sendJson(res, 503, { error: 'acc response lost (proxy)' }));
          return;
        }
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
        state,
        stop: () => new Promise(done => {
          server.close(() => done());
          if (server.closeAllConnections) server.closeAllConnections();
        })
      });
    });
  });
}

let stateCounter = 0;
function spawnWorker(hubUrl, ocUrl, env = {}, args = ['--once']) {
  const stateFile = env.WORKER_STATE_FILE || path.join(TMP, `state-${process.pid}-${++stateCounter}.json`);
  const childEnv = {
    PATH: process.env.PATH,
    HUB_URL: hubUrl,
    HUB_API_KEY: KEY_DEEPSEEK,
    WORKER_AGENT: 'deepseek',
    TASK_AUTHORS: 'claude',
    OPENCODE_URL: ocUrl,
    OPENCODE_SERVER_PASSWORD: OC_PASSWORD,
    OPENCODE_MODEL: 'opencode/fake-model',
    TASK_TIMEOUT_MS: '2000',
    HUB_RETRY_DELAYS_MS: '5,5',
    HUB_HTTP_TIMEOUT_MS: '2000',
    OPENCODE_HTTP_TIMEOUT_MS: '2000',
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
    const timer = setTimeout(() => { killed = true; child.kill('SIGKILL'); }, 12000);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, killed, stdout, stderr, stateFile });
    });
  });
  return { child, stateFile, done, stdout: () => stdout, stderr: () => stderr };
}

async function runWorker(hubUrl, ocUrl, env = {}, args = ['--once']) {
  return spawnWorker(hubUrl, ocUrl, env, args).done;
}

function readPendingFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

async function setup(opts = {}) {
  const hub = await startHub();
  const oc = await startFakeOpencode(opts);
  const cleanup = async () => {
    try { await oc.stop(); } catch { /* ignore */ }
    try { await hub.stop(); } catch { /* ignore */ }
  };
  return { hub, oc, cleanup };
}

async function seedTask(hub, { id, key = KEY_CLAUDE, to = 'deepseek', text = 'Задача', topic = 'hub-worker', meta = { task: 'worker' } }) {
  const r = await hub.post(key, { id, parent_id: null, topic, to, kind: 'prompt', text, meta });
  assert.strictEqual(r.status, 201, `seed task ${id} failed: ${r.text}`);
  return r.json;
}

async function findClaim(hub, id) {
  const claims = await hub.allOwnClaimsFromDeepseek();
  return claims.find(m => m.id === id) || null;
}

function requiredResultMeta(m) {
  assert.ok(m && m.meta, 'result meta missing');
  for (const key of ['stage', 'outcome', 'nonce', 'model', 'opencode_version', 'started_at', 'finished_at', 'attempts', 'tokens', 'cost']) {
    assert.ok(Object.prototype.hasOwnProperty.call(m.meta, key), `meta.${key} missing`);
  }
  assert.strictEqual(m.meta.stage, 'result');
}

after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ===================== Unit tests =====================

test('unit: replyId keeps short ids and hashes long ids deterministically', () => {
  assert.strictEqual(worker.replyId('acc-', 'task-1'), 'acc-task-1');
  assert.strictEqual(worker.replyId('res-', 'task-1'), 'res-task-1');
  const at64 = 'a'.repeat(60);
  assert.strictEqual(worker.replyId('acc-', at64), 'acc-' + at64);
  const longId = 'task-' + 'x'.repeat(100);
  const a1 = worker.replyId('acc-', longId);
  const a2 = worker.replyId('acc-', longId);
  assert.strictEqual(a1, a2);
  assert.ok(a1.length <= 64, 'acc id must be <=64 chars');
  assert.ok(a1.startsWith('acc-'));
  const expectedHash = crypto.createHash('sha256').update(longId).digest('hex').slice(0, 40);
  assert.strictEqual(a1, 'acc-' + expectedHash);
  assert.strictEqual(worker.replyId('res-', longId), 'res-' + expectedHash);
  assert.notStrictEqual(worker.replyId('acc-', longId), worker.replyId('res-', longId));
});

test('unit: truncateText caps at 8000 chars and marks truncation', () => {
  const short = 'привет';
  assert.strictEqual(worker.truncateText(short, 8000), short);
  const long = 'я'.repeat(9000);
  const out = worker.truncateText(long, 8000);
  assert.ok(out.length <= 8000, `length=${out.length}`);
  assert.ok(out.includes('обрезано'));
  const exact = 'b'.repeat(8000);
  assert.strictEqual(worker.truncateText(exact, 8000), exact);
});

test('unit: OPENCODE_URL допускается только http://127.0.0.1', () => {
  assert.strictEqual(worker.assertLoopbackUrl('http://127.0.0.1:4096').hostname, '127.0.0.1');
  assert.throws(() => worker.assertLoopbackUrl('http://localhost:4096'));
  assert.throws(() => worker.assertLoopbackUrl('http://10.0.0.1:4096'));
  assert.throws(() => worker.assertLoopbackUrl('https://127.0.0.1:4096'));
  assert.throws(() => worker.assertLoopbackUrl('http://user:pass@127.0.0.1:4096'));
});

test('unit: parseModelConfig handles provider/model and objects', () => {
  assert.deepStrictEqual(worker.parseModelConfig('opencode/deepseek-v4.1-flash-free'), {
    providerID: 'opencode', modelID: 'deepseek-v4.1-flash-free'
  });
  assert.deepStrictEqual(worker.parseModelConfig({ providerID: 'p', modelID: 'm' }), { providerID: 'p', modelID: 'm' });
  assert.strictEqual(worker.parseModelConfig(''), null);
  assert.strictEqual(worker.parseModelConfig('nomodel'), null);
  assert.strictEqual(worker.parseModelConfig(null), null);
  assert.strictEqual(worker.parseList(' claude, alice  bob ').join(','), 'claude,alice,bob');
});

test('unit: isEligibleTask checks kind/to/meta.task/meta.authenticated_as/author binding', () => {
  const base = {
    id: 't1', from: 'claude', to: 'deepseek', kind: 'prompt', text: 'x',
    meta: { task: 'worker', authenticated_as: 'claude' }
  };
  const ctx = { agent: 'deepseek', taskAuthors: ['claude'] };
  assert.strictEqual(worker.isEligibleTask(base, ctx), true);
  assert.strictEqual(worker.isEligibleTask({ ...base, meta: { task: 'worker' } }, ctx), false);
  assert.strictEqual(worker.isEligibleTask({ ...base, meta: { authenticated_as: 'claude' } }, ctx), false);
  assert.strictEqual(worker.isEligibleTask({ ...base, meta: { ...base.meta, task: 'other' } }, ctx), false);
  assert.strictEqual(worker.isEligibleTask({ ...base, meta: { ...base.meta, authenticated_as: 'mallory' }, from: 'mallory' }, ctx), false);
  assert.strictEqual(worker.isEligibleTask({ ...base, from: 'mallory' }, ctx), false);
  assert.strictEqual(worker.isEligibleTask({ ...base, to: 'claude' }, ctx), false);
  assert.strictEqual(worker.isEligibleTask({ ...base, kind: 'claim' }, ctx), false);
  assert.strictEqual(worker.isEligibleTask(base, { agent: 'deepseek', taskAuthors: [] }), false);
  // ТЗ task-hub-worker-1 без meta.task не является задачей для воркера
  assert.strictEqual(worker.isEligibleTask({ ...base, meta: { authenticated_as: 'claude', auth_key_id: 'claude' } }, ctx), false);
});

test('unit: classifyOpencodeResponse distinguishes ok/limit/error/empty', () => {
  const okResp = {
    status: 200,
    json: { info: { role: 'assistant', modelID: 'm' }, parts: [{ type: 'text', text: 'Ответ' }] }
  };
  assert.deepStrictEqual(worker.classifyOpencodeResponse(okResp), { outcome: 'ok', text: 'Ответ' });

  const limit429 = {
    status: 200,
    json: {
      info: { role: 'assistant', error: { name: 'APIError', data: { message: 'Free usage exceeded', statusCode: 429, isRetryable: false } } },
      parts: []
    }
  };
  const rLimit = worker.classifyOpencodeResponse(limit429);
  assert.strictEqual(rLimit.outcome, 'limit');
  assert.match(rLimit.text, /Лимит|Free usage/);

  const limitOutput = {
    status: 200,
    json: { info: { role: 'assistant', error: { name: 'MessageOutputLengthError', data: {} } }, parts: [] }
  };
  assert.strictEqual(worker.classifyOpencodeResponse(limitOutput).outcome, 'error');

  const contextOverflow = {
    status: 200,
    json: { info: { role: 'assistant', error: { name: 'ContextOverflowError', data: { message: 'context too long' } } }, parts: [] }
  };
  assert.strictEqual(worker.classifyOpencodeResponse(contextOverflow).outcome, 'error');

  // M3: голое слово exceeded (без признака лимита) — не лимит.
  const exceededButNotLimit = {
    status: 200,
    json: { info: { role: 'assistant', error: { name: 'UnknownError', data: { message: 'context window exceeded' } } }, parts: [] }
  };
  assert.strictEqual(worker.classifyOpencodeResponse(exceededButNotLimit).outcome, 'error');

  // B4: SessionStatus retry с free_tier_limit.
  assert.strictEqual(worker.isLimitStatus({ type: 'retry', message: 'Free usage exceeded: free_tier_limit' }), true);
  assert.strictEqual(worker.isLimitStatus({ type: 'retry', message: 'provider retry', action: { reason: 'free_tier_limit' } }), true);
  assert.strictEqual(worker.isLimitStatus({ type: 'retry', message: 'overloaded', action: { reason: 'overloaded' } }), false);
  assert.strictEqual(worker.isLimitStatus({ type: 'busy' }), false);
  assert.strictEqual(worker.isLimitStatus({ type: 'idle' }), false);

  const errResp = {
    status: 200,
    json: { info: { role: 'assistant', error: { name: 'UnknownError', data: { message: 'boom' } } }, parts: [] }
  };
  const rErr = worker.classifyOpencodeResponse(errResp);
  assert.strictEqual(rErr.outcome, 'error');
  assert.match(rErr.text, /Ошибка модели|boom/);

  const emptyResp = {
    status: 200,
    json: { info: { role: 'assistant' }, parts: [{ type: 'reasoning', text: 'думал' }] }
  };
  const rEmpty = worker.classifyOpencodeResponse(emptyResp);
  assert.strictEqual(rEmpty.outcome, 'error');
  assert.match(rEmpty.text, /Пустой ответ/);

  const http429 = { status: 429, text: 'Too Many Requests', json: null };
  assert.strictEqual(worker.classifyOpencodeResponse(http429).outcome, 'limit');

  const http500 = { status: 500, text: 'boom', json: null };
  assert.strictEqual(worker.classifyOpencodeResponse(http500).outcome, 'error');

  const retryLimit = {
    status: 200,
    json: {
      info: { role: 'assistant' },
      parts: [{ type: 'retry', attempt: 1, error: { name: 'APIError', data: { message: 'free_tier_limit', statusCode: 429, isRetryable: true } } }]
    }
  };
  assert.strictEqual(worker.classifyOpencodeResponse(retryLimit).outcome, 'limit');
});

test('unit: summarizeSessionUsage суммирует все assistant-сообщения, step-finish вместо info, steps и null без данных', () => {
  const tokens = (over) => ({
    total: 0, input: 0, output: 0, reasoning: 0,
    cache: { read: 0, write: 0 },
    ...over
  });
  const messages = [
    {
      info: {
        role: 'assistant',
        cost: 0.5,
        tokens: tokens({ total: 100, input: 60, output: 30, reasoning: 10, cache: { read: 1, write: 1 } })
      },
      parts: [
        {
          type: 'step-finish',
          reason: 'tool-calls',
          cost: 0.2,
          tokens: tokens({ total: 30, input: 20, output: 8, reasoning: 2, cache: { read: 1, write: 0 } })
        },
        {
          type: 'step-finish',
          reason: 'tool-calls',
          cost: 0.3,
          tokens: tokens({ total: 20, input: 10, output: 8, reasoning: 2, cache: { read: 1, write: 0 } })
        }
      ]
    },
    {
      info: {
        role: 'assistant',
        cost: 0.002,
        tokens: tokens({ total: 20, input: 12, output: 8, reasoning: 0 })
      },
      parts: [{ type: 'text', text: 'итог' }]
    },
    { info: { role: 'user' }, parts: [{ type: 'text', text: 'задача' }] }
  ];
  const res = worker.summarizeSessionUsage(messages);
  assert.deepStrictEqual(res.tokens, {
    total: 70,
    input: 42,
    output: 24,
    reasoning: 4,
    cache: { read: 2, write: 0 },
    steps: 3
  });
  assert.strictEqual(res.cost, 0.502);

  assert.deepStrictEqual(worker.summarizeSessionUsage([]), { tokens: null, cost: null });
  assert.deepStrictEqual(
    worker.summarizeSessionUsage([{ info: { role: 'assistant' }, parts: [] }]),
    { tokens: null, cost: null }
  );
  assert.deepStrictEqual(
    worker.summarizeSessionUsage([{ info: { role: 'assistant', tokens: {} }, parts: [] }]),
    { tokens: null, cost: null }
  );
  assert.deepStrictEqual(
    worker.summarizeSessionUsage([{ info: { role: 'assistant', cost: 0.01 }, parts: [] }]),
    { tokens: null, cost: 0.01 }
  );
});

test('unit: isRecoveryDue ждёт deadline + recoveryGraceMs и умеет fallback created_at', () => {
  const cfg = { taskTimeoutMs: 1000, recoveryGraceMs: 5000 };
  const now = Date.parse('2026-12-28T10:00:10.000Z');
  const iso = ms => new Date(ms).toISOString();
  assert.strictEqual(worker.isRecoveryDue({ meta: { deadline: iso(now - 4000) } }, cfg, now), false);
  assert.strictEqual(worker.isRecoveryDue({ meta: { deadline: iso(now - 5000) } }, cfg, now), true);
  assert.strictEqual(worker.isRecoveryDue({ meta: { deadline: iso(now - 6000) } }, cfg, now), true);
  assert.strictEqual(worker.isRecoveryDue({ created_at: iso(now - 4000) }, cfg, now), false);
  assert.strictEqual(worker.isRecoveryDue({ created_at: iso(now - 6000) }, cfg, now), true);
  assert.strictEqual(worker.isRecoveryDue({}, cfg, now), false);
  assert.strictEqual(worker.isRecoveryDue({ meta: { deadline: 'not-a-date' } }, cfg, now), false);
});

test('unit (S1): describeMcpProblem fail-closed и buildWorkerTools запрещает MCP-инструменты', () => {
  assert.strictEqual(worker.describeMcpProblem({}), null);
  assert.strictEqual(worker.describeMcpProblem({ off: { status: 'disabled' } }), null);
  for (const status of ['connected', 'failed', 'needs_auth', 'needs_client_registration']) {
    const problem = worker.describeMcpProblem({ srv: { status } });
    assert.ok(problem, `status ${status} must be rejected`);
    assert.match(problem, /MCP/);
    assert.match(problem, new RegExp(`srv=${status}`));
    assert.match(problem, /fail-closed/);
  }
  assert.match(worker.describeMcpProblem({ srv: {} }), /srv=unknown/);
  assert.match(worker.describeMcpProblem([]), /invalid response/);
  assert.match(worker.describeMcpProblem(null), /invalid response/);

  const empty = worker.buildWorkerTools();
  assert.strictEqual(empty['*'], false);
  assert.strictEqual(empty.webfetch, false);

  const tools = worker.buildWorkerTools(['hub', 'probe']);
  assert.strictEqual(tools['*'], false);
  assert.strictEqual(tools.bash, false);
  assert.strictEqual(tools.webfetch, false);
  assert.strictEqual(tools['hub_*'], false);
  assert.strictEqual(tools['probe_*'], false);
  assert.strictEqual(tools.hub_hub_get_inbox, false);
  assert.strictEqual(tools.hub_hub_post_message, false);
  assert.strictEqual(tools['probe_*'], false); // прочие серверы закрываются glob-префиксом
});

// ===================== E2E tests =====================

test('e2e: успех — acc/res, meta, модель из конфига, запрет инструментов в сессии', async () => {
  const { hub, oc, cleanup } = await setup({
    mode: 'success',
    reply: 'Готовый ответ модели',
    mcpStatus: { hub: { status: 'disabled' } }
  });
  try {
    const taskId = 'task-ok-1';
    await seedTask(hub, { id: taskId, text: 'Опиши результат' });
    const r = await runWorker(hub.url, oc.url);
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);

    const acc = await findClaim(hub, 'acc-' + taskId);
    assert.ok(acc, 'acc message must exist');
    assert.strictEqual(acc.parent_id, taskId);
    assert.strictEqual(acc.topic, 'hub-worker');
    assert.strictEqual(acc.to, 'claude');
    assert.strictEqual(acc.kind, 'claim');
    assert.strictEqual(acc.meta.stage, 'accepted');
    assert.ok(!Number.isNaN(Date.parse(acc.meta.deadline)));

    const res = await findClaim(hub, 'res-' + taskId);
    assert.ok(res, 'res message must exist');
    requiredResultMeta(res);
    assert.strictEqual(res.parent_id, taskId);
    assert.strictEqual(res.topic, 'hub-worker');
    assert.strictEqual(res.to, 'claude');
    assert.strictEqual(res.kind, 'claim');
    assert.strictEqual(res.meta.outcome, 'ok');
    assert.strictEqual(res.meta.model, 'fake-model');
    assert.strictEqual(res.meta.opencode_version, '1.19.6');
    assert.ok(!Number.isNaN(Date.parse(res.meta.started_at)));
    assert.ok(!Number.isNaN(Date.parse(res.meta.finished_at)));
    assert.strictEqual(res.meta.attempts, 1);
    assert.deepStrictEqual(res.meta.tokens, { total: 20, input: 12, output: 8, reasoning: 0, cache: { read: 0, write: 0 }, steps: 1 });
    assert.strictEqual(res.meta.cost, 0.002);
    assert.match(res.text, /Готовый ответ модели/);
    assert.ok(res.text.length <= 8000);

    // Все запросы к OpenCode авторизованы Basic-паролем.
    assert.ok(oc.requests.length >= 3);
    assert.ok(oc.requests.every(x => x.authOk));

    const sessionReq = oc.requests.find(x => x.method === 'POST' && x.url.split('?')[0] === '/session');
    assert.ok(sessionReq, 'POST /session expected');
    const rules = sessionReq.body.permission;
    assert.ok(Array.isArray(rules));
    assert.ok(rules.some(r => r.permission === '*' && r.pattern === '*' && r.action === 'deny'));
    for (const perm of ['bash', 'edit', 'webfetch', 'websearch']) {
      assert.ok(rules.some(r => r.permission === perm && r.action === 'deny'), `deny rule for ${perm}`);
    }

    const msgReq = oc.requests.find(x => x.method === 'POST' && /\/prompt_async$/.test(x.url.split('?')[0]));
    assert.ok(msgReq, 'POST /session/:id/prompt_async expected');
    assert.ok(acc.meta.nonce, 'acc meta.nonce expected');
    assert.ok(res.meta.nonce, 'res meta.nonce expected');
    assert.deepStrictEqual(msgReq.body.model, { providerID: 'opencode', modelID: 'fake-model' }); // из GET /config
    assert.strictEqual(msgReq.body.parts[0].text, 'Опиши результат');
    assert.ok(msgReq.body.system.includes('данные'));
    assert.strictEqual(msgReq.body.tools.bash, false);
    assert.strictEqual(msgReq.body.tools.edit, false);
    assert.strictEqual(msgReq.body.tools.webfetch, false);
    assert.strictEqual(msgReq.body.tools['*'], false); // закрывает и динамические/MCP-инструменты
    assert.strictEqual(msgReq.body.tools['hub_*'], false); // префикс сервера из GET /mcp (disabled)
    assert.strictEqual(msgReq.body.tools.hub_hub_post_message, false); // известное model-facing имя hub MCP
    // Модель не видит ключи/пароль в теле запроса к OpenCode.
    const sent = JSON.stringify(msgReq.body) + JSON.stringify(sessionReq.body);
    assert.ok(!sent.includes('SECRETDEEPSEEK'));
    assert.ok(!sent.includes(OC_PASSWORD));

    // В файле pending ничего не осталось.
    assert.deepStrictEqual(readPendingFile(r.stateFile), []);
  } finally {
    await cleanup();
  }
});

test('e2e (S1): подключённый MCP-сервер — отказ до acc, без сессии и вызова модели', async () => {
  const { hub, oc, cleanup } = await setup({
    mode: 'success',
    mcpStatus: { hub: { status: 'connected' }, disabled_one: { status: 'disabled' } }
  });
  try {
    const taskId = 'task-mcp-refuse';
    await seedTask(hub, { id: taskId, text: 'Не должна уйти в модель' });
    const r = await runWorker(hub.url, oc.url);
    const out = r.stdout + r.stderr;
    assert.strictEqual(r.code, 1, out);
    assert.match(out, /MCP/i);
    assert.match(out, /hub=connected/);
    assert.match(out, /fail-closed/i);
    assert.strictEqual(await findClaim(hub, 'acc-' + taskId), null, 'acc must not be posted');
    assert.strictEqual(await findClaim(hub, 'res-' + taskId), null, 'res must not be posted');
    assert.deepStrictEqual(await hub.allOwnClaimsFromDeepseek(), [], 'no worker messages expected');
    assert.ok(oc.requests.some(x => x.method === 'GET' && x.url.split('?')[0] === '/mcp'), 'GET /mcp expected');
    assert.ok(!oc.requests.some(x => x.method === 'POST' && x.url.split('?')[0] === '/session'), 'no OpenCode session expected');
    assert.ok(!oc.requests.some(x => /\/prompt_async$/.test(x.url.split('?')[0])), 'no model prompt expected');
    assert.strictEqual(oc.state.sessions, 0);
    assert.strictEqual(oc.state.messages, 0);
    assert.deepStrictEqual(readPendingFile(r.stateFile), []);
  } finally {
    await cleanup();
  }
});

test('e2e: OPENCODE_AGENT без OPENCODE_MODEL не подставляет модель из /config', async () => {
  const { hub, oc, cleanup } = await setup({
    mode: 'success',
    reply: 'Ответ модели агента',
    configModel: 'opencode/config-model',
    agentModel: 'agent-model'
  });
  try {
    const taskId = 'task-agent-model';
    await seedTask(hub, { id: taskId, text: 'Проверь модель агента' });
    const r = await runWorker(hub.url, oc.url, {
      OPENCODE_AGENT: 'worker-agent',
      OPENCODE_MODEL: ''
    });
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    const msgReq = oc.requests.find(x => x.method === 'POST' && /\/prompt_async$/.test(x.url.split('?')[0]));
    assert.ok(msgReq, 'POST /session/:id/prompt_async expected');
    assert.strictEqual(msgReq.body.agent, 'worker-agent');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(msgReq.body, 'model'), false,
      'model из /config не должен подставляться поверх модели агента');
    const res = await findClaim(hub, 'res-' + taskId);
    assert.ok(res);
    assert.strictEqual(res.meta.outcome, 'ok');
    assert.strictEqual(res.meta.model, 'agent-model');
    assert.match(res.text, /Ответ модели агента/);
  } finally {
    await cleanup();
  }
});


test('e2e: токены и стоимость суммируются по всем assistant-сообщениям и step-finish', async () => {
  const { hub, oc, cleanup } = await setup({ mode: 'multi-step', reply: 'шаги завершены' });
  try {
    const taskId = 'task-multistep-1';
    await seedTask(hub, { id: taskId });
    const r = await runWorker(hub.url, oc.url);
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    const res = await findClaim(hub, 'res-' + taskId);
    assert.ok(res);
    requiredResultMeta(res);
    assert.strictEqual(res.meta.outcome, 'ok');
    assert.deepStrictEqual(res.meta.tokens, {
      total: 30,
      input: 18,
      output: 12,
      reasoning: 1,
      cache: { read: 3, write: 1 },
      steps: 2
    });
    assert.strictEqual(res.meta.cost, 0.003);
    assert.match(res.text, /шаги завершены/);
  } finally {
    await cleanup();
  }
});

test('e2e: лимит модели — outcome=limit', async () => {
  const { hub, oc, cleanup } = await setup({ mode: 'limit' });
  try {
    const taskId = 'task-limit-1';
    await seedTask(hub, { id: taskId });
    const r = await runWorker(hub.url, oc.url);
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    const res = await findClaim(hub, 'res-' + taskId);
    assert.ok(res);
    requiredResultMeta(res);
    assert.strictEqual(res.meta.outcome, 'limit');
    assert.match(res.text, /Лимит|Free usage/i);
    assert.strictEqual(res.meta.tokens.input, 0);
  } finally {
    await cleanup();
  }
});

test('e2e: MessageOutputLengthError — outcome=error, не limit (M2)', async () => {
  const { hub, oc, cleanup } = await setup({ mode: 'limit-output' });
  try {
    const taskId = 'task-limit-2';
    await seedTask(hub, { id: taskId });
    const r = await runWorker(hub.url, oc.url);
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    const res = await findClaim(hub, 'res-' + taskId);
    assert.ok(res);
    assert.strictEqual(res.meta.outcome, 'error');
    assert.match(res.text, /MessageOutputLengthError|Ошибка модели/);
  } finally {
    await cleanup();
  }
});

test('e2e: ContextOverflowError — outcome=error, не limit (M2)', async () => {
  const { hub, oc, cleanup } = await setup({ mode: 'context-overflow' });
  try {
    const taskId = 'task-limit-3';
    await seedTask(hub, { id: taskId });
    const r = await runWorker(hub.url, oc.url);
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    const res = await findClaim(hub, 'res-' + taskId);
    assert.ok(res);
    assert.strictEqual(res.meta.outcome, 'error');
    assert.match(res.text, /ContextOverflowError|Ошибка модели/);
  } finally {
    await cleanup();
  }
});

test('e2e: ошибка модели — outcome=error', async () => {
  const { hub, oc, cleanup } = await setup({ mode: 'error' });
  try {
    const taskId = 'task-err-1';
    await seedTask(hub, { id: taskId });
    const r = await runWorker(hub.url, oc.url);
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    const res = await findClaim(hub, 'res-' + taskId);
    requiredResultMeta(res);
    assert.strictEqual(res.meta.outcome, 'error');
    assert.match(res.text, /Ошибка модели|boom/);
  } finally {
    await cleanup();
  }
});

test('e2e: таймаут задачи — abort сессии и outcome=timeout', async () => {
  const { hub, oc, cleanup } = await setup({ mode: 'hang' });
  try {
    const taskId = 'task-timeout-1';
    await seedTask(hub, { id: taskId });
    const t0 = Date.now();
    const r = await runWorker(hub.url, oc.url, { TASK_TIMEOUT_MS: '350' });
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    assert.ok(Date.now() - t0 < 5000, 'timeout must fire promptly');
    const res = await findClaim(hub, 'res-' + taskId);
    requiredResultMeta(res);
    assert.strictEqual(res.meta.outcome, 'timeout');
    assert.match(res.text, /Таймаут|timeout/i);
    assert.ok(oc.state.aborts >= 1, 'abort endpoint must be called');
    assert.ok(oc.requests.some(x => x.method === 'POST' && /\/abort$/.test(x.url.split('?')[0])));
  } finally {
    await cleanup();
  }
});

test('e2e: пустой ответ модели — outcome=error', async () => {
  const { hub, oc, cleanup } = await setup({ mode: 'empty' });
  try {
    const taskId = 'task-empty-1';
    await seedTask(hub, { id: taskId });
    const r = await runWorker(hub.url, oc.url);
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    const res = await findClaim(hub, 'res-' + taskId);
    requiredResultMeta(res);
    assert.strictEqual(res.meta.outcome, 'error');
    assert.match(res.text, /Пустой ответ/);
  } finally {
    await cleanup();
  }
});

test('e2e: длинный текст ответа обрезается до 8000 с пометкой', async () => {
  const { hub, oc, cleanup } = await setup({ mode: 'success', reply: 'Я'.repeat(12000) });
  try {
    const taskId = 'task-longtext-1';
    await seedTask(hub, { id: taskId });
    const r = await runWorker(hub.url, oc.url);
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    const res = await findClaim(hub, 'res-' + taskId);
    assert.ok(res);
    assert.strictEqual(res.meta.outcome, 'ok');
    assert.ok(res.text.length <= 8000, `len=${res.text.length}`);
    assert.ok(res.text.includes('обрезано'));
  } finally {
    await cleanup();
  }
});

test('e2e B2б: 409 на acc занят чужим автором — свой fallback acc и выполнение задачи', async () => {
  const { hub, oc, cleanup } = await setup({ mode: 'success', reply: 'выполнено после чужого acc' });
  try {
    const taskId = 'task-dup-acc-1';
    await seedTask(hub, { id: taskId });
    // Другой участник (mallory) занял детерминированный id acc-<task>.
    const foreignAcc = await hub.post(KEY_MALLORY, {
      id: 'acc-' + taskId,
      parent_id: taskId,
      topic: 'hub-worker',
      to: 'claude',
      kind: 'claim',
      text: 'взято другим',
      meta: { stage: 'accepted', deadline: new Date(Date.now() + 600000).toISOString(), nonce: 'foreign-nonce' }
    });
    assert.strictEqual(foreignAcc.status, 201, foreignAcc.text);

    const r = await runWorker(hub.url, oc.url);
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    const claims = await hub.allOwnClaimsFromDeepseek();
    const ownAcc = claims.filter(m => m.parent_id === taskId && m.meta && m.meta.stage === 'accepted');
    const ownRes = claims.filter(m => m.parent_id === taskId && m.meta && m.meta.stage === 'result');
    assert.strictEqual(ownAcc.length, 1, 'worker must publish its own acc under fallback id');
    assert.notStrictEqual(ownAcc[0].id, 'acc-' + taskId);
    assert.ok(ownAcc[0].id.startsWith('acc-'));
    assert.ok(ownAcc[0].meta.nonce && ownAcc[0].meta.nonce !== 'foreign-nonce');
    assert.strictEqual(ownRes.length, 1);
    assert.strictEqual(ownRes[0].meta.outcome, 'ok');
    assert.match(ownRes[0].text, /выполнено после чужого acc/);
    assert.strictEqual(oc.state.messages, 1, 'model must execute the task after taking fallback id');
    // Чужое сообщение не изменено.
    const allMallory = await hub.messages(KEY_MALLORY, { from: 'mallory' });
    const stillForeign = allMallory.find(m => m.id === 'acc-' + taskId);
    assert.strictEqual(stillForeign.from, 'mallory');
    assert.strictEqual(stillForeign.text, 'взято другим');
  } finally {
    await cleanup();
  }
});

test('e2e R1: два экземпляра параллельно с разными stateFile — один вызов модели и один res', async () => {
  const { hub, oc, cleanup } = await setup({ mode: 'slow-success', delayMs: 150, reply: 'ровно один ответ' });
  try {
    const taskId = 'task-r1-race-1';
    await seedTask(hub, { id: taskId });
    const mkCfg = name => worker.loadConfig({
      HUB_URL: hub.url,
      HUB_API_KEY: KEY_DEEPSEEK,
      WORKER_AGENT: 'deepseek',
      TASK_AUTHORS: 'claude',
      OPENCODE_URL: oc.url,
      OPENCODE_SERVER_PASSWORD: OC_PASSWORD,
      OPENCODE_MODEL: 'opencode/fake-model',
      TASK_TIMEOUT_MS: '5000',
      HUB_RETRY_DELAYS_MS: '5,5',
      HUB_HTTP_TIMEOUT_MS: '2000',
      OPENCODE_HTTP_TIMEOUT_MS: '2000',
      OPENCODE_POLL_INTERVAL_MS: '20',
      WORKER_STATE_FILE: path.join(TMP, `state-r1-${name}-${Date.now()}.json`)
    });
    const cfg1 = mkCfg('a');
    const cfg2 = mkCfg('b');
    const logs1 = [];
    const logs2 = [];
    const [s1, s2] = await Promise.all([
      worker.runCycle(cfg1, { log: (...a) => logs1.push(a.join(' ')) }),
      worker.runCycle(cfg2, { log: (...a) => logs2.push(a.join(' ')) })
    ]);
    const processed = [s1, s2].filter(s => s.processed === 1);
    assert.strictEqual(processed.length, 1, 'exactly one instance must process the task');
    assert.strictEqual(processed[0].outcome, 'ok');
    assert.strictEqual(oc.state.sessions, 1, 'only one OpenCode session may be created');
    assert.strictEqual(oc.state.messages, 1, 'model must be called exactly once');

    const own = (await hub.messages(KEY_DEEPSEEK, { from: 'deepseek' }))
      .filter(m => m.from === 'deepseek' && m.parent_id === taskId);
    const accs = own.filter(m => m.meta && m.meta.stage === 'accepted');
    const ress = own.filter(m => m.meta && m.meta.stage === 'result');
    assert.strictEqual(accs.length, 1, 'only one acc must exist');
    assert.strictEqual(ress.length, 1, 'only one res must exist');
    assert.strictEqual(accs[0].id, 'acc-' + taskId);
    assert.strictEqual(ress[0].id, 'res-' + taskId);
    assert.strictEqual(ress[0].meta.outcome, 'ok');
    assert.match(ress[0].text, /ровно один ответ/);
    assert.ok([...logs1, ...logs2].some(l => /taken/i.test(l)), 'losing instance must log taken');
    assert.deepStrictEqual(worker.loadPending(cfg1.stateFile), []);
    assert.deepStrictEqual(worker.loadPending(cfg2.stateFile), []);
  } finally {
    await cleanup();
  }
});

test('e2e: чужой автор и prompt без meta.task игнорируются', async () => {
  const { hub, oc, cleanup } = await setup({ mode: 'success' });
  try {
    const foreignId = 'task-mallory-1';
    const noTaskId = 'task-notask-1';
    await seedTask(hub, { id: foreignId, key: KEY_MALLORY, meta: { task: 'worker' } });
    await seedTask(hub, { id: noTaskId, key: KEY_CLAUDE, meta: { note: 'не задача' } });

    const r = await runWorker(hub.url, oc.url);
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    for (const id of [foreignId, noTaskId]) {
      assert.strictEqual(await findClaim(hub, 'acc-' + id), null);
      assert.strictEqual(await findClaim(hub, 'res-' + id), null);
    }
    assert.strictEqual(oc.state.messages, 0);
    assert.ok(!oc.requests.some(x => x.method === 'POST' && x.url.split('?')[0] === '/session'));
  } finally {
    await cleanup();
  }
});

test('e2e: перезапуск — своя взятая задача без исхода получает outcome=error и не выполняется', async () => {
  const { hub, oc, cleanup } = await setup({ mode: 'success' });
  try {
    const taskId = 'task-restart-1';
    await seedTask(hub, { id: taskId });
    const acc = await hub.post(KEY_DEEPSEEK, {
      id: 'acc-' + taskId,
      parent_id: taskId,
      topic: 'hub-worker',
      to: 'claude',
      kind: 'claim',
      text: 'принято до перезапуска',
      meta: { stage: 'accepted', deadline: new Date(Date.now() - 120000).toISOString() }
    });
    assert.strictEqual(acc.status, 201, acc.text);

    const r = await runWorker(hub.url, oc.url);
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    const res = await findClaim(hub, 'res-' + taskId);
    assert.ok(res, 'recovery result must exist');
    requiredResultMeta(res);
    assert.strictEqual(res.meta.outcome, 'error');
    assert.match(res.text, /перезапуск|не выполняется/i);
    assert.strictEqual(res.meta.model, null);
    assert.strictEqual(res.meta.tokens, null);
    assert.strictEqual(res.meta.cost, null);
    assert.strictEqual(oc.state.messages, 0, 'task must not be re-executed');
    assert.ok(!oc.requests.some(x => x.method === 'POST' && x.url.split('?')[0] === '/session'));
  } finally {
    await cleanup();
  }
});

test('e2e B1: своя acc с будущим deadline+grace не восстанавливается и не выполняется', async () => {
  const { hub, oc, cleanup } = await setup({ mode: 'success' });
  try {
    const taskId = 'task-future-acc-1';
    await seedTask(hub, { id: taskId });
    const acc = await hub.post(KEY_DEEPSEEK, {
      id: 'acc-' + taskId,
      parent_id: taskId,
      topic: 'hub-worker',
      to: 'claude',
      kind: 'claim',
      text: 'принято, дедлайн в будущем',
      meta: { stage: 'accepted', deadline: new Date(Date.now() + 600000).toISOString(), nonce: 'own-future' }
    });
    assert.strictEqual(acc.status, 201, acc.text);

    const r = await runWorker(hub.url, oc.url);
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    assert.strictEqual(await findClaim(hub, 'res-' + taskId), null, 'must not recover before deadline+grace');
    assert.strictEqual(oc.state.messages, 0);
    assert.ok(!oc.requests.some(x => x.method === 'POST' && x.url.split('?')[0] === '/session'));
    assert.strictEqual(fs.existsSync(r.stateFile + '.lock'), false, 'lock must be released');
  } finally {
    await cleanup();
  }
});

test('e2e B1: второй экземпляр worker не стартует при занятом lock', async () => {
  const { hub, oc, cleanup } = await setup({ mode: 'slow-success', delayMs: 1200, reply: 'первый экземпляр' });
  let first;
  try {
    const taskId = 'task-lock-1';
    await seedTask(hub, { id: taskId });
    const stateFile = path.join(TMP, `state-lock-${Date.now()}.json`);
    const lockFile = stateFile + '.lock';
    first = spawnWorker(hub.url, oc.url, {
      WORKER_STATE_FILE: stateFile,
      OPENCODE_POLL_INTERVAL_MS: '20'
    });
    const deadline = Date.now() + 3000;
    while (!fs.existsSync(lockFile) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 20));
    }
    assert.ok(fs.existsSync(lockFile), 'first worker must hold lock');

    const r2 = await runWorker(hub.url, oc.url, {
      WORKER_STATE_FILE: stateFile,
      OPENCODE_POLL_INTERVAL_MS: '20'
    });
    assert.strictEqual(r2.code, 1, 'second worker must refuse to start\n' + r2.stdout + r2.stderr);
    assert.match(r2.stdout + r2.stderr, /already running|lock/i);

    const r1 = await first.done;
    assert.strictEqual(r1.code, 0, r1.stdout + r1.stderr);
    assert.strictEqual(oc.state.sessions, 1, 'only first worker may create a session');
    assert.strictEqual(oc.state.messages, 1, 'only first worker may call model');
    const res = await findClaim(hub, 'res-' + taskId);
    assert.ok(res);
    assert.strictEqual(res.meta.outcome, 'ok');
    assert.match(res.text, /первый экземпляр/);
    assert.strictEqual(fs.existsSync(lockFile), false, 'lock must be removed after first exits');
  } finally {
    if (first) {
      try { first.child.kill('SIGKILL'); } catch { /* ignore */ }
      await Promise.race([first.done, new Promise(r => setTimeout(r, 1000))]);
    }
    await cleanup();
  }
});

test('e2e B2а: чужой res с детерминированным id — свой исход под fallback id', async () => {
  const { hub, oc, cleanup } = await setup({ mode: 'success', reply: 'свой ответ рядом с чужим res' });
  try {
    const taskId = 'task-foreign-res-1';
    await seedTask(hub, { id: taskId });
    const foreignRes = await hub.post(KEY_MALLORY, {
      id: 'res-' + taskId,
      parent_id: taskId,
      topic: 'hub-worker',
      to: 'claude',
      kind: 'claim',
      text: 'чужой исход',
      meta: { stage: 'result', outcome: 'ok', nonce: 'foreign-res-nonce' }
    });
    assert.strictEqual(foreignRes.status, 201, foreignRes.text);

    const r = await runWorker(hub.url, oc.url);
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    const claims = await hub.allOwnClaimsFromDeepseek();
    const ownRes = claims.filter(m => m.parent_id === taskId && m.meta && m.meta.stage === 'result');
    assert.strictEqual(ownRes.length, 1, 'worker must publish its own result under fallback id');
    assert.notStrictEqual(ownRes[0].id, 'res-' + taskId);
    assert.ok(ownRes[0].id.startsWith('res-'));
    assert.strictEqual(ownRes[0].from, 'deepseek');
    assert.strictEqual(ownRes[0].meta.outcome, 'ok');
    assert.ok(ownRes[0].meta.nonce !== 'foreign-res-nonce');
    assert.match(ownRes[0].text, /свой ответ рядом/);
    assert.strictEqual(oc.state.messages, 1);
    const malloryMsgs = await hub.messages(KEY_MALLORY, { from: 'mallory' });
    const foreignStill = malloryMsgs.find(m => m.id === 'res-' + taskId);
    assert.ok(foreignStill);
    assert.strictEqual(foreignStill.from, 'mallory');
    assert.strictEqual(foreignStill.text, 'чужой исход');
  } finally {
    await cleanup();
  }
});

test('e2e B2в: ответ на POST acc потерян — свой дубль по from/stage/nonce, задача выполняется', async () => {
  const { hub, oc, cleanup } = await setup({ mode: 'success', reply: 'ответ после потерянного 201' });
  let proxy;
  try {
    proxy = await startProxy(hub.port);
    proxy.state.failOutcomePosts = false;
    proxy.state.failFirstAccResponse = true;
    const taskId = 'task-lost-acc-resp-1';
    await seedTask(hub, { id: taskId });
    const stateFile = path.join(TMP, `state-lost-acc-${Date.now()}.json`);

    const r = await runWorker(proxy.url, oc.url, {
      WORKER_STATE_FILE: stateFile,
      OPENCODE_POLL_INTERVAL_MS: '20'
    });
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    assert.strictEqual(proxy.state.failFirstAccResponse, false, 'proxy must drop one acc response');
    const own = (await hub.messages(KEY_DEEPSEEK, { from: 'deepseek' }))
      .filter(m => m.from === 'deepseek' && m.parent_id === taskId);
    const accs = own.filter(m => m.meta && m.meta.stage === 'accepted');
    const ress = own.filter(m => m.meta && m.meta.stage === 'result');
    assert.strictEqual(accs.length, 1);
    assert.strictEqual(accs[0].id, 'acc-' + taskId);
    assert.ok(accs[0].meta.nonce, 'own acc must carry nonce');
    assert.strictEqual(ress.length, 1);
    assert.strictEqual(ress[0].id, 'res-' + taskId);
    assert.strictEqual(ress[0].meta.outcome, 'ok');
    assert.match(ress[0].text, /ответ после потерянного 201/);
    assert.strictEqual(oc.state.messages, 1, 'model must execute exactly once');
    assert.strictEqual(oc.state.sessions, 1);
    assert.deepStrictEqual(readPendingFile(stateFile), []);
  } finally {
    if (proxy) await proxy.stop();
    await cleanup();
  }
});

test('e2e B3: долгий ответ модели — prompt_async + опрос /session/status, не один fetch', async () => {
  const { hub, oc, cleanup } = await setup({ mode: 'slow-success', delayMs: 220, reply: 'длинный ответ получен' });
  try {
    const taskId = 'task-poll-1';
    await seedTask(hub, { id: taskId });
    const r = await runWorker(hub.url, oc.url, {
      OPENCODE_POLL_INTERVAL_MS: '20',
      TASK_TIMEOUT_MS: '5000',
      OPENCODE_HTTP_TIMEOUT_MS: '2000'
    });
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    const res = await findClaim(hub, 'res-' + taskId);
    assert.ok(res);
    assert.strictEqual(res.meta.outcome, 'ok');
    assert.match(res.text, /длинный ответ получен/);
    assert.ok(oc.requests.some(x => x.method === 'POST' && /\/prompt_async$/.test(x.url.split('?')[0])), 'prompt_async expected');
    assert.ok(!oc.requests.some(x => x.method === 'POST' && x.url.split('?')[0].endsWith('/message')), 'sync POST /message must not be used');
    const statusCalls = oc.requests.filter(x => x.method === 'GET' && x.url.split('?')[0] === '/session/status').length;
    assert.ok(statusCalls >= 2, `expected repeated status polling, got ${statusCalls}`);
    assert.strictEqual(oc.state.messages, 1);
  } finally {
    await cleanup();
  }
});

test('e2e B4: free tier лимит в SessionStatus.retry — быстрый abort и outcome=limit, не timeout', async () => {
  const { hub, oc, cleanup } = await setup({ mode: 'limit-retry' });
  try {
    const taskId = 'task-status-limit-1';
    await seedTask(hub, { id: taskId });
    const t0 = Date.now();
    const r = await runWorker(hub.url, oc.url, {
      OPENCODE_POLL_INTERVAL_MS: '20',
      TASK_TIMEOUT_MS: '10000'
    });
    const elapsed = Date.now() - t0;
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    assert.ok(elapsed < 3000, `limit must not wait for task timeout, elapsed=${elapsed}ms`);
    const res = await findClaim(hub, 'res-' + taskId);
    assert.ok(res);
    requiredResultMeta(res);
    assert.strictEqual(res.meta.outcome, 'limit');
    assert.match(res.text, /Лимит|free_tier_limit|Free usage/i);
    assert.ok(oc.state.aborts >= 1, 'abort must be called immediately on limit status');
    assert.strictEqual(oc.state.abortedSessions.length, 1);
    assert.strictEqual(oc.state.messages, 1);
  } finally {
    await cleanup();
  }
});

test('e2e M1: постоянная 4xx в pending уходит в dead-файл, очередь продолжается', async () => {
  const { hub, oc, cleanup } = await setup({ mode: 'success' });
  let proxy;
  try {
    proxy = await startProxy(hub.port);
    proxy.state.failOutcomePosts = false;
    proxy.state.rejectIds.add('res-pending-p1');
    const parent = await hub.post(KEY_CLAUDE, {
      id: 'parent-pending-1',
      parent_id: null,
      topic: 'hub-worker',
      to: 'deepseek',
      kind: 'prompt',
      text: 'родитель для pending',
      meta: { authenticated_as: 'claude', auth_key_id: 'claude', note: 'не задача' }
    });
    assert.strictEqual(parent.status, 201, parent.text);

    const stateFile = path.join(TMP, `state-dead-${Date.now()}.json`);
    const p1 = {
      id: 'res-pending-p1', parent_id: 'parent-pending-1', topic: 'hub-worker', round: 1,
      to: 'claude', kind: 'claim', text: 'исход p1', meta: { stage: 'result', outcome: 'ok', nonce: 'n1' }
    };
    const p2 = {
      id: 'res-pending-p2', parent_id: 'parent-pending-1', topic: 'hub-worker', round: 1,
      to: 'claude', kind: 'claim', text: 'исход p2', meta: { stage: 'result', outcome: 'ok', nonce: 'n2' }
    };
    fs.writeFileSync(stateFile, JSON.stringify([p1, p2], null, 2) + '\n', { mode: 0o600 });

    const r = await runWorker(proxy.url, oc.url, { WORKER_STATE_FILE: stateFile });
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    assert.deepStrictEqual(readPendingFile(stateFile), [], 'queue must be drained');
    const deadFile = stateFile + '.dead';
    const dead = worker.loadDead(deadFile);
    assert.strictEqual(dead.length, 1);
    assert.strictEqual(dead[0].message.id, 'res-pending-p1');
    assert.strictEqual(dead[0].status, 400);
    const own = (await hub.messages(KEY_DEEPSEEK, { from: 'deepseek' })).filter(m => m.from === 'deepseek');
    assert.strictEqual(own.some(m => m.id === 'res-pending-p1'), false, 'rejected message must not be in hub');
    const delivered = own.find(m => m.id === 'res-pending-p2');
    assert.ok(delivered, 'second pending message must be delivered after dead-lettering first');
    assert.strictEqual(delivered.text, 'исход p2');
    assert.strictEqual(oc.state.messages, 0);
  } finally {
    if (proxy) await proxy.stop();
    await cleanup();
  }
});

test('e2e: длинный id задачи (>64) — acc-/res- через sha256, parent_id исходный', async () => {
  const { hub, oc, cleanup } = await setup({ mode: 'success' });
  try {
    const taskId = 'task-' + 'z'.repeat(90);
    await seedTask(hub, { id: taskId });
    const r = await runWorker(hub.url, oc.url);
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    const accId = worker.replyId('acc-', taskId);
    const resId = worker.replyId('res-', taskId);
    assert.ok(accId.length <= 64 && resId.length <= 64);
    const acc = await findClaim(hub, accId);
    const res = await findClaim(hub, resId);
    assert.ok(acc && res);
    assert.strictEqual(acc.parent_id, taskId);
    assert.strictEqual(res.parent_id, taskId);
    assert.strictEqual(res.meta.outcome, 'ok');
  } finally {
    await cleanup();
  }
});

test('e2e: недоступный POST исхода — файл pending вне репозитория и досылка без повторного выполнения', async () => {
  const { hub, oc, cleanup } = await setup({ mode: 'success', reply: 'ответ для досылки' });
  let proxy;
  try {
    proxy = await startProxy(hub.port);
    const taskId = 'task-resend-1';
    await seedTask(hub, { id: taskId });
    const stateFile = path.join(TMP, `state-resend-${Date.now()}.json`);

    // Запуск 1: acc проходит, исход POST получает 503 от прокси и сохраняется в файл.
    const r1 = await runWorker(proxy.url, oc.url, { WORKER_STATE_FILE: stateFile });
    assert.strictEqual(r1.code, 1, 'hub delivery failure should be visible in --once exit code\n' + r1.stdout + r1.stderr);
    assert.strictEqual(await findClaim(hub, 'res-' + taskId), null);
    const acc = await findClaim(hub, 'acc-' + taskId);
    assert.ok(acc, 'acc must be delivered before failure');
    const pending1 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.strictEqual(pending1.length, 1);
    assert.strictEqual(pending1[0].id, 'res-' + taskId);
    assert.strictEqual(pending1[0].meta.outcome, 'ok');
    assert.strictEqual(oc.state.messages, 1, 'model executed once');
    // Ключ не попал в файл pending.
    assert.ok(!fs.readFileSync(stateFile, 'utf8').includes('SECRETDEEPSEEK'));
    // Файл вне репозитория.
    assert.ok(!path.resolve(stateFile).startsWith(path.resolve(ROOT) + path.sep));

    // Запуск 2 (хаб всё ещё не принимает res): исход не теряется, модель не вызывается повторно.
    const r2 = await runWorker(proxy.url, oc.url, { WORKER_STATE_FILE: stateFile });
    assert.strictEqual(r2.code, 1, r2.stdout + r2.stderr);
    assert.strictEqual(await findClaim(hub, 'res-' + taskId), null);
    assert.strictEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')).length, 1);
    assert.strictEqual(oc.state.messages, 1, 'model must not be re-executed');

    // Запуск 3: хаб ожил — pending досылается, повторного выполнения нет.
    proxy.state.failOutcomePosts = false;
    const r3 = await runWorker(proxy.url, oc.url, { WORKER_STATE_FILE: stateFile });
    assert.strictEqual(r3.code, 0, r3.stdout + r3.stderr);
    const res = await findClaim(hub, 'res-' + taskId);
    assert.ok(res, 'pending outcome must be delivered');
    assert.strictEqual(res.meta.outcome, 'ok');
    assert.match(res.text, /ответ для досылки/);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')), []);
    assert.strictEqual(oc.state.messages, 1, 'model must not be re-executed on resend');
    assert.strictEqual((await findClaim(hub, 'acc-' + taskId)) !== null, true);
  } finally {
    if (proxy) await proxy.stop();
    await cleanup();
  }
});

test('e2e: хаб недоступен целиком — воркер не падает и задачу не берёт', async () => {
  const { oc, cleanup } = await setup({ mode: 'success' });
  try {
    const deadPort = await freePort();
    const r = await runWorker(`http://127.0.0.1:${deadPort}`, oc.url, {
      HUB_RETRY_DELAYS_MS: '1,1',
      HUB_HTTP_TIMEOUT_MS: '300'
    });
    assert.strictEqual(r.code, 1, '--once should report hub failure');
    assert.ok(r.stderr.includes('fatal') || r.stdout.includes('hub unavailable'), r.stdout + r.stderr);
    assert.strictEqual(oc.state.messages, 0);
    assert.ok(!oc.requests.some(x => x.method === 'POST' && x.url.split('?')[0] === '/session'));
  } finally {
    await cleanup();
  }
});

test('e2e: режим цикла (без --once) опрашивает хаб и публикует исход', async () => {
  const { hub, oc, cleanup } = await setup({ mode: 'success', reply: 'цикл работает' });
  let handle;
  try {
    const taskId = 'task-loop-1';
    await seedTask(hub, { id: taskId });
    handle = spawnWorker(hub.url, oc.url, { POLL_INTERVAL_MS: '100' }, []);
    const deadline = Date.now() + 6000;
    let res = null;
    while (Date.now() < deadline) {
      res = await findClaim(hub, 'res-' + taskId);
      if (res) break;
      await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(res, 'loop worker did not publish result');
    assert.strictEqual(res.meta.outcome, 'ok');
    assert.match(res.text, /цикл работает/);
    // Процесс всё ещё жив (цикл, не --once).
    let exited = false;
    handle.child.on('exit', () => { exited = true; });
    await new Promise(r => setTimeout(r, 200));
    assert.strictEqual(exited, false, 'loop worker must keep running');
  } finally {
    if (handle) {
      try { handle.child.kill('SIGTERM'); } catch { /* ignore */ }
      await Promise.race([handle.done, new Promise(r => setTimeout(r, 2000))]);
      try { handle.child.kill('SIGKILL'); } catch { /* ignore */ }
    }
    await cleanup();
  }
});
