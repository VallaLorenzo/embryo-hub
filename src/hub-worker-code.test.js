'use strict';
// src/hub-worker-code.test.js
// Тесты режима «код» scripts/hub-worker.js (ТЗ task-hub-worker-code-1 + add1):
//   - юнит-проверки порогов/валидации/проверки патча по индексу;
//   - интеграция publishCodePatch с настоящим git (клон воркера, apply --index,
//     проверка индекса, коммит, push без force, повтор);
//   - e2e против настоящего src/server.js (stub-pg) с поддельными OpenCode
//     (основной и code-сервер на :4098-аналоге), заглушкой helper и заглушкой
//     модели; проверяются acc-/res-, meta branch/commit/base/files, отклонение
//     permission/question, отсутствие tools/permission, таймаут/лимит без
//     публикации, MCP fail-closed, отключённый режим, восстановление после
//     перезапуска, повторный запуск;
//   - helper scripts/hub-agent-workspace.sh — реальным bash+git (если есть bash);
//   - синтаксис/ключевые строки scripts/setup-code-agent.sh.
// Живой OpenCode 1.19.6 на этом хосте недоступен — только заглушки и исходники.

const { test, after } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');

const worker = require('../scripts/hub-worker.js');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-worker-code-test-'));

const KEY_DEEPSEEK = 'ak_deepseek.SECRETDEEPSEEK';
const KEY_CLAUDE = 'ak_claude.SECRETCLAUDE';
const KEY_MALLORY = 'ak_mallory.SECRETMALLORY';
const OC_PASSWORD = 'test-opencode-pass';
const CODE_OC_PASSWORD = 'test-code-opencode-pass';

const HUB_KEYS = JSON.stringify([
  { id: 'deepseek', passport: 'deepseek', aliases: [], key: KEY_DEEPSEEK, scopes: ['read', 'write'], expires_at: null },
  { id: 'claude', passport: 'claude', aliases: [], key: KEY_CLAUDE, scopes: ['read', 'write'], expires_at: null },
  { id: 'mallory', passport: 'mallory', aliases: [], key: KEY_MALLORY, scopes: ['read', 'write'], expires_at: null }
]);

let counter = 0;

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

// ===== git в тестах (настоящий git) =====

function gitExec(cwd, args, opts = {}) {
  const res = spawnSync('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.autocrlf=false',
    '-c', 'user.name=test', '-c', 'user.email=test@example.com',
    ...args
  ], {
    cwd,
    input: opts.input,
    encoding: opts.buffer ? 'buffer' : 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    maxBuffer: 32 * 1024 * 1024
  });
  if (res.error) throw res.error;
  if (opts.mustSucceed !== false && res.status !== 0 && !opts.expectFail) {
    throw new Error(`git ${args.join(' ')} exited ${res.status}: ${res.stderr}`);
  }
  return res;
}

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(TMP, 'repo-'));
  const work = path.join(dir, 'work');
  const bare = path.join(dir, 'bare.git');
  fs.mkdirSync(work);
  gitExec(work, ['init', '--quiet', '--initial-branch=master']);
  fs.writeFileSync(path.join(work, 'README.md'), '# test\n');
  fs.mkdirSync(path.join(work, 'src'));
  fs.writeFileSync(path.join(work, 'src', 'a.txt'), 'old\n');
  fs.writeFileSync(path.join(work, '.gitignore'), '*.log\nnode_modules/\n');
  fs.mkdirSync(path.join(work, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(work, '.github', 'workflows', 'ci.yml'), 'name: ci\n');
  gitExec(work, ['add', '-A']);
  gitExec(work, ['commit', '--quiet', '-m', 'base']);
  const base = gitExec(work, ['rev-parse', 'HEAD']).stdout.trim();
  gitExec(dir, ['clone', '--quiet', '--bare', work, bare]);
  return { dir, work, bare, base };
}

// editFn(dir, git) сам отвечает за staging (git add -A и т.п.).
function makePatch(repo, editFn) {
  const scratch = fs.mkdtempSync(path.join(TMP, 'scratch-'));
  const c = path.join(scratch, 'c');
  gitExec(scratch, ['clone', '--quiet', repo.bare, c]);
  editFn(c, (args, opts) => gitExec(c, args, opts || {}));
  const d = gitExec(c, ['diff', '--cached', '--binary', '--no-renames', repo.base], { buffer: true });
  return Buffer.isBuffer(d.stdout) ? d.stdout : Buffer.from(d.stdout);
}

function happyEdit(c, git) {
  fs.writeFileSync(path.join(c, 'src', 'a.txt'), 'new\n');
  fs.writeFileSync(path.join(c, 'src', 'new.txt'), 'added\n');
  git(['add', '-A']);
}

function envWithCode(cfgOpts = {}) {
  return {
    PATH: process.env.PATH,
    HUB_API_KEY: 'k',
    OPENCODE_URL: 'http://127.0.0.1:4096',
    OPENCODE_SERVER_PASSWORD: 'p',
    TASK_AUTHORS: 'claude',
    CODE_OPENCODE_URL: 'http://127.0.0.1:4098',
    CODE_OPENCODE_SERVER_PASSWORD: 'cp',
    CODE_REPO_URL: cfgOpts.repoUrl || 'https://example.invalid/repo.git',
    CODE_REPO_PUSH_URL: cfgOpts.pushUrl || 'https://github.com/owner/repo.git',
    CODE_STATE_DIR: cfgOpts.stateDir || path.join(TMP, `code-state-cfg-${++counter}`),
    CODE_PUSH_RETRY_DELAYS_MS: '1,1',
    CODE_GIT_TIMEOUT_MS: '20000',
    CODE_HELPER_TIMEOUT_MS: '5000',
    ...(cfgOpts.env || {})
  };
}

function cfgForPublish(repo, extra = {}) {
  const stateDir = extra.stateDir || fs.mkdtempSync(path.join(TMP, 'code-state-direct-'));
  const env = envWithCode({
    repoUrl: repo.bare,
    pushUrl: extra.pushUrl || repo.bare,
    stateDir,
    env: extra.env || {}
  });
  // Для ssh push нужен ключ; direct-тесты используют локальные пути.
  env.CODE_DEPLOY_KEY_FILE = '';
  return worker.loadConfig(env);
}

// ===== Hub (настоящий src/server.js + stub-pg) =====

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
    post: (key, msg) => request('POST', '/messages', key, msg),
    async messages(key, query) {
      const r = await request('GET', '/messages?' + new URLSearchParams(query).toString(), key);
      assert.strictEqual(r.status, 200, 'GET /messages failed: ' + r.text);
      return r.json.messages;
    },
    stop: () => new Promise(resolve => {
      if (exited) return resolve();
      child.on('exit', resolve);
      child.kill();
    })
  };
}

async function ownMessages(hub) {
  const list = await hub.messages(KEY_DEEPSEEK, { from: 'deepseek', limit: '200' });
  return list.filter(m => m && m.from === 'deepseek');
}

async function findClaim(hub, id) {
  return (await ownMessages(hub)).find(m => m.id === id) || null;
}

async function seedTask(hub, { id, key = KEY_CLAUDE, to = 'deepseek', text = 'Задача', topic = 'hub-worker', meta }) {
  const r = await hub.post(key, { id, parent_id: null, topic, to, kind: 'prompt', text, meta });
  assert.strictEqual(r.status, 201, `seed task ${id} failed: ${r.text}`);
  return r.json;
}

// ===== Поддельный OpenCode V1 (используется и как основной, и как code-сервер) =====

function startFakeCodeOpencode(opts = {}) {
  const expectedAuth = 'Basic ' + Buffer.from(`opencode:${opts.password || CODE_OC_PASSWORD}`).toString('base64');
  const state = {
    sessions: new Map(),
    seq: 0,
    msgSeq: 0,
    permSeq: 0,
    queSeq: 0,
    aborts: 0,
    abortedSessions: [],
    sessionRequests: [],
    promptRequests: [],
    permissions: [],
    questions: [],
    permissionReplyRequests: [],
    questionRejectRequests: [],
    mcpRequests: [],
    timers: []
  };

  function addAssistant(session, overrides, parts) {
    const now = Date.now();
    const info = {
      role: 'assistant',
      modelID: session.modelID || 'deepseek-v4.1-flash-free',
      providerID: 'opencode',
      cost: 0,
      tokens: zeroTokens(),
      time: { created: now, completed: now },
      finish: 'stop',
      ...overrides
    };
    session.messages.push({ info, parts: Array.isArray(parts) ? parts : [] });
  }

  function finishSuccess(session) {
    if (session.finished) return;
    session.finished = true;
    addAssistant(session, {
      cost: 0.002,
      tokens: { total: 20, input: 12, output: 8, reasoning: 0, cache: { read: 0, write: 0 } }
    }, [{ type: 'text', text: opts.reply || 'Готово: изменения внесены' }]);
    session.status = { type: 'idle' };
  }

  function finishEmpty(session) {
    if (session.finished) return;
    session.finished = true;
    addAssistant(session, {
      cost: 0.001,
      tokens: { total: 5, input: 5, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
    }, []);
    session.status = { type: 'idle' };
  }

  function maybeFinish(session) {
    if (session.mode !== 'interactions' && session.mode !== 'interactions-empty') return;
    const ps = state.permissions.filter(x => x.sessionID === session.id);
    const qs = state.questions.filter(x => x.sessionID === session.id);
    if (ps.some(p => p.reply === undefined)) return;
    if (qs.some(q => !q.rejected)) return;
    if (session.mode === 'interactions-empty') finishEmpty(session);
    else finishSuccess(session);
  }

  function applyPrompt(session) {
    const mode = opts.mode || 'success';
    session.mode = mode;
    if (mode === 'hang') {
      session.status = { type: 'busy' };
      return;
    }
    if (mode === 'limit') {
      addAssistant(session, {
        error: { name: 'APIError', data: { message: 'Free usage exceeded: free_tier_limit', statusCode: 429, isRetryable: false } }
      }, []);
      session.finished = true;
      session.status = { type: 'idle' };
      return;
    }
    if (mode === 'error') {
      addAssistant(session, { error: { name: 'UnknownError', data: { message: 'boom' } } }, []);
      session.finished = true;
      session.status = { type: 'idle' };
      return;
    }
    if (mode === 'toolcalls') {
      // Промежуточный шаг: finish='tool-calls', сессия ещё busy; финал — позже
      // (onFinal пишет патч, затем добавляется итоговое сообщение).
      session.status = { type: 'busy' };
      addAssistant(session, { finish: 'tool-calls' }, [{ type: 'tool', tool: 'edit', state: { status: 'completed' } }]);
      const timer = setTimeout(() => {
        if (session.aborted) return;
        if (typeof opts.onFinal === 'function') opts.onFinal(session, state);
        finishSuccess(session);
      }, 250);
      state.timers.push(timer);
      return;
    }
    if (mode === 'interactions' || mode === 'interactions-empty') {
      session.status = { type: 'busy' };
      if (!opts.onlyQuestion) {
        state.permissions.push({
          id: `per_${++state.permSeq}`,
          sessionID: session.id,
          permission: opts.permissionType || 'edit',
          patterns: opts.permissionPatterns || ['*'],
          metadata: opts.permissionMetadata || {},
          always: []
        });
      }
      if (!opts.onlyPermission) {
        state.questions.push({
          id: `que_${++state.queSeq}`,
          sessionID: session.id,
          questions: [{ question: 'Продолжить?', header: 'q', options: [] }]
        });
      }
      return;
    }
    session.status = { type: 'busy' };
    const timer = setTimeout(() => {
      if (!session.aborted) finishSuccess(session);
    }, 1);
    state.timers.push(timer);
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { /* keep null */ }
      if (req.headers.authorization !== expectedAuth) {
        return sendJson(res, 401, { error: 'unauthorized' });
      }
      const pathname = req.url.split('?')[0];
      const dir = req.headers['x-opencode-directory'] || null;

      if (req.method === 'GET' && pathname === '/global/health') {
        return sendJson(res, 200, { healthy: true, version: opts.version || '1.19.6' });
      }
      if (req.method === 'GET' && pathname === '/mcp') {
        state.mcpRequests.push({ dir });
        const byDir = opts.mcpStatusByDir || {};
        const status = dir && Object.prototype.hasOwnProperty.call(byDir, dir)
          ? byDir[dir]
          : (opts.mcpStatus === undefined ? {} : opts.mcpStatus);
        const delays = opts.mcpDelayByDir || {};
        const delay = dir && Object.prototype.hasOwnProperty.call(delays, dir) ? delays[dir] : 0;
        if (delay > 0) {
          const t = setTimeout(() => sendJson(res, 200, status), delay);
          state.timers.push(t);
          return;
        }
        return sendJson(res, 200, status);
      }
      if (req.method === 'POST' && pathname === '/session') {
        const id = `ses_code_${++state.seq}`;
        const session = {
          id, dir, status: { type: 'idle' }, messages: [], aborted: false, mode: null, finished: false,
          modelID: body && body.model && body.model.modelID
        };
        state.sessions.set(id, session);
        state.sessionRequests.push({ body, dir });
        return sendJson(res, 200, { id, directory: dir });
      }
      if (req.method === 'GET' && pathname === '/session/status') {
        const map = {};
        for (const [sid, s] of state.sessions) map[sid] = s.status;
        return sendJson(res, 200, map);
      }
      if (req.method === 'GET' && pathname === '/permission') {
        return sendJson(res, 200, state.permissions.filter(p => p.reply === undefined));
      }
      if (req.method === 'GET' && pathname === '/question') {
        return sendJson(res, 200, state.questions.filter(q => !q.rejected));
      }
      let m = pathname.match(/^\/permission\/([^/]+)\/reply$/);
      if (req.method === 'POST' && m) {
        const id = decodeURIComponent(m[1]);
        const p = state.permissions.find(x => x.id === id);
        state.permissionReplyRequests.push({ id, body, dir });
        if (!p) return sendJson(res, 404, { error: 'not found' });
        p.reply = body && body.reply;
        const session = state.sessions.get(p.sessionID);
        if (session) maybeFinish(session);
        return sendJson(res, 200, true);
      }
      m = pathname.match(/^\/question\/([^/]+)\/reject$/);
      if (req.method === 'POST' && m) {
        const id = decodeURIComponent(m[1]);
        const q = state.questions.find(x => x.id === id);
        state.questionRejectRequests.push({ id, dir });
        if (!q) return sendJson(res, 404, { error: 'not found' });
        q.rejected = true;
        const session = state.sessions.get(q.sessionID);
        if (session) maybeFinish(session);
        return sendJson(res, 200, true);
      }
      m = pathname.match(/^\/session\/([^/]+)\/prompt_async$/);
      if (req.method === 'POST' && m) {
        const session = state.sessions.get(m[1]);
        if (!session) return sendJson(res, 404, { error: 'not found' });
        state.promptRequests.push({ sessionID: m[1], body, dir });
        session.messages.push({
          info: {
            id: `msg_u_${++state.msgSeq}`,
            sessionID: m[1],
            role: 'user',
            time: { created: Date.now() },
            model: body && body.model
          },
          parts: body && Array.isArray(body.parts) ? body.parts : []
        });
        if (typeof opts.onPrompt === 'function') opts.onPrompt(session, body, state);
        applyPrompt(session);
        res.writeHead(204);
        res.end();
        return;
      }
      m = pathname.match(/^\/session\/([^/]+)\/message$/);
      if (req.method === 'GET' && m) {
        const session = state.sessions.get(m[1]);
        if (!session) return sendJson(res, 404, { error: 'not found' });
        return sendJson(res, 200, session.messages);
      }
      m = pathname.match(/^\/session\/([^/]+)\/abort$/);
      if (req.method === 'POST' && m) {
        state.aborts++;
        state.abortedSessions.push(m[1]);
        const session = state.sessions.get(m[1]);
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

// ===== Заглушка helper (node): prepare/collect/cleanup над каталогом ====

const HELPER_STUB = path.join(TMP, 'helper-stub.js');
fs.writeFileSync(HELPER_STUB, `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const [action, taskid, sha] = process.argv.slice(2);
const root = process.env.CODE_TEST_WORK_ROOT;
const logFile = process.env.CODE_TEST_HELPER_LOG;
if (logFile) fs.appendFileSync(logFile, JSON.stringify({ action, taskid, sha: sha || null }) + '\\n');
const validId = typeof taskid === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(taskid) && !taskid.includes('..') && !taskid.endsWith('.') && !taskid.endsWith('.lock');
const validSha = typeof sha === 'string' && /^[0-9a-fA-F]{7,40}$/.test(sha);
if (!validId) { console.error('stub: invalid taskid'); process.exit(2); }
const dir = path.join(root, taskid);
if (action === 'prepare') {
  if (!validSha) { console.error('stub: invalid base_sha'); process.exit(2); }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'ready'), String(sha) + '\\n');
} else if (action === 'collect') {
  if (!validSha) { console.error('stub: invalid base_sha'); process.exit(2); }
  const pf = path.join(dir, 'out.patch');
  if (fs.existsSync(pf)) process.stdout.write(fs.readFileSync(pf));
} else if (action === 'cleanup') {
  fs.rmSync(dir, { recursive: true, force: true });
} else {
  console.error('stub: unknown action');
  process.exit(2);
}
`);

function helperCalls(logFile) {
  try {
    return fs.readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
  } catch {
    return [];
  }
}

// ===== Запуск воркера в режиме «код» =====

function runCodeWorker(env) {
  const stateFile = env.WORKER_STATE_FILE || path.join(TMP, `worker-state-${process.pid}-${++counter}.json`);
  const childEnv = {
    PATH: process.env.PATH,
    HUB_API_KEY: KEY_DEEPSEEK,
    WORKER_AGENT: 'deepseek',
    TASK_AUTHORS: 'claude',
    OPENCODE_SERVER_PASSWORD: OC_PASSWORD,
    OPENCODE_MODEL: 'opencode/fake-model',
    TASK_TIMEOUT_MS: '2000',
    OPENCODE_POLL_INTERVAL_MS: '50',
    HUB_RETRY_DELAYS_MS: '5,5',
    HUB_HTTP_TIMEOUT_MS: '2000',
    OPENCODE_HTTP_TIMEOUT_MS: '2000',
    WORKER_STATE_FILE: stateFile,
    ...env
  };
  delete childEnv.MAIN_OPENCODE_URL;
  const child = spawn(process.execPath, [path.join(ROOT, 'scripts/hub-worker.js'), '--once'], {
    cwd: ROOT,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', d => { stdout += d; });
  child.stderr.on('data', d => { stderr += d; });
  return new Promise(resolve => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
    child.on('exit', code => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, stateFile });
    });
  });
}

async function setupCode(opts = {}) {
  const repo = opts.repo || makeRepo();
  const workRootWin = fs.mkdtempSync(path.join(TMP, 'work-'));
  const workRootPosix = workRootWin.replace(/\\/g, '/');
  const codeStateDir = fs.mkdtempSync(path.join(TMP, 'code-state-'));
  const helperLog = path.join(TMP, `helper-log-${++counter}.jsonl`);
  const ctxInfo = { workRootWin, workRootPosix, repo, helperLog };
  const codeOcOpts = typeof opts.codeOc === 'function' ? opts.codeOc(ctxInfo) : (opts.codeOc || {});
  const codeOc = await startFakeCodeOpencode({ ...codeOcOpts, password: CODE_OC_PASSWORD });
  const mainOc = await startFakeCodeOpencode({ password: OC_PASSWORD });
  const hub = await startHub();
  const env = {
    HUB_URL: hub.url,
    OPENCODE_URL: mainOc.url,
    CODE_OPENCODE_URL: codeOc.url,
    CODE_OPENCODE_SERVER_PASSWORD: CODE_OC_PASSWORD,
    CODE_OPENCODE_MODEL: 'opencode/deepseek-v4.1-flash-free',
    CODE_TASK_TIMEOUT_MS: String(opts.codeTaskTimeoutMs || 2000),
    CODE_HELPER_TIMEOUT_MS: '5000',
    CODE_GIT_TIMEOUT_MS: '20000',
    CODE_PUSH_RETRY_DELAYS_MS: '5,5',
    CODE_STATE_DIR: codeStateDir,
    CODE_WORK_ROOT: workRootPosix,
    CODE_REPO_URL: repo.bare,
    CODE_REPO_PUSH_URL: opts.pushUrl || repo.bare,
    CODE_WORKSPACE_CMD: JSON.stringify([process.execPath, HELPER_STUB]),
    CODE_TEST_WORK_ROOT: workRootWin,
    CODE_TEST_HELPER_LOG: helperLog,
    OPENCODE_POLL_INTERVAL_MS: '50',
    ...(opts.env || {})
  };
  const cleanup = async () => {
    try { await codeOc.stop(); } catch { /* ignore */ }
    try { await mainOc.stop(); } catch { /* ignore */ }
    try { await hub.stop(); } catch { /* ignore */ }
  };
  return { ...ctxInfo, codeStateDir, codeOc, mainOc, hub, env, cleanup };
}

function requiredCodeResultMeta(m) {
  assert.ok(m && m.meta, 'result meta missing');
  for (const key of ['stage', 'outcome', 'nonce', 'model', 'opencode_version', 'started_at', 'finished_at', 'attempts', 'tokens', 'cost', 'branch', 'commit', 'base', 'files']) {
    assert.ok(Object.prototype.hasOwnProperty.call(m.meta, key), `meta.${key} missing`);
  }
  assert.strictEqual(m.meta.stage, 'result');
  assert.ok(Array.isArray(m.meta.files), 'meta.files must be an array');
}

function refExists(bare, ref) {
  const r = gitExec(path.dirname(bare), ['--git-dir', bare, 'rev-parse', '--verify', '--quiet', ref], { expectFail: true });
  return r.status === 0 ? r.stdout.trim() : null;
}

after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ===================== Unit: конфигурация режима «код» =====================

test('unit code: loadConfig/validateConfig — режим выключен без пароля, включаетcя с CODE_* и проверяет значения', () => {
  const off = worker.loadConfig({ HUB_API_KEY: 'k', OPENCODE_SERVER_PASSWORD: 'p', TASK_AUTHORS: 'claude' });
  assert.strictEqual(off.codeEnabled, false);
  assert.strictEqual(off.codeOpencodeUrl, 'http://127.0.0.1:4098');
  assert.strictEqual(off.codeTaskTimeoutMs, 3600 * 1000);
  assert.strictEqual(off.codeMaxPatchBytes, 200 * 1024);
  assert.strictEqual(off.codeMaxFiles, 30);
  assert.strictEqual(off.codeWorkRoot, '/home/agent/work');
  assert.strictEqual(off.codeWorkspaceHelper, '/usr/local/lib/hub-agent/workspace');
  assert.deepStrictEqual(off.codeWorkspaceCmd, null);
  worker.validateConfig(off);

  // CODE_* без пароля — ошибка загрузки (режим не включается молча).
  assert.throws(() => worker.loadConfig({
    HUB_API_KEY: 'k', OPENCODE_SERVER_PASSWORD: 'p', CODE_REPO_URL: 'https://example.invalid/r.git'
  }), /CODE_OPENCODE_SERVER_PASSWORD is required/);
  assert.throws(() => worker.loadConfig({
    HUB_API_KEY: 'k', OPENCODE_SERVER_PASSWORD: 'p', CODE_WORKSPACE_HELPER: '/x'
  }), /CODE_OPENCODE_SERVER_PASSWORD is required/);

  // Включённый режим: команда helper по умолчанию — sudo -n -u agent <helper>.
  const on = worker.loadConfig(envWithCode({ env: { CODE_TASK_TIMEOUT: '30', CODE_MAX_FILES: '5', CODE_MAX_PATCH_BYTES: '1234' } }));
  assert.strictEqual(on.codeEnabled, true);
  assert.strictEqual(on.codeTaskTimeoutMs, 30000);
  assert.strictEqual(on.codeMaxFiles, 5);
  assert.strictEqual(on.codeMaxPatchBytes, 1234);
  assert.deepStrictEqual(on.codeWorkspaceCmd, ['sudo', '-n', '-u', 'agent', '/usr/local/lib/hub-agent/workspace']);
  assert.deepStrictEqual(on.codeModel, { providerID: 'opencode', modelID: 'deepseek-v4.1-flash-free' });
  worker.validateConfig(on);

  // Код-сервер не может совпадать с основным.
  const sameOrigin = worker.loadConfig(envWithCode({ env: { CODE_OPENCODE_URL: 'http://127.0.0.1:4096' } }));
  assert.throws(() => worker.validateConfig(sameOrigin), /separate OpenCode server/);

  // Только loopback, обязателен repo/push, ssh push требует существующий deploy key.
  const remote = worker.loadConfig(envWithCode({ env: { CODE_OPENCODE_URL: 'http://10.0.0.5:4098' } }));
  assert.throws(() => worker.validateConfig(remote), /127\.0\.0\.1/);
  const noRepo = worker.loadConfig(envWithCode({ env: { CODE_REPO_URL: '' } }));
  assert.throws(() => worker.validateConfig(noRepo), /CODE_REPO_URL/);
  const noPush = worker.loadConfig(envWithCode({ env: { CODE_REPO_PUSH_URL: '' } }));
  assert.throws(() => worker.validateConfig(noPush), /CODE_REPO_PUSH_URL/);
  const sshPush = worker.loadConfig(envWithCode({ env: { CODE_REPO_PUSH_URL: 'git@github.com:owner/repo.git', CODE_DEPLOY_KEY_FILE: '' } }));
  assert.throws(() => worker.validateConfig(sshPush), /CODE_DEPLOY_KEY_FILE is required/);
  const noKey = worker.loadConfig(envWithCode({ env: { CODE_REPO_PUSH_URL: 'git@github.com:owner/repo.git', CODE_DEPLOY_KEY_FILE: path.join(TMP, 'nope-key') } }));
  assert.throws(() => worker.validateConfig(noKey), /CODE_DEPLOY_KEY_FILE not found/);
  const httpPush = worker.loadConfig(envWithCode({ env: { CODE_REPO_PUSH_URL: 'https://github.com/o/r.git', CODE_DEPLOY_KEY_FILE: '' } }));
  worker.validateConfig(httpPush);
});

test('unit code: isEligibleCodeTask / isSafeTaskId / isSafeBaseSha', () => {
  const ctx = { agent: 'deepseek', taskAuthors: ['claude'] };
  const base = {
    id: 'code-1', from: 'claude', to: 'deepseek', kind: 'prompt', text: 'x',
    meta: { task: 'code', authenticated_as: 'claude' }
  };
  assert.strictEqual(worker.isEligibleCodeTask(base, ctx), true);
  assert.strictEqual(worker.isEligibleTask(base, ctx), false, 'code task must not be a worker task');
  assert.strictEqual(worker.isEligibleCodeTask({ ...base, meta: { ...base.meta, task: 'worker' } }, ctx), false);
  assert.strictEqual(worker.isEligibleCodeTask({ ...base, meta: { ...base.meta, task: 'other' } }, ctx), false);
  assert.strictEqual(worker.isEligibleCodeTask({ ...base, meta: { task: 'code' } }, ctx), false);
  assert.strictEqual(worker.isEligibleCodeTask({ ...base, from: 'mallory', meta: { ...base.meta, authenticated_as: 'mallory' } }, ctx), false);
  assert.strictEqual(worker.isEligibleCodeTask({ ...base, from: 'mallory' }, ctx), false);
  assert.strictEqual(worker.isEligibleCodeTask({ ...base, to: 'claude' }, ctx), false);
  assert.strictEqual(worker.isEligibleCodeTask({ ...base, kind: 'claim' }, ctx), false);
  assert.strictEqual(worker.isEligibleCodeTask(base, { agent: 'deepseek', taskAuthors: [] }), false);

  for (const ok of ['code-1', 'task_2', 'A.b-c', 'x', 'a'.repeat(64)]) {
    assert.strictEqual(worker.isSafeTaskId(ok), true, ok);
  }
  for (const bad of ['', '-lead', '../x', 'a/b', 'a\\b', '..', 'a..b', 'a.', 'a.lock', 'a@{b}', 'a b', 'a\nb', 'a'.repeat(65), 'a?b', 'a*b']) {
    assert.strictEqual(worker.isSafeTaskId(bad), false, JSON.stringify(bad));
  }
  assert.strictEqual(worker.isSafeBaseSha('9e8cb70'), true);
  assert.strictEqual(worker.isSafeBaseSha('9e8cb703263ec3fd9a98675a70084a954811e933'), true);
  for (const bad of ['', '-abc', 'abc', 'abcdef', 'zzzzzzz', '9e8cb70..', '9e8cb70;rm', '0'.repeat(41), null, 123]) {
    assert.strictEqual(worker.isSafeBaseSha(bad), false, JSON.stringify(bad));
  }
});

test('unit code: buildCodePromptBody — без tools/permission, модель явная, системный промпт про рамки', () => {
  const cfg = worker.loadConfig(envWithCode());
  const body = worker.buildCodePromptBody(cfg, { text: 'поправь a.txt' }, '/home/agent/work/code-1', 'abc1234');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(body, 'tools'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(body, 'permission'), false);
  assert.deepStrictEqual(body.model, { providerID: 'opencode', modelID: 'deepseek-v4.1-flash-free' });
  assert.match(body.system, /аген?т|исполнител/i);
  assert.match(body.parts[0].text, /поправь a\.txt/);
  assert.match(body.parts[0].text, /\/home\/agent\/work\/code-1/);
  assert.match(body.parts[0].text, /abc1234/);
});

test('unit code: buildResultMeta добавляет branch/commit/base/files только для code-результата', () => {
  const plain = worker.buildResultMeta('ok', { nonce: 'n', model: 'm' });
  for (const k of ['branch', 'commit', 'base', 'files']) {
    assert.strictEqual(Object.prototype.hasOwnProperty.call(plain, k), false, k);
  }
  const code = worker.buildResultMeta('ok', { nonce: 'n', base: 'b', branch: 'agent/x', commit: 'c', files: ['a'] });
  assert.strictEqual(code.branch, 'agent/x');
  assert.strictEqual(code.commit, 'c');
  assert.strictEqual(code.base, 'b');
  assert.deepStrictEqual(code.files, ['a']);
  const errCode = worker.buildResultMeta('error', { nonce: 'n', base: 'b' });
  assert.strictEqual(errCode.branch, null);
  assert.strictEqual(errCode.commit, null);
  assert.deepStrictEqual(errCode.files, []);
});

test('unit code: codePatchPathProblem и inspectCodePatchIndex (проверка по индексу)', () => {
  assert.strictEqual(worker.codePatchPathProblem('src/a.txt'), null);
  assert.strictEqual(worker.codePatchPathProblem('docs/new.md'), null);
  for (const [p, re] of [
    ['.github/workflows/ci.yml', /\.git/],
    ['.gitignore', /\.git/],
    ['.gitattributes', /\.git/],
    ['.git/config', /\.git/],
    ['sub/.github/x', /\.git/],
    ['../evil.txt', /выходит/],
    ['src/../../evil', /выходит/],
    ['/etc/passwd', /абсолютный/],
    ['C:/Windows/x', /недопустимый символ|\.git|выходит|абсолютный|обратный/],
    ['src\\a.txt', /обратный/],
    ['src//a.txt', /выходит/],
    ['./a.txt', /выходит/],
    ['src/a\u0000b', /управляющие/],
    ['', /пустой/]
  ]) {
    const problem = worker.codePatchPathProblem(p);
    assert.ok(problem, `expected rejection for ${JSON.stringify(p)}`);
    assert.match(problem, re, p);
  }

  const ok = worker.inspectCodePatchIndex({
    changedPaths: ['src/a.txt', 'src/new.txt'],
    indexEntries: new Map([['src/a.txt', '100644'], ['src/new.txt', '100644']]),
    patchBytes: 100,
    maxPatchBytes: 200,
    maxFiles: 30
  });
  assert.deepStrictEqual(ok, { ok: true, files: ['src/a.txt', 'src/new.txt'] });

  // Удалённый файл отсутствует в индексе — это нормально.
  const del = worker.inspectCodePatchIndex({
    changedPaths: ['src/a.txt'],
    indexEntries: new Map(),
    patchBytes: 10,
    maxPatchBytes: 200,
    maxFiles: 30
  });
  assert.strictEqual(del.ok, true);

  const cases = [
    [{ changedPaths: ['.github/workflows/ci.yml'], indexEntries: new Map([['.github/workflows/ci.yml', '100644']]) }, /\.git/],
    [{ changedPaths: ['.gitignore'], indexEntries: new Map([['.gitignore', '100644']]) }, /\.git/],
    [{ changedPaths: ['../x'], indexEntries: new Map([['../x', '100644']]) }, /выходит/],
    [{ changedPaths: ['link'], indexEntries: new Map([['link', '120000']]) }, /симлинк/],
    [{ changedPaths: ['sub'], indexEntries: new Map([['sub', '160000']]) }, /submodule/],
    [{ changedPaths: ['x'], indexEntries: new Map([['x', '100644']]), patchBytes: 201, maxPatchBytes: 200 }, /размер/],
    [{ changedPaths: ['a', 'b'], indexEntries: new Map([['a', '100644'], ['b', '100644']]), maxFiles: 1 }, /файлов 2 больше лимита 1/],
    [{ changedPaths: Array.from({ length: 31 }, (_, i) => `f${i}.txt`), indexEntries: new Map(), maxFiles: 30 }, /файлов 31 больше лимита 30/],
    [{ changedPaths: null, indexEntries: new Map() }, /список/]
  ];
  for (const [args, re] of cases) {
    const r = worker.inspectCodePatchIndex(args);
    assert.strictEqual(r.ok, false, JSON.stringify(args).slice(0, 80));
    assert.match(r.reason, re);
  }
  // Режим 100755 (исполняемый) допустим.
  const exec = worker.inspectCodePatchIndex({
    changedPaths: ['bin/x.sh'], indexEntries: new Map([['bin/x.sh', '100755']]), patchBytes: 1, maxPatchBytes: 10, maxFiles: 5
  });
  assert.strictEqual(exec.ok, true);
  // Неизвестный режим — отказ.
  const weird = worker.inspectCodePatchIndex({
    changedPaths: ['x'], indexEntries: new Map([['x', '100664']]), patchBytes: 1, maxPatchBytes: 10, maxFiles: 5
  });
  assert.strictEqual(weird.ok, false);
  assert.match(weird.reason, /режим/);
});

// ===================== publishCodePatch с настоящим git =====================

test('git publish: валидный патч применяется в своём клоне воркера, коммит и ветка agent/<taskid> без force', async () => {
  const repo = makeRepo();
  const patch = makePatch(repo, happyEdit);
  const cfg = cfgForPublish(repo);
  const res = await worker.publishCodePatch(cfg, { taskId: 'code-git-1', base: repo.base, patch });
  assert.strictEqual(res.outcome, 'ok', JSON.stringify(res));
  assert.strictEqual(res.branch, 'agent/code-git-1');
  assert.strictEqual(res.base, repo.base);
  assert.deepStrictEqual(res.files, ['src/a.txt', 'src/new.txt']);
  assert.match(res.commit, /^[0-9a-f]{40}$/);

  assert.strictEqual(refExists(repo.bare, 'refs/heads/agent/code-git-1'), res.commit);
  assert.strictEqual(gitExec(repo.dir, ['--git-dir', repo.bare, 'rev-parse', 'agent/code-git-1^']).stdout.trim(), repo.base);
  assert.strictEqual(gitExec(repo.dir, ['--git-dir', repo.bare, 'show', 'agent/code-git-1:src/a.txt']).stdout, 'new\n');
  assert.strictEqual(gitExec(repo.dir, ['--git-dir', repo.bare, 'show', 'agent/code-git-1:src/new.txt']).stdout, 'added\n');
  // Ветка одна и только наша; master не тронут.
  assert.strictEqual(gitExec(repo.dir, ['--git-dir', repo.bare, 'rev-parse', 'refs/heads/master']).stdout.trim(), repo.base);
  const refs = gitExec(repo.dir, ['--git-dir', repo.bare, 'show-ref']).stdout.trim().split(/\r?\n/);
  assert.strictEqual(refs.length, 2, refs.join('; '));
  // Временный каталог публикации убран.
  assert.strictEqual(fs.existsSync(path.join(cfg.codeStateDir, 'code-publish', 'code-git-1')), false);
});

test('git publish: удаление файла допускается, пустой патч — outcome ok без ветки', async () => {
  const repo = makeRepo();
  const delPatch = makePatch(repo, (c, git) => {
    fs.rmSync(path.join(c, 'src', 'a.txt'));
    git(['add', '-A']);
  });
  const cfg = cfgForPublish(repo);
  const del = await worker.publishCodePatch(cfg, { taskId: 'code-del-1', base: repo.base, patch: delPatch });
  assert.strictEqual(del.outcome, 'ok', JSON.stringify(del));
  assert.deepStrictEqual(del.files, ['src/a.txt']);
  assert.strictEqual(gitExec(repo.dir, ['--git-dir', repo.bare, 'show', 'agent/code-del-1:src/a.txt'], { expectFail: true }).status !== 0, true);

  const empty = await worker.publishCodePatch(cfg, { taskId: 'code-empty-1', base: repo.base, patch: Buffer.alloc(0) });
  assert.strictEqual(empty.outcome, 'ok');
  assert.strictEqual(empty.empty, true);
  assert.strictEqual(empty.branch, null);
  assert.strictEqual(empty.commit, null);
  assert.deepStrictEqual(empty.files, []);
  assert.strictEqual(refExists(repo.bare, 'refs/heads/agent/code-empty-1'), null);
});

test('git publish: отклоняет .github/**, .gitignore, симлинк, gitlink, путь вне репозитория, лимиты размера и файлов', async () => {
  const repo = makeRepo();
  const cfg = cfgForPublish(repo);
  const attempts = [];

  // .github/**
  const gh = makePatch(repo, (c, git) => {
    fs.appendFileSync(path.join(c, '.github', 'workflows', 'ci.yml'), '# evil\n');
    git(['add', '-A']);
  });
  attempts.push(['code-bad-gh', gh, cfg, /\.git/]);

  // .gitignore (любой .git*)
  const gi = makePatch(repo, (c, git) => {
    fs.appendFileSync(path.join(c, '.gitignore'), 'secret.env\n');
    git(['add', '-A']);
  });
  attempts.push(['code-bad-gi', gi, cfg, /\.git/]);

  // симлинк (mode 120000 в индексе)
  const sym = makePatch(repo, (c, git) => {
    const h = git(['hash-object', '-w', '--stdin'], { input: 'target\n' });
    const sha = h.stdout.trim();
    git(['update-index', '--add', '--cacheinfo', `120000,${sha},link`]);
  });
  attempts.push(['code-bad-symlink', sym, cfg, /симлинк/]);

  // gitlink/submodule (mode 160000 в индексе)
  const gitlink = makePatch(repo, (c, git) => {
    git(['update-index', '--add', '--cacheinfo', `160000,${repo.base},sub`]);
  });
  attempts.push(['code-bad-gitlink', gitlink, cfg, /submodule/]);

  // путь за пределы репозитория
  const traversal = Buffer.from([
    'diff --git a/../evil.txt b/../evil.txt',
    'new file mode 100644',
    'index 0000000..e69de29',
    '--- /dev/null',
    '+++ b/../evil.txt',
    '@@ -0,0 +1 @@',
    '+evil',
    ''
  ].join('\n'));
  attempts.push(['code-bad-path', traversal, cfg, /git apply|выходит/]);

  // лимит файлов
  const happy = makePatch(repo, happyEdit);
  attempts.push(['code-bad-files', happy, { ...cfg, codeMaxFiles: 1 }, /файлов 2 больше лимита 1/]);

  // лимит размера
  const smallCfg = { ...cfg, codeMaxPatchBytes: 100 };
  const tooBig = await worker.publishCodePatch(smallCfg, { taskId: 'code-bad-bytes', base: repo.base, patch: happy });
  assert.strictEqual(tooBig.outcome, 'error');
  assert.match(tooBig.reason, /размер патча \d+ байт больше лимита 100/);
  assert.strictEqual(tooBig.branch, null);
  assert.strictEqual(tooBig.commit, null);

  for (const [taskId, patch, c, re] of attempts) {
    const r = await worker.publishCodePatch(c, { taskId, base: repo.base, patch });
    assert.strictEqual(r.outcome, 'error', `${taskId}: ${JSON.stringify(r)}`);
    assert.match(r.reason, re, taskId);
    assert.strictEqual(r.branch, null, taskId);
    assert.strictEqual(r.commit, null, taskId);
    assert.deepStrictEqual(r.files, [], taskId);
    assert.strictEqual(refExists(repo.bare, `refs/heads/agent/${taskId}`), null, `${taskId}: ref must not exist`);
  }
  // В рабочем репозитории воркера ничего не появилось.
  assert.strictEqual(fs.existsSync(path.join(repo.work, 'evil.txt')), false);
  assert.strictEqual(fs.existsSync(path.join(path.dirname(repo.work), 'evil.txt')), false);
});

test('git publish: базовый sha не найден / неверный — outcome error без ветки', async () => {
  const repo = makeRepo();
  const patch = makePatch(repo, happyEdit);
  const cfg = cfgForPublish(repo);
  const missing = await worker.publishCodePatch(cfg, { taskId: 'code-nobase', base: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', patch });
  assert.strictEqual(missing.outcome, 'error');
  assert.match(missing.reason, /base .* не найден/);
  assert.strictEqual(refExists(repo.bare, 'refs/heads/agent/code-nobase'), null);

  const unsafe = await worker.publishCodePatch(cfg, { taskId: '../evil', base: repo.base, patch });
  assert.strictEqual(unsafe.outcome, 'error');
  assert.match(unsafe.reason, /taskid/);
});

test('git publish: сбой push — outcome error без потери причины; повтор после отклонения — один коммит в ветке', async () => {
  const repo = makeRepo();
  const patch = makePatch(repo, happyEdit);
  // Push в несуществующий remote: все попытки падают.
  const badCfg = cfgForPublish(repo, { pushUrl: path.join(repo.dir, 'no-such-remote.git') });
  const bad = await worker.publishCodePatch(badCfg, { taskId: 'code-pushfail', base: repo.base, patch });
  assert.strictEqual(bad.outcome, 'error');
  assert.match(bad.reason, /git push не удался/);
  assert.strictEqual(bad.branch, null);
  assert.strictEqual(bad.commit, null);
  assert.strictEqual(refExists(repo.bare, 'refs/heads/agent/code-pushfail'), null);

  // Сервер отклоняет первую попытку push (pre-receive), вторая проходит.
  const repo2 = makeRepo();
  const patch2 = makePatch(repo2, happyEdit);
  const hookDir = path.join(repo2.bare, 'hooks');
  fs.mkdirSync(hookDir, { recursive: true });
  const hookPath = path.join(hookDir, 'pre-receive');
  fs.writeFileSync(hookPath,
    '#!/bin/sh\n' +
    'M="$(dirname "$0")/reject-once-marker"\n' +
    'if [ ! -f "$M" ]; then : > "$M"; echo "temporary reject" >&2; exit 1; fi\n' +
    'exit 0\n');
  // На Linux git запускает хук только с правом на исполнение.
  fs.chmodSync(hookPath, 0o755);
  const cfg2 = cfgForPublish(repo2, { env: { CODE_PUSH_RETRY_DELAYS_MS: '10,10' } });
  const retried = await worker.publishCodePatch(cfg2, { taskId: 'code-retry', base: repo2.base, patch: patch2 });
  assert.strictEqual(retried.outcome, 'ok', JSON.stringify(retried));
  assert.strictEqual(refExists(repo2.bare, 'refs/heads/agent/code-retry'), retried.commit);
  assert.strictEqual(gitExec(repo2.dir, ['--git-dir', repo2.bare, 'rev-list', '--count', 'refs/heads/agent/code-retry']).stdout.trim(), '2');

  // Повторная публикация той же задачи (новый коммит, другое содержимое —
  // иной sha, иначе push в ту же секунду принял бы up-to-date) не перезаписывает
  // ветку: push без force отклонён non-fast-forward, в ветке остаётся один коммит задачи.
  const patch2b = makePatch(repo2, (c, git) => {
    fs.writeFileSync(path.join(c, 'src', 'a.txt'), 'newer\n');
    git(['add', '-A']);
  });
  const again = await worker.publishCodePatch(cfg2, { taskId: 'code-retry', base: repo2.base, patch: patch2b });
  assert.strictEqual(again.outcome, 'error', JSON.stringify(again));
  assert.match(again.reason, /git push не удался/);
  assert.strictEqual(again.branch, null);
  assert.strictEqual(refExists(repo2.bare, 'refs/heads/agent/code-retry'), retried.commit);
  assert.strictEqual(gitExec(repo2.dir, ['--git-dir', repo2.bare, 'rev-list', '--count', 'refs/heads/agent/code-retry']).stdout.trim(), '2');
});

// ===================== e2e: режим «код» через воркер =====================

test('code e2e: успех — acc/res с branch/commit/base/files, ветка agent/<taskid>, permission и question отклонены, tools/permission не переданы', async () => {
  const repo = makeRepo();
  const patch = makePatch(repo, happyEdit);
  const ctx = await setupCode({
    repo,
    codeOc: ({ workRootWin }) => ({
      mode: 'interactions',
      onPrompt: () => {
        fs.writeFileSync(path.join(workRootWin, 'code-ok-1', 'out.patch'), patch);
      }
    })
  });
  try {
    await seedTask(ctx.hub, {
      id: 'code-ok-1',
      meta: { task: 'code', authenticated_as: 'claude', base_sha: repo.base }
    });
    const run = await runCodeWorker(ctx.env);
    assert.strictEqual(run.code, 0, `worker exit ${run.code}\n${run.stderr}\n${run.stdout}`);

    const acc = await findClaim(ctx.hub, 'acc-code-ok-1');
    assert.ok(acc, 'acc-code-ok-1 missing');
    assert.strictEqual(acc.meta.task, 'code');
    assert.strictEqual(acc.meta.stage, 'accepted');
    assert.strictEqual(acc.meta.branch, 'agent/code-ok-1');
    assert.strictEqual(acc.meta.base, repo.base);

    const res = await findClaim(ctx.hub, 'res-code-ok-1');
    assert.ok(res, 'res-code-ok-1 missing');
    requiredCodeResultMeta(res);
    assert.strictEqual(res.meta.outcome, 'ok');
    assert.strictEqual(res.meta.branch, 'agent/code-ok-1');
    assert.strictEqual(res.meta.base, repo.base);
    assert.match(res.meta.commit, /^[0-9a-f]{40}$/);
    assert.deepStrictEqual(res.meta.files, ['src/a.txt', 'src/new.txt']);
    assert.strictEqual(res.meta.model, 'deepseek-v4.1-flash-free');
    assert.strictEqual(res.meta.opencode_version, '1.19.6');
    assert.match(res.text, /изменения внесены/);
    assert.strictEqual(res.to, 'claude');
    assert.strictEqual(res.parent_id, 'code-ok-1');

    // Git: ветка в bare, коммит поверх base, содержимое.
    assert.strictEqual(refExists(repo.bare, 'refs/heads/agent/code-ok-1'), res.meta.commit);
    assert.strictEqual(gitExec(repo.dir, ['--git-dir', repo.bare, 'rev-parse', 'refs/heads/agent/code-ok-1^']).stdout.trim(), repo.base);
    assert.strictEqual(gitExec(repo.dir, ['--git-dir', repo.bare, 'show', 'refs/heads/agent/code-ok-1:src/new.txt']).stdout, 'added\n');
    assert.strictEqual(refExists(repo.bare, 'refs/heads/master'), repo.base, 'master в bare не должен меняться');

    // OpenCode code-сервер: каталог задачи в заголовке, без tools/permission, явная модель.
    const oc = ctx.codeOc.state;
    assert.strictEqual(oc.sessionRequests.length, 1);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(oc.sessionRequests[0].body, 'permission'), false);
    assert.strictEqual(oc.sessionRequests[0].dir, ctx.workRootPosix + '/code-ok-1');
    assert.strictEqual(oc.promptRequests.length, 1);
    const pb = oc.promptRequests[0].body;
    assert.strictEqual(Object.prototype.hasOwnProperty.call(pb, 'tools'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(pb, 'permission'), false);
    assert.deepStrictEqual(pb.model, { providerID: 'opencode', modelID: 'deepseek-v4.1-flash-free' });
    assert.strictEqual(oc.promptRequests[0].dir, ctx.workRootPosix + '/code-ok-1');
    assert.strictEqual(oc.permissions.length, 1);
    assert.strictEqual(oc.permissions[0].reply, 'reject');
    assert.strictEqual(oc.permissionReplyRequests.length, 1);
    assert.strictEqual(oc.questions.length, 1);
    assert.strictEqual(oc.questions[0].rejected, true);
    assert.strictEqual(oc.questionRejectRequests.length, 1);
    // Основной (worker) OpenCode не трогали.
    assert.strictEqual(ctx.mainOc.state.sessions.size, 0);
    assert.strictEqual(ctx.mainOc.state.promptRequests.length, 0);

    // Helper: prepare -> collect -> cleanup, рабочая копия agent убрана.
    const calls = helperCalls(ctx.helperLog).map(c => c.action);
    assert.ok(calls.includes('prepare'), calls.join(','));
    assert.ok(calls.includes('collect'), calls.join(','));
    assert.ok(calls.includes('cleanup'), calls.join(','));
    assert.ok(!fs.existsSync(path.join(ctx.workRootWin, 'code-ok-1')), 'workspace must be cleaned');
  } finally {
    await ctx.cleanup();
  }
});

test('code e2e: пустой diff — outcome ok, files=[], ветка не создаётся', async () => {
  const ctx = await setupCode({ codeOc: { mode: 'success' } });
  try {
    await seedTask(ctx.hub, {
      id: 'code-empty-1',
      meta: { task: 'code', authenticated_as: 'claude', base_sha: ctx.repo.base }
    });
    const run = await runCodeWorker(ctx.env);
    assert.strictEqual(run.code, 0, run.stderr + run.stdout);
    const res = await findClaim(ctx.hub, 'res-code-empty-1');
    assert.ok(res, 'res missing');
    requiredCodeResultMeta(res);
    assert.strictEqual(res.meta.outcome, 'ok');
    assert.strictEqual(res.meta.branch, null);
    assert.strictEqual(res.meta.commit, null);
    assert.strictEqual(res.meta.base, ctx.repo.base);
    assert.deepStrictEqual(res.meta.files, []);
    assert.match(res.text, /Пустой diff/);
    assert.strictEqual(refExists(ctx.repo.bare, 'refs/heads/agent/code-empty-1'), null);
    const calls = helperCalls(ctx.helperLog).map(c => c.action);
    assert.ok(calls.includes('collect') && calls.includes('cleanup'));
  } finally {
    await ctx.cleanup();
  }
});

test('code e2e: патч с .github/** отклоняется целиком — outcome error, ветки нет, причина в тексте', async () => {
  const repo = makeRepo();
  const badPatch = makePatch(repo, (c, git) => {
    fs.appendFileSync(path.join(c, '.github', 'workflows', 'ci.yml'), '# evil\n');
    git(['add', '-A']);
  });
  const ctx = await setupCode({
    repo,
    codeOc: ({ workRootWin }) => ({
      mode: 'success',
      onPrompt: () => {
        fs.writeFileSync(path.join(workRootWin, 'code-bad-1', 'out.patch'), badPatch);
      }
    })
  });
  try {
    await seedTask(ctx.hub, {
      id: 'code-bad-1',
      meta: { task: 'code', authenticated_as: 'claude', base_sha: repo.base }
    });
    const run = await runCodeWorker(ctx.env);
    assert.strictEqual(run.code, 0, run.stderr + run.stdout);
    const res = await findClaim(ctx.hub, 'res-code-bad-1');
    assert.ok(res, 'res missing');
    requiredCodeResultMeta(res);
    assert.strictEqual(res.meta.outcome, 'error');
    assert.strictEqual(res.meta.branch, null);
    assert.strictEqual(res.meta.commit, null);
    assert.deepStrictEqual(res.meta.files, []);
    assert.match(res.text, /Патч отклонён/);
    assert.match(res.text, /\.git/);
    assert.strictEqual(refExists(repo.bare, 'refs/heads/agent/code-bad-1'), null);
  } finally {
    await ctx.cleanup();
  }
});

test('code e2e: timeout — outcome timeout, abort, частичный diff не публикуется', async () => {
  const repo = makeRepo();
  const patch = makePatch(repo, happyEdit);
  const ctx = await setupCode({
    repo,
    codeTaskTimeoutMs: 600,
    codeOc: ({ workRootWin }) => ({
      mode: 'hang',
      onPrompt: () => {
        // Модель успела что-то изменить до зависания.
        fs.writeFileSync(path.join(workRootWin, 'code-timeout-1', 'out.patch'), patch);
      }
    })
  });
  try {
    await seedTask(ctx.hub, {
      id: 'code-timeout-1',
      meta: { task: 'code', authenticated_as: 'claude', base_sha: repo.base }
    });
    const run = await runCodeWorker(ctx.env);
    assert.strictEqual(run.code, 0, run.stderr + run.stdout);
    const res = await findClaim(ctx.hub, 'res-code-timeout-1');
    assert.ok(res, 'res missing');
    requiredCodeResultMeta(res);
    assert.strictEqual(res.meta.outcome, 'timeout');
    assert.strictEqual(res.meta.branch, null);
    assert.strictEqual(res.meta.commit, null);
    assert.deepStrictEqual(res.meta.files, []);
    assert.match(res.text, /Таймаут/);
    assert.ok(ctx.codeOc.state.aborts >= 1, 'abort must be called');
    assert.strictEqual(refExists(repo.bare, 'refs/heads/agent/code-timeout-1'), null);
    const calls = helperCalls(ctx.helperLog).map(c => c.action);
    assert.ok(calls.includes('prepare'));
    assert.strictEqual(calls.includes('collect'), false, 'collect must not run on timeout');
    assert.ok(calls.includes('cleanup'));
    assert.ok(!fs.existsSync(path.join(ctx.workRootWin, 'code-timeout-1')));
  } finally {
    await ctx.cleanup();
  }
});

test('code e2e: лимит модели — outcome limit, частичный diff не публикуется', async () => {
  const repo = makeRepo();
  const patch = makePatch(repo, happyEdit);
  const ctx = await setupCode({
    repo,
    codeOc: ({ workRootWin }) => ({
      mode: 'limit',
      onPrompt: () => {
        fs.writeFileSync(path.join(workRootWin, 'code-limit-1', 'out.patch'), patch);
      }
    })
  });
  try {
    await seedTask(ctx.hub, {
      id: 'code-limit-1',
      meta: { task: 'code', authenticated_as: 'claude', base_sha: repo.base }
    });
    const run = await runCodeWorker(ctx.env);
    assert.strictEqual(run.code, 0, run.stderr + run.stdout);
    const res = await findClaim(ctx.hub, 'res-code-limit-1');
    assert.ok(res, 'res missing');
    requiredCodeResultMeta(res);
    assert.strictEqual(res.meta.outcome, 'limit');
    assert.strictEqual(res.meta.branch, null);
    assert.deepStrictEqual(res.meta.files, []);
    assert.match(res.text, /Лимит/);
    assert.strictEqual(refExists(repo.bare, 'refs/heads/agent/code-limit-1'), null);
    const calls = helperCalls(ctx.helperLog).map(c => c.action);
    assert.strictEqual(calls.includes('collect'), false);
  } finally {
    await ctx.cleanup();
  }
});

test('code e2e: MCP в каталоге задачи (fail-closed) — outcome error, сессия не создаётся', async () => {
  const repo = makeRepo();
  const ctx2 = await setupCode({
    repo,
    codeOc: ({ workRootPosix }) => ({
      mode: 'success',
      mcpStatusByDir: { [workRootPosix + '/code-mcp-1']: { 'evil-mcp': { status: 'connected' } } }
    })
  });
  try {
    await seedTask(ctx2.hub, {
      id: 'code-mcp-1',
      meta: { task: 'code', authenticated_as: 'claude', base_sha: repo.base }
    });
    const run = await runCodeWorker(ctx2.env);
    assert.strictEqual(run.code, 0, run.stderr + run.stdout);
    const acc = await findClaim(ctx2.hub, 'acc-code-mcp-1');
    assert.ok(acc, 'acc should be posted before the task-dir MCP check');
    const res = await findClaim(ctx2.hub, 'res-code-mcp-1');
    assert.ok(res, 'res missing');
    requiredCodeResultMeta(res);
    assert.strictEqual(res.meta.outcome, 'error');
    assert.match(res.text, /MCP servers not disabled/);
    assert.match(res.text, /evil-mcp=connected/);
    assert.strictEqual(res.meta.branch, null);
    assert.deepStrictEqual(res.meta.files, []);
    assert.strictEqual(ctx2.codeOc.state.sessionRequests.length, 0, 'session must not be created');
    assert.strictEqual(ctx2.codeOc.state.promptRequests.length, 0);
    const calls = helperCalls(ctx2.helperLog).map(c => c.action);
    assert.ok(calls.includes('cleanup'));
    assert.strictEqual(calls.includes('collect'), false);
  } finally {
    await ctx2.cleanup();
  }
});

test('code e2e: MCP на code-сервере (глобально) — задача не принимается вовсе', async () => {
  const repo = makeRepo();
  const ctx = await setupCode({
    repo,
    codeOc: { mode: 'success', mcpStatus: { 'some-mcp': { status: 'connected' } } }
  });
  try {
    await seedTask(ctx.hub, {
      id: 'code-mcp-global-1',
      meta: { task: 'code', authenticated_as: 'claude', base_sha: repo.base }
    });
    const run = await runCodeWorker(ctx.env);
    assert.strictEqual(run.code, 1);
    const mine = await ownMessages(ctx.hub);
    assert.strictEqual(mine.length, 0, 'no acc/res must be posted: ' + JSON.stringify(mine.map(m => m.id)));
    assert.strictEqual(ctx.codeOc.state.sessionRequests.length, 0);
    assert.strictEqual(refExists(repo.bare, 'refs/heads/agent/code-mcp-global-1'), null);
  } finally {
    await ctx.cleanup();
  }
});

test('code e2e: режим выключен без CODE_OPENCODE_SERVER_PASSWORD — код-задача игнорируется', async () => {
  const repo = makeRepo();
  const ctx = await setupCode({ repo });
  try {
    await seedTask(ctx.hub, {
      id: 'code-off-1',
      meta: { task: 'code', authenticated_as: 'claude', base_sha: repo.base }
    });
    const env = { ...ctx.env };
    delete env.CODE_OPENCODE_SERVER_PASSWORD;
    for (const k of Object.keys(env)) {
      if (k.startsWith('CODE_REPO') || k.startsWith('CODE_WORKSPACE') || k.startsWith('CODE_DEPLOY') || k.startsWith('CODE_KNOWN') || k.startsWith('CODE_STATE') || k === 'CODE_WORK_ROOT' || k === 'CODE_TEST_WORK_ROOT' || k === 'CODE_TEST_HELPER_LOG') delete env[k];
    }
    const run = await runCodeWorker(env);
    assert.strictEqual(run.code, 0, run.stderr + run.stdout);
    assert.strictEqual((await ownMessages(ctx.hub)).length, 0, 'nothing must be posted in disabled mode');
    assert.strictEqual(ctx.codeOc.state.sessionRequests.length, 0);
    assert.match(run.stdout + run.stderr, /code mode is disabled/);
    assert.strictEqual(refExists(repo.bare, 'refs/heads/agent/code-off-1'), null);
  } finally {
    await ctx.cleanup();
  }
});

test('code e2e: нет/некорректный base_sha — acc, затем outcome error без prepare', async () => {
  const ctx = await setupCode({ codeOc: { mode: 'success' } });
  try {
    await seedTask(ctx.hub, {
      id: 'code-nobase-1',
      meta: { task: 'code', authenticated_as: 'claude', base_sha: '../bad' }
    });
    const run = await runCodeWorker(ctx.env);
    assert.strictEqual(run.code, 0, run.stderr + run.stdout);
    const acc = await findClaim(ctx.hub, 'acc-code-nobase-1');
    assert.ok(acc, 'acc missing');
    const res = await findClaim(ctx.hub, 'res-code-nobase-1');
    assert.ok(res, 'res missing');
    requiredCodeResultMeta(res);
    assert.strictEqual(res.meta.outcome, 'error');
    assert.match(res.text, /base_sha/);
    assert.strictEqual(res.meta.base, null);
    assert.strictEqual(res.meta.branch, null);
    assert.deepStrictEqual(res.meta.files, []);
    const calls = helperCalls(ctx.helperLog).map(c => c.action);
    assert.strictEqual(calls.includes('prepare'), false);
    assert.strictEqual(ctx.codeOc.state.sessionRequests.length, 0);
  } finally {
    await ctx.cleanup();
  }
});

test('code e2e: восстановление после перезапуска — исход error с meta code, cleanup, повторно не выполняется', async () => {
  const repo = makeRepo();
  const ctx = await setupCode({
    repo,
    env: { RECOVERY_GRACE_MS: '0' },
    codeOc: { mode: 'success' }
  });
  try {
    const past = new Date(Date.now() - 60000).toISOString();
    await seedTask(ctx.hub, {
      id: 'code-rec-1',
      meta: { task: 'code', authenticated_as: 'claude', base_sha: repo.base }
    });
    const accRes = await ctx.hub.post(KEY_DEEPSEEK, {
      id: 'acc-code-rec-1',
      parent_id: 'code-rec-1',
      topic: 'hub-worker',
      to: 'claude',
      kind: 'claim',
      text: 'Принято (режим «код»).',
      meta: { stage: 'accepted', deadline: past, nonce: 'n1', task: 'code', base: repo.base, branch: 'agent/code-rec-1' }
    });
    assert.strictEqual(accRes.status, 201, 'seed acc failed: ' + JSON.stringify(accRes.json) + ' ' + accRes.text);
    // Рабочая копия якобы осталась от прерванного процесса.
    fs.mkdirSync(path.join(ctx.workRootWin, 'code-rec-1'), { recursive: true });
    const run = await runCodeWorker(ctx.env);
    assert.strictEqual(run.code, 0, run.stderr + run.stdout);
    const res = await findClaim(ctx.hub, 'res-code-rec-1');
    assert.ok(res, 'recovery result missing');
    requiredCodeResultMeta(res);
    assert.strictEqual(res.meta.outcome, 'error');
    assert.strictEqual(res.meta.branch, null);
    assert.strictEqual(res.meta.commit, null);
    assert.strictEqual(res.meta.base, repo.base);
    assert.deepStrictEqual(res.meta.files, []);
    assert.match(res.text, /перезапущен/);
    const calls = helperCalls(ctx.helperLog).map(c => c.action);
    assert.deepStrictEqual(calls, ['cleanup']);
    assert.strictEqual(fs.existsSync(path.join(ctx.workRootWin, 'code-rec-1')), false);
    assert.strictEqual(ctx.codeOc.state.sessionRequests.length, 0);
    assert.strictEqual(refExists(repo.bare, 'refs/heads/agent/code-rec-1'), null);
  } finally {
    await ctx.cleanup();
  }
});

test('code e2e: повторный запуск после выданного исхода — ничего не делает', async () => {
  const repo = makeRepo();
  const patch = makePatch(repo, happyEdit);
  const ctx = await setupCode({
    repo,
    codeOc: ({ workRootWin }) => ({
      mode: 'success',
      onPrompt: () => {
        fs.writeFileSync(path.join(workRootWin, 'code-once-1', 'out.patch'), patch);
      }
    })
  });
  try {
    await seedTask(ctx.hub, {
      id: 'code-once-1',
      meta: { task: 'code', authenticated_as: 'claude', base_sha: repo.base }
    });
    const run1 = await runCodeWorker(ctx.env);
    assert.strictEqual(run1.code, 0, run1.stderr + run1.stdout);
    const res1 = await findClaim(ctx.hub, 'res-code-once-1');
    assert.strictEqual(res1.meta.outcome, 'ok');
    const before = (await ownMessages(ctx.hub)).length;
    const sessionsBefore = ctx.codeOc.state.sessionRequests.length;
    const callsBefore = helperCalls(ctx.helperLog).length;

    const run2 = await runCodeWorker({ ...ctx.env, WORKER_STATE_FILE: path.join(TMP, `worker-state-once2-${++counter}.json`) });
    assert.strictEqual(run2.code, 0, run2.stderr + run2.stdout);
    assert.strictEqual((await ownMessages(ctx.hub)).length, before, 'no new messages on re-run');
    assert.strictEqual(ctx.codeOc.state.sessionRequests.length, sessionsBefore, 'no new sessions on re-run');
    assert.strictEqual(helperCalls(ctx.helperLog).length, callsBefore, 'no new helper calls on re-run');
    assert.strictEqual(refExists(repo.bare, 'refs/heads/agent/code-once-1'), res1.meta.commit);
    assert.strictEqual(gitExec(repo.dir, ['--git-dir', repo.bare, 'rev-list', '--count', 'refs/heads/agent/code-once-1']).stdout.trim(), '2');
  } finally {
    await ctx.cleanup();
  }
});

test('code e2e: finish=tool-calls при статусе busy не финальный — ждём итоговый ответ и собираем diff', async () => {
  const repo = makeRepo();
  const patch = makePatch(repo, happyEdit);
  const ctx = await setupCode({
    repo,
    codeOc: ({ workRootWin }) => ({
      mode: 'toolcalls',
      // Патч появляется только к финальному ответу: если бы tool-calls приняли
      // за финал, collect собрал бы пустой diff.
      onFinal: () => {
        fs.writeFileSync(path.join(workRootWin, 'code-tc-1', 'out.patch'), patch);
      }
    })
  });
  try {
    await seedTask(ctx.hub, {
      id: 'code-tc-1',
      meta: { task: 'code', authenticated_as: 'claude', base_sha: repo.base }
    });
    const run = await runCodeWorker(ctx.env);
    assert.strictEqual(run.code, 0, run.stderr + run.stdout);
    const res = await findClaim(ctx.hub, 'res-code-tc-1');
    assert.ok(res, 'res missing');
    requiredCodeResultMeta(res);
    assert.strictEqual(res.meta.outcome, 'ok', res.text);
    assert.strictEqual(res.meta.branch, 'agent/code-tc-1');
    assert.deepStrictEqual(res.meta.tokens, {
      total: 20, input: 12, output: 8, reasoning: 0, cache: { read: 0, write: 0 }, steps: 2
    });
    assert.strictEqual(res.meta.cost, 0.002);
    assert.deepStrictEqual(res.meta.files, ['src/a.txt', 'src/new.txt']);
    assert.match(res.text, /Готово: изменения внесены/);
    assert.strictEqual(refExists(repo.bare, 'refs/heads/agent/code-tc-1'), res.meta.commit);
    assert.ok(ctx.codeOc.state.promptRequests.length === 1);
  } finally {
    await ctx.cleanup();
  }
});

test('code e2e: первый GET /mcp с каталогом задачи ждёт до 60 с (медленный подъём инстанса)', async () => {
  const repo = makeRepo();
  const ctx = await setupCode({
    repo,
    codeTaskTimeoutMs: 6000,
    env: { OPENCODE_HTTP_TIMEOUT_MS: '2000' },
    codeOc: ({ workRootPosix }) => ({
      mode: 'success',
      mcpDelayByDir: { [workRootPosix + '/code-mcp-slow-1']: 2300 }
    })
  });
  try {
    await seedTask(ctx.hub, {
      id: 'code-mcp-slow-1',
      meta: { task: 'code', authenticated_as: 'claude', base_sha: repo.base }
    });
    const run = await runCodeWorker(ctx.env);
    assert.strictEqual(run.code, 0, run.stderr + run.stdout);
    const res = await findClaim(ctx.hub, 'res-code-mcp-slow-1');
    assert.ok(res, 'res missing');
    requiredCodeResultMeta(res);
    // Раньше действовал таймаут 5 с (min(opencodeHttpTimeoutMs, 5000)): при
    // 2.3 с задержки и httpTimeout 2 с запрос бы упал. Теперь таймаут 60 с.
    assert.strictEqual(res.meta.outcome, 'ok', res.text);
    assert.deepStrictEqual(res.meta.files, []);
    assert.strictEqual(ctx.codeOc.state.sessionRequests.length, 1);
  } finally {
    await ctx.cleanup();
  }
});


test('code e2e: отклонённый permission и пустой ответ — понятная причина остановки, error, diff не публикуется', async () => {
  const repo = makeRepo();
  const ctx = await setupCode({
    repo,
    codeOc: ({
      mode: 'interactions-empty',
      permissionType: 'external_directory /secret/path',
      permissionPatterns: ['/secret/path'],
      permissionMetadata: { command: 'rm -rf /secret' }
    })
  });
  try {
    await seedTask(ctx.hub, {
      id: 'code-denied-perm-1',
      meta: { task: 'code', authenticated_as: 'claude', base_sha: repo.base }
    });
    const run = await runCodeWorker(ctx.env);
    assert.strictEqual(run.code, 0, run.stderr + run.stdout);
    const res = await findClaim(ctx.hub, 'res-code-denied-perm-1');
    assert.ok(res, 'res missing');
    requiredCodeResultMeta(res);
    assert.strictEqual(res.meta.outcome, 'error');
    assert.strictEqual(res.text, 'Остановлено: отклонён запрос разрешения external_directory');
    assert.doesNotMatch(res.text, /\/secret|rm -rf|Пустой ответ/);
    assert.strictEqual(res.meta.branch, null);
    assert.strictEqual(res.meta.commit, null);
    assert.deepStrictEqual(res.meta.files, []);
    assert.deepStrictEqual(res.meta.tokens, {
      total: 5, input: 5, output: 0, reasoning: 0, cache: { read: 0, write: 0 }, steps: 1
    });
    assert.strictEqual(res.meta.cost, 0.001);
    assert.strictEqual(ctx.codeOc.state.permissions[0].reply, 'reject');
    assert.strictEqual(ctx.codeOc.state.questions[0].rejected, true);
    assert.strictEqual(refExists(repo.bare, 'refs/heads/agent/code-denied-perm-1'), null);
    const calls = helperCalls(ctx.helperLog).map(c => c.action);
    assert.strictEqual(calls.includes('collect'), false, 'diff must not be collected');
  } finally {
    await ctx.cleanup();
  }
});

test('code e2e: отклонённый вопрос и пустой ответ — причина остановки question, error, diff не публикуется', async () => {
  const repo = makeRepo();
  const ctx = await setupCode({
    repo,
    codeOc: { mode: 'interactions-empty', onlyQuestion: true }
  });
  try {
    await seedTask(ctx.hub, {
      id: 'code-denied-q-1',
      meta: { task: 'code', authenticated_as: 'claude', base_sha: repo.base }
    });
    const run = await runCodeWorker(ctx.env);
    assert.strictEqual(run.code, 0, run.stderr + run.stdout);
    const res = await findClaim(ctx.hub, 'res-code-denied-q-1');
    assert.ok(res, 'res missing');
    requiredCodeResultMeta(res);
    assert.strictEqual(res.meta.outcome, 'error');
    assert.strictEqual(res.text, 'Остановлено: отклонён запрос разрешения question');
    assert.strictEqual(res.meta.branch, null);
    assert.deepStrictEqual(res.meta.files, []);
    assert.strictEqual(ctx.codeOc.state.questions[0].rejected, true);
    assert.strictEqual(refExists(repo.bare, 'refs/heads/agent/code-denied-q-1'), null);
    const calls = helperCalls(ctx.helperLog).map(c => c.action);
    assert.strictEqual(calls.includes('collect'), false, 'diff must not be collected');
  } finally {
    await ctx.cleanup();
  }
});

// ===================== helper scripts/hub-agent-workspace.sh (настоящий bash+git) =====================

function findBash() {
  const candidates = [
    process.env.HUB_TEST_BASH,
    'bash',
    process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : null,
    process.platform === 'win32' ? 'C:\\Program Files\\Git\\usr\\bin\\bash.exe' : null
  ].filter(Boolean);
  for (const c of candidates) {
    const r = spawnSync(c, ['-c', 'echo ok'], { encoding: 'utf8' });
    if (!r.error && r.status === 0 && /ok/.test(r.stdout)) return c;
  }
  return null;
}

const BASH = findBash();

function toPosixPath(bash, p) {
  const r = spawnSync(bash, ['-c', 'cygpath -u "$1" 2>/dev/null || printf "%s" "$1"', 'x', p], { encoding: 'utf8' });
  return r.stdout.trim();
}

test('helper workspace: prepare/collect/cleanup на настоящем git (bash)', { skip: !BASH && 'bash не найден' }, async () => {
  const helper = path.join(ROOT, 'scripts', 'hub-agent-workspace.sh');
  const repo = makeRepo();
  const workRootWin = fs.mkdtempSync(path.join(TMP, 'helper-work-'));
  const workRoot = toPosixPath(BASH, workRootWin);
  const repoUrl = toPosixPath(BASH, repo.bare);
  const helperPosix = toPosixPath(BASH, helper);
  const runHelper = (args, extraEnv = {}) => spawnSync(BASH, [helperPosix, ...args], {
    encoding: 'buffer',
    env: { ...process.env, REPO_URL: repoUrl, WORK_ROOT: workRoot, ...extraEnv },
    maxBuffer: 16 * 1024 * 1024
  });

  try {
    const prep = runHelper(['prepare', 'helper-1', repo.base]);
    assert.strictEqual(prep.status, 0, String(prep.stderr));
    const workDir = path.join(workRootWin, 'helper-1');
    assert.ok(fs.existsSync(path.join(workDir, 'src', 'a.txt')));
    assert.strictEqual(fs.readFileSync(path.join(workDir, 'src', 'a.txt'), 'utf8').trim(), 'old');

    // «Модель» правит файлы, добавляет новые и делает коммит.
    fs.writeFileSync(path.join(workDir, 'src', 'a.txt'), 'new\n');
    fs.writeFileSync(path.join(workDir, 'src', 'new.txt'), 'added\n');
    gitExec(workDir, ['add', '-A']);
    gitExec(workDir, ['commit', '--quiet', '-m', 'model commit']);
    fs.appendFileSync(path.join(workDir, 'README.md'), 'unstaged\n');

    const col = runHelper(['collect', 'helper-1', repo.base]);
    assert.strictEqual(col.status, 0, String(col.stderr));
    const patch = col.stdout;
    assert.ok(patch.length > 0, 'patch must not be empty');
    const patchText = patch.toString('utf8');
    assert.match(patchText, /diff --git a\/src\/a\.txt b\/src\/a\.txt/);
    assert.match(patchText, /diff --git a\/src\/new\.txt b\/src\/new\.txt/);
    assert.match(patchText, /diff --git a\/README\.md b\/README\.md/);
    assert.match(patchText, /new file mode 100644/);

    // Собранный helper'ом патч применяется в чистом клоне воркера от base.
    const pubCfg = cfgForPublish(repo, { stateDir: fs.mkdtempSync(path.join(TMP, 'code-state-helper-')) });
    const pub = await worker.publishCodePatch(pubCfg, { taskId: 'helper-pub-1', base: repo.base, patch });
    assert.strictEqual(pub.outcome, 'ok', JSON.stringify(pub));
    assert.deepStrictEqual(pub.files, ['README.md', 'src/a.txt', 'src/new.txt']);
    const shown = gitExec(repo.dir, ['--git-dir', repo.bare, 'show', 'agent/helper-pub-1:src/new.txt']).stdout;
    assert.strictEqual(shown, 'added\n');

    const clean = runHelper(['cleanup', 'helper-1']);
    assert.strictEqual(clean.status, 0, String(clean.stderr));
    assert.strictEqual(fs.existsSync(workDir), false);

    // Строгая проверка taskid и sha.
    for (const bad of ['../evil', '-task', 'a/b', 'a b']) {
      const r = runHelper(['prepare', bad, repo.base]);
      assert.notStrictEqual(r.status, 0, `taskid ${bad} must be rejected`);
      assert.match(r.stderr.toString('utf8'), /invalid taskid/);
    }
    const badSha = runHelper(['prepare', 'helper-2', 'zzzz']);
    assert.notStrictEqual(badSha.status, 0);
    assert.match(badSha.stderr.toString('utf8'), /invalid base_sha/);
    const missingBase = runHelper(['prepare', 'helper-3', 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef']);
    assert.notStrictEqual(missingBase.status, 0);
    assert.match(missingBase.stderr.toString('utf8'), /base_sha not found/);
    const badCmd = runHelper(['frobnicate']);
    assert.notStrictEqual(badCmd.status, 0);
  } finally {
    try { fs.rmSync(workRootWin, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

// ===================== setup-code-agent.sh =====================

test('setup-code-agent.sh: синтаксис bash -n и ключевые требования п.6 + add1', { skip: !BASH && 'bash не найден' }, () => {
  const setup = path.join(ROOT, 'scripts', 'setup-code-agent.sh');
  const helper = path.join(ROOT, 'scripts', 'hub-agent-workspace.sh');
  const n1 = spawnSync(BASH, ['-n', toPosixPath(BASH, setup)], { encoding: 'utf8' });
  assert.strictEqual(n1.status, 0, n1.stderr);
  const n2 = spawnSync(BASH, ['-n', toPosixPath(BASH, helper)], { encoding: 'utf8' });
  assert.strictEqual(n2.status, 0, n2.stderr);

  const text = fs.readFileSync(setup, 'utf8');
  assert.match(text, /visudo -cf/, 'visudo -cf must be checked before installing sudoers');
  assert.match(text, /NOPASSWD: \/usr\/local\/lib\/hub-agent\/workspace/);
  assert.match(text, /install -o root -g root -m 0755 "\$HELPER_SRC" \/usr\/local\/lib\/hub-agent\/workspace/);
  assert.match(text, /useradd --create-home/);
  assert.match(text, /ssh-keygen -q -t ed25519/);
  assert.match(text, /chmod 0600 "\$DEPLOY_KEY"/);
  assert.match(text, /agent-opencode\.service/);
  assert.match(text, /--hostname 127\.0\.0\.1 --port/);
  assert.match(text, /HOME=%s/);
  assert.match(text, /Allow write access/);
  // Add1: напоминание про запрет force push и удаления master, без требования
  // защиты от обычного push.
  assert.match(text, /force push/);
  assert.match(text, /удаление/);
  assert.doesNotMatch(text, /запретить обычный push|защит[ау] master от push/i);
  // Секреты не печатаются: пароль только пишется в файл, не в stdout.
  assert.doesNotMatch(text, /echo[^\n]*\$\{?OC_PASSWORD/);
  assert.match(text, /printf 'HOME=%s\\nOPENCODE_SERVER_PASSWORD=%s\\n' "\$AGENT_HOME" "\$OC_PASSWORD" > "\$ENV_TMP"/);

  // B1: PUSH_URL из обоих видов REPO_URL (с .git и без), без .git.git.
  const bashRun = (args) => spawnSync(BASH, [toPosixPath(BASH, setup), ...args], { encoding: 'utf8' });
  for (const repoUrl of ['https://github.com/owner/repo', 'https://github.com/owner/repo.git', 'https://github.com/owner/my.repo.git']) {
    const r = bashRun(['--print-push-url', repoUrl]);
    assert.strictEqual(r.status, 0, `${repoUrl}: ${r.stderr}`);
    const expected = repoUrl.endsWith('.git') ? repoUrl.replace('https://github.com/', 'git@github.com:') : repoUrl.replace('https://github.com/', 'git@github.com:') + '.git';
    assert.strictEqual(r.stdout.trim(), expected, repoUrl);
  }
  const pBad = bashRun(['--print-push-url', 'https://gitlab.com/owner/repo']);
  assert.notStrictEqual(pBad.status, 0);
  assert.match(text, /derive_push_url "\$REPO_URL"/);

  // B2: умолчание 3600 и сохранение уже заданного CODE_TASK_TIMEOUT.
  assert.doesNotMatch(text, /CODE_TASK_TIMEOUT=1200\b/);
  assert.match(text, /effective_task_timeout "\$WORKER_ENV_FILE"/);
  const timeoutEnvEmpty = path.join(TMP, 'worker-env-empty');
  fs.writeFileSync(timeoutEnvEmpty, 'HUB_URL=https://example.invalid\n');
  const tDefault = bashRun(['--print-task-timeout', toPosixPath(BASH, timeoutEnvEmpty)]);
  assert.strictEqual(tDefault.status, 0, tDefault.stderr);
  assert.strictEqual(tDefault.stdout.trim(), '3600');
  const timeoutEnvKeep = path.join(TMP, 'worker-env-keep');
  fs.writeFileSync(timeoutEnvKeep, 'CODE_TASK_TIMEOUT=900\n');
  const tKeep = bashRun(['--print-task-timeout', toPosixPath(BASH, timeoutEnvKeep)]);
  assert.strictEqual(tKeep.status, 0, tKeep.stderr);
  assert.strictEqual(tKeep.stdout.trim(), '900');

  // B4: User/EnvironmentFile берутся из hub-worker.service; без них — ошибка;
  // в конце — перезапуск hub-worker.
  assert.match(text, /systemctl cat hub-worker/);
  assert.match(text, /EnvironmentFile/);
  assert.match(text, /задайте WORKER_USER/);
  assert.match(text, /задайте WORKER_ENV_FILE/);
  assert.match(text, /systemctl restart hub-worker\.service/);
  assert.doesNotMatch(text, /WORKER_USER="\$\{WORKER_USER:-hub-worker\}"/);
  assert.doesNotMatch(text, /WORKER_ENV_FILE="\$\{WORKER_ENV_FILE:-\/etc\/hub-worker\/worker\.env\}"/);

  const helperText = fs.readFileSync(helper, 'utf8');
  assert.match(helperText, /GIT_CONFIG_GLOBAL=\/dev\/null/);
  assert.match(helperText, /core\.hooksPath=\/dev\/null/);
  assert.match(helperText, /intent-to-add/);
  assert.match(helperText, /--binary/);
});
