'use strict';
// src/hub-merge.test.js
// Тесты автослияния scripts/hub-merge.js: настоящий git + локальный bare
// репозиторий, заглушки HTTP API хаба/GitHub check-runs/health.

const { test, after } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const { spawnSync } = require('node:child_process');

const merge = require('../scripts/hub-merge.js');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-merge-test-'));

const KEY_DEEPSEEK = 'ak_deepseek.SECRETDEEPSEEK';
const KEY_CLAUDE = 'ak_claude.SECRETCLAUDE';
const KEY_MALLORY = 'ak_mallory.SECRETMALLORY';

after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ===== git helpers =====

function gitExec(cwd, args, opts = {}) {
  const res = spawnSync('git', [
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.autocrlf=false',
    '-c', 'user.name=test',
    '-c', 'user.email=test@example.com',
    ...args
  ], {
    cwd,
    input: opts.input,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    maxBuffer: 32 * 1024 * 1024
  });
  if (res.error) throw res.error;
  if (opts.mustSucceed !== false && res.status !== 0 && !opts.expectFail) {
    throw new Error(`git ${args.join(' ')} exited ${res.status}: ${res.stderr} ${res.stdout}`);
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
  fs.writeFileSync(path.join(work, 'src', 'auth.js'), 'auth-old\n');
  fs.mkdirSync(path.join(work, 'docs'));
  fs.writeFileSync(path.join(work, 'docs', 'guide.md'), 'guide\n');
  fs.mkdirSync(path.join(work, 'scripts'));
  fs.writeFileSync(path.join(work, 'scripts', 'run.js'), 'script-old\n');
  fs.mkdirSync(path.join(work, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(work, '.github', 'workflows', 'ci.yml'), 'name: ci\n');
  fs.writeFileSync(path.join(work, 'package.json'), '{"name":"test"}\n');
  fs.writeFileSync(path.join(work, 'render.yaml'), 'services: []\n');
  fs.writeFileSync(path.join(work, 'Dockerfile'), 'FROM scratch\n');
  gitExec(work, ['add', '-A']);
  gitExec(work, ['commit', '--quiet', '-m', 'base']);
  const base = gitExec(work, ['rev-parse', 'HEAD']).stdout.trim();
  gitExec(dir, ['clone', '--quiet', '--bare', work, bare]);
  return { dir, work, bare, base };
}

function makeBranch(repo, taskId, editFn) {
  const scratch = fs.mkdtempSync(path.join(TMP, 'branch-'));
  const c = path.join(scratch, 'c');
  gitExec(scratch, ['clone', '--quiet', repo.bare, c]);
  gitExec(c, ['checkout', '--quiet', '-b', `agent/${taskId}`, 'origin/master']);
  editFn(c, git => git);
  const st = gitExec(c, ['status', '--porcelain']).stdout.trim();
  if (st) {
    gitExec(c, ['add', '-A']);
    gitExec(c, ['commit', '--quiet', '-m', `task ${taskId}`]);
  }
  const sha = gitExec(c, ['rev-parse', 'HEAD']).stdout.trim();
  gitExec(c, ['push', '--quiet', 'origin', `refs/heads/agent/${taskId}:refs/heads/agent/${taskId}`]);
  return sha;
}

function pushBranchCommit(repo, taskId, editFn) {
  const scratch = fs.mkdtempSync(path.join(TMP, 'branch-update-'));
  const c = path.join(scratch, 'c');
  gitExec(scratch, ['clone', '--quiet', repo.bare, c]);
  gitExec(c, ['checkout', '--quiet', `origin/agent/${taskId}`]);
  editFn(c, git => git);
  gitExec(c, ['add', '-A']);
  gitExec(c, ['commit', '--quiet', '-m', `update ${taskId}`]);
  const sha = gitExec(c, ['rev-parse', 'HEAD']).stdout.trim();
  gitExec(c, ['push', '--quiet', 'origin', `HEAD:refs/heads/agent/${taskId}`]);
  return sha;
}

function advanceMaster(repo, editFn, message = 'external master commit') {
  const scratch = fs.mkdtempSync(path.join(TMP, 'master-'));
  const c = path.join(scratch, 'c');
  gitExec(scratch, ['clone', '--quiet', repo.bare, c]);
  gitExec(c, ['checkout', '--quiet', 'master']);
  editFn(c, git => git);
  gitExec(c, ['add', '-A']);
  gitExec(c, ['commit', '--quiet', '-m', message]);
  const sha = gitExec(c, ['rev-parse', 'HEAD']).stdout.trim();
  gitExec(c, ['push', '--quiet', 'origin', 'HEAD:refs/heads/master']);
  return sha;
}

function masterSha(repo) {
  return gitExec(repo.bare, ['rev-parse', 'refs/heads/master']).stdout.trim();
}

function remoteRefSha(repo, ref) {
  const r = gitExec(repo.bare, ['rev-parse', '--verify', '--quiet', ref], { expectFail: true, mustSucceed: false });
  return r.status === 0 ? r.stdout.trim() : null;
}

function isAncestor(repo, a, b) {
  return gitExec(repo.bare, ['merge-base', '--is-ancestor', a, b], { expectFail: true, mustSucceed: false }).status === 0;
}

function showFile(repo, rev, file) {
  const r = gitExec(repo.bare, ['show', `${rev}:${file}`], { expectFail: true, mustSucceed: false });
  return r.status === 0 ? r.stdout : null;
}

function commitParents(repo, rev) {
  return gitExec(repo.bare, ['show', '-s', '--format=%P', rev]).stdout.trim().split(/\s+/).filter(Boolean);
}

// ===== Заглушки API (hub + check-runs + health) =====

function checkRun(sha, { conclusion = 'success', status = 'completed', app = 'github-actions', name = 'test' } = {}) {
  return {
    id: 1,
    name,
    head_sha: sha,
    status,
    conclusion: status === 'completed' ? conclusion : null,
    app: { slug: app },
    started_at: '2026-12-29T10:00:00Z',
    completed_at: status === 'completed' ? '2026-12-29T10:01:00Z' : null
  };
}

async function startStub() {
  const tokens = new Map([
    [KEY_DEEPSEEK, 'deepseek'],
    [KEY_CLAUDE, 'claude'],
    [KEY_MALLORY, 'mallory']
  ]);
  const state = {
    messages: [],
    lastTs: 0,
    gh: { mode: 'success', handler: null, requests: [] },
    health: { body: { ok: false, commit: null }, status: 200, handler: null, requests: 0 }
  };

  function nextIso() {
    const t = Math.max(Date.now(), state.lastTs + 1);
    state.lastTs = t;
    return new Date(t).toISOString();
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        try {
          const s = Buffer.concat(chunks).toString('utf8');
          resolve(s ? JSON.parse(s) : {});
        } catch (e) { reject(e); }
      });
      req.on('error', reject);
    });
  }

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const send = (status, obj) => {
      if (res.writableEnded) return;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    try {
      if (req.method === 'GET' && u.pathname === '/health') {
        state.health.requests++;
        if (typeof state.health.handler === 'function') {
          const out = state.health.handler();
          return send(out.status || 200, out.body || {});
        }
        return send(state.health.status, state.health.body);
      }

      const ghMatch = u.pathname.match(/^\/github\/repos\/[^/]+\/[^/]+\/commits\/([^/]+)\/check-runs$/);
      if (req.method === 'GET' && ghMatch) {
        const sha = decodeURIComponent(ghMatch[1]);
        state.gh.requests.push({ sha, at: Date.now() });
        let out;
        if (typeof state.gh.handler === 'function') {
          out = await state.gh.handler(sha);
        } else if (state.gh.mode === 'success') {
          out = { status: 200, body: { total_count: 1, check_runs: [checkRun(sha)] } };
        } else if (state.gh.mode === 'red') {
          out = { status: 200, body: { total_count: 1, check_runs: [checkRun(sha, { conclusion: 'failure' })] } };
        } else if (state.gh.mode === 'pending') {
          out = { status: 200, body: { total_count: 1, check_runs: [checkRun(sha, { status: 'in_progress' })] } };
        } else if (state.gh.mode === 'wrongapp') {
          out = { status: 200, body: { total_count: 1, check_runs: [checkRun(sha, { app: 'other-app' })] } };
        } else {
          out = { status: 200, body: { total_count: 0, check_runs: [] } };
        }
        return send(out.status || 200, out.body || {});
      }

      if (req.method === 'POST' && u.pathname === '/messages') {
        const auth = String(req.headers.authorization || '');
        const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
        const passport = tokens.get(token);
        if (!passport) return send(401, { error: 'Unauthorized' });
        const body = await readBody(req);
        if (body.id && state.messages.some(m => m.id === body.id)) {
          return send(409, { error: `Duplicate id: ${body.id}` });
        }
        const meta = body.meta && typeof body.meta === 'object' && !Array.isArray(body.meta) ? { ...body.meta } : {};
        meta.authenticated_as = passport;
        const msg = {
          id: body.id || `msg-${state.messages.length + 1}`,
          parent_id: body.parent_id || null,
          topic: body.topic || 'general',
          round: Number.isInteger(body.round) ? body.round : 1,
          from: passport,
          to: body.to || 'all',
          kind: body.kind || 'claim',
          status: body.status || 'open',
          created_at: nextIso(),
          text: String(body.text || ''),
          meta
        };
        state.messages.push(msg);
        return send(201, msg);
      }

      if (req.method === 'GET' && u.pathname === '/messages') {
        let list = state.messages.slice();
        for (const key of ['topic', 'from', 'to', 'kind', 'status', 'parent_id']) {
          const val = u.searchParams.get(key);
          if (val) list = list.filter(m => String(m[key] || '') === val);
        }
        return send(200, { count: list.length, messages: list });
      }

      if (req.method === 'GET' && u.pathname.startsWith('/thread/')) {
        const id = decodeURIComponent(u.pathname.slice('/thread/'.length));
        const byId = new Map(state.messages.map(m => [m.id, m]));
        const target = byId.get(id);
        if (!target) return send(404, { error: 'Not found' });
        const chain = [];
        let cur = target;
        const seen = new Set();
        while (cur && !seen.has(cur.id)) {
          seen.add(cur.id);
          chain.unshift(cur);
          cur = cur.parent_id ? byId.get(cur.parent_id) : null;
        }
        const replies = state.messages.filter(m => m.parent_id === id);
        return send(200, { root_to_node: chain, replies });
      }

      return send(404, { error: 'Not found' });
    } catch (err) {
      return send(500, { error: err.message });
    }
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}`;
  let seq = 0;

  async function post(key, body) {
    const res = await fetch(url + '/messages', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body)
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, json, text: JSON.stringify(json) };
  }

  return {
    url,
    state,
    messages: state.messages,
    post,
    async seedResult({ taskId, commit, meta = {} }) {
      const r = await post(KEY_DEEPSEEK, {
        id: `res-${taskId}`,
        parent_id: taskId,
        topic: 'hub-worker',
        to: 'claude',
        kind: 'claim',
        text: 'code result',
        meta: {
          stage: 'result',
          outcome: 'ok',
          branch: `agent/${taskId}`,
          commit,
          base: null,
          files: [],
          ...meta
        }
      });
      assert.strictEqual(r.status, 201, `seedResult failed: ${r.text}`);
      return r.json;
    },
    async postApproval({ resId, commit, key = KEY_CLAUDE, verdict = 'approve', id }) {
      const r = await post(key, {
        id: id || `crit-${++seq}`,
        parent_id: resId,
        topic: 'hub-worker',
        to: 'deepseek',
        kind: 'critique',
        text: `${verdict} ${commit}`,
        meta: { verdict, commit }
      });
      assert.strictEqual(r.status, 201, `postApproval failed: ${r.text}`);
      return r.json;
    },
    mergeOutcomes() {
      return state.messages.filter(m => m.topic === 'merges' && m.from === 'deepseek');
    },
    stop: () => new Promise(resolve => {
      server.close(() => resolve());
      server.closeAllConnections && server.closeAllConnections();
    })
  };
}

function makeCfg(stub, repo, stateDir, env = {}) {
  return merge.loadConfig({
    HUB_URL: stub.url,
    HUB_API_KEY: KEY_DEEPSEEK,
    WORKER_AGENT: 'deepseek',
    CODE_STATE_DIR: stateDir,
    CODE_REPO_URL: repo.bare,
    CODE_REPO_PUSH_URL: repo.bare,
    CODE_DEPLOY_KEY_FILE: '',
    MERGE_GITHUB_REPO: 'owner/repo',
    MERGE_GITHUB_API_URL: stub.url + '/github',
    HEALTH_URL: stub.url + '/health',
    MERGE_REVIEWERS: 'claude',
    MERGE_CHECK_INTERVAL_MS: '60000',
    MERGE_TEST_TIMEOUT_MS: '100000',
    MERGE_DEPLOY_TIMEOUT_MS: '10000',
    MERGE_HEALTH_INTERVAL_MS: '100',
    MERGE_HTTP_TIMEOUT_MS: '2000',
    MERGE_MAX_REBUILDS: '3',
    ...env
  });
}

async function setup(env = {}) {
  const stub = await startStub();
  const repo = makeRepo();
  const stateDir = fs.mkdtempSync(path.join(TMP, 'state-'));
  const cfg = makeCfg(stub, repo, stateDir, env);
  return { stub, repo, stateDir, cfg };
}

function addFile(rel, content) {
  return (c) => {
    const p = path.join(c, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };
}

function clock() {
  const c = { t: Date.now() };
  return { c, now: () => c.t };
}

async function runCycle(cfg, clockObj, log) {
  return merge.runMergeCycle(cfg, { now: clockObj.now, log: log || (() => {}) });
}

// ===== Юнит-тесты =====

test('unit merge: защищённые пути, дополнение списка, check-runs', () => {
  for (const p of [
    'scripts/hub-merge.js', 'src/auth.js', 'src/server.js', 'src/mcp.js',
    'package.json', 'package-lock.json', '.github/workflows/tests.yml',
    '.gitignore', '.git/config', 'render.yaml', 'Dockerfile'
  ]) {
    assert.strictEqual(merge.isProtectedPath(p), true, `${p} must be protected`);
  }
  for (const p of ['src/a.txt', 'docs/merge.md', 'README.md', 'public/index.html']) {
    assert.strictEqual(merge.isProtectedPath(p), false, `${p} must not be protected`);
  }
  const cfg = merge.loadConfig({
    CODE_STATE_DIR: path.join(TMP, 'unit-cfg'),
    MERGE_PROTECTED_PATHS: 'docs/**'
  });
  assert.ok(cfg.protectedPatterns.includes('scripts/**'), 'defaults cannot be shrunk');
  assert.ok(cfg.protectedPatterns.includes('docs/**'), 'extra patterns are added');
  assert.strictEqual(merge.isProtectedPath('docs/merge.md', cfg.protectedPatterns), true);

  const sha = 'a'.repeat(40);
  assert.strictEqual(merge.evaluateCheckRuns({ check_runs: [checkRun(sha)] }, sha).status, 'pass');
  assert.strictEqual(merge.evaluateCheckRuns({ check_runs: [] }, sha).status, 'pending');
  assert.strictEqual(merge.evaluateCheckRuns({ check_runs: [checkRun(sha, { conclusion: 'failure' })] }, sha).status, 'fail');
  assert.strictEqual(merge.evaluateCheckRuns({ check_runs: [checkRun(sha, { app: 'other-app' })] }, sha).status, 'pending');
  assert.strictEqual(merge.evaluateCheckRuns({ check_runs: [checkRun(sha, { status: 'in_progress' })] }, sha).status, 'pending');
  assert.strictEqual(merge.evaluateCheckRuns({ check_runs: [checkRun('b'.repeat(40))] }, sha).status, 'pending');
  assert.strictEqual(merge.evaluateCheckRuns({ check_runs: [checkRun(sha, { name: 'lint' })] }, sha).status, 'pending');
});

// ===== Интеграционные тесты на настоящем git =====

test('merge: чужой ревьюер отклоняется, master не меняется', async () => {
  const { stub, repo, stateDir, cfg } = await setup();
  try {
    const commit = makeBranch(repo, 'task-foreign', addFile('docs/feature.txt', 'ok\n'));
    const res = await stub.seedResult({ taskId: 'task-foreign', commit });
    merge.setEnabled(cfg, true);
    const approval = await stub.postApproval({ resId: res.id, commit, key: KEY_MALLORY });
    const { c, now } = clock();
    await runCycle(cfg, { now });

    assert.strictEqual(masterSha(repo), repo.base);
    const outcomes = stub.mergeOutcomes();
    assert.strictEqual(outcomes.length, 1);
    assert.strictEqual(outcomes[0].parent_id, approval.id);
    assert.strictEqual(outcomes[0].kind, 'claim');
    assert.strictEqual(outcomes[0].meta.outcome, 'rejected');
    assert.match(outcomes[0].text, /ревьюер|MERGE_REVIEWERS/);
    assert.strictEqual(stub.state.gh.requests.length, 0);
    assert.strictEqual(remoteRefSha(repo, 'refs/heads/merge/task-foreign'), null);
    assert.ok(fs.existsSync(cfg.stateFile));
    assert.strictEqual(stateDir.length > 0, true);
  } finally {
    await stub.stop();
  }
});

test('merge: не тот sha (результат или голова ветки) — отказ', async () => {
  const { stub, repo, cfg } = await setup();
  try {
    merge.setEnabled(cfg, true);
    const c1 = makeBranch(repo, 'task-sha-a', addFile('docs/a.txt', 'a\n'));
    const res1 = await stub.seedResult({ taskId: 'task-sha-a', commit: c1 });
    const appr1 = await stub.postApproval({ resId: res1.id, commit: 'f'.repeat(40) });

    const c2 = makeBranch(repo, 'task-sha-b', addFile('docs/b.txt', 'b\n'));
    const res2 = await stub.seedResult({ taskId: 'task-sha-b', commit: c2 });
    const appr2 = await stub.postApproval({ resId: res2.id, commit: c2 });
    pushBranchCommit(repo, 'task-sha-b', addFile('docs/b.txt', 'moved\n'));

    const { now } = clock();
    await runCycle(cfg, { now });

    assert.strictEqual(masterSha(repo), repo.base);
    const outcomes = stub.mergeOutcomes().filter(m => m.meta.outcome === 'rejected');
    assert.strictEqual(outcomes.length, 2);
    const o1 = outcomes.find(o => o.parent_id === appr1.id);
    const o2 = outcomes.find(o => o.parent_id === appr2.id);
    assert.ok(o1 && /не совпадает/.test(o1.text));
    assert.ok(o2 && /не совпадает/.test(o2.text));
    assert.strictEqual(stub.state.gh.requests.length, 0);
    assert.strictEqual(remoteRefSha(repo, 'refs/heads/merge/task-sha-a'), null);
    assert.strictEqual(remoteRefSha(repo, 'refs/heads/merge/task-sha-b'), null);
  } finally {
    await stub.stop();
  }
});

test('merge: конфликт с master — отказ, master не меняется', async () => {
  const { stub, repo, cfg } = await setup();
  try {
    const branchCommit = makeBranch(repo, 'task-conflict', (c) => {
      fs.writeFileSync(path.join(c, 'src', 'a.txt'), 'branch value\n');
    });
    const newMaster = advanceMaster(repo, (c) => {
      fs.writeFileSync(path.join(c, 'src', 'a.txt'), 'master value\n');
    });
    const res = await stub.seedResult({ taskId: 'task-conflict', commit: branchCommit });
    merge.setEnabled(cfg, true);
    const approval = await stub.postApproval({ resId: res.id, commit: branchCommit });
    const { now } = clock();
    await runCycle(cfg, { now });

    assert.strictEqual(masterSha(repo), newMaster);
    const out = stub.mergeOutcomes();
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].parent_id, approval.id);
    assert.strictEqual(out[0].meta.outcome, 'rejected');
    assert.match(out[0].text, /конфликт/i);
    assert.strictEqual(stub.state.gh.requests.length, 0);
    assert.strictEqual(remoteRefSha(repo, 'refs/heads/merge/task-conflict'), null);
  } finally {
    await stub.stop();
  }
});

test('merge: защищённый путь — ждёт подтверждения, затем подтверждение CLI и слияние', async () => {
  const { stub, repo, stateDir, cfg } = await setup();
  try {
    const taskId = 'task-protected';
    const commit = makeBranch(repo, taskId, (c) => {
      fs.writeFileSync(path.join(c, 'scripts', 'run.js'), 'script-new\n');
    });
    // meta.files намеренно пуст: защита считается по фактическому diff.
    const res = await stub.seedResult({ taskId, commit, meta: { files: [] } });
    merge.setEnabled(cfg, true);
    const approval = await stub.postApproval({ resId: res.id, commit });
    const { c, now } = clock();
    await runCycle(cfg, { now });

    assert.strictEqual(masterSha(repo), repo.base);
    assert.strictEqual(stub.state.gh.requests.length, 0);
    assert.strictEqual(remoteRefSha(repo, `refs/heads/merge/${taskId}`), null);
    const waiting = stub.mergeOutcomes();
    assert.strictEqual(waiting.length, 1);
    assert.strictEqual(waiting[0].parent_id, approval.id);
    assert.strictEqual(waiting[0].meta.outcome, 'awaiting-confirm');
    assert.match(waiting[0].text, /--confirm task-protected/);
    assert.ok(waiting[0].meta.protected_paths.includes('scripts/run.js'));
    assert.strictEqual(merge.loadState(cfg).tasks[taskId].phase, 'waiting_confirm');

    // Повторный цикл без подтверждения не публикует ждёт-подтверждения снова.
    c.t += 1000;
    await runCycle(cfg, { now });
    assert.strictEqual(stub.mergeOutcomes().length, 1);

    // Подтверждение пишется CLI в CODE_STATE_DIR с приватными правами.
    const cli = spawnSync(process.execPath, [
      path.join(ROOT, 'scripts', 'hub-merge.js'), '--confirm', taskId, commit
    ], { env: { ...process.env, CODE_STATE_DIR: stateDir }, encoding: 'utf8' });
    assert.strictEqual(cli.status, 0, cli.stderr + cli.stdout);
    assert.ok(fs.existsSync(cfg.confirmFile));
    assert.strictEqual(fs.statSync(cfg.confirmFile).mode & 0o777, 0o600);
    assert.strictEqual(fs.statSync(stateDir).mode & 0o777, 0o700);
    assert.strictEqual(merge.isConfirmed(cfg, taskId, commit), true);

    await runCycle(cfg, { now });
    const mergedOut = stub.mergeOutcomes().find(m => m.meta.outcome === 'merged');
    assert.ok(mergedOut, 'merged outcome expected');
    assert.strictEqual(masterSha(repo), mergedOut.meta.merge_sha);
    assert.strictEqual(masterSha(repo), merge.loadState(cfg).tasks[taskId].candidateSha);
    assert.ok(isAncestor(repo, commit, masterSha(repo)));
    assert.strictEqual(remoteRefSha(repo, `refs/heads/merge/${taskId}`), null);
    assert.strictEqual(stub.mergeOutcomes().filter(m => m.meta.outcome === 'awaiting-confirm').length, 1);
    assert.strictEqual(stub.mergeOutcomes().filter(m => m.meta.outcome === 'merged').length, 1);
  } finally {
    await stub.stop();
  }
});

test('merge: красные тесты — отказ, отсутствующий check — ожидание и отказ по таймауту', async () => {
  const red = await setup();
  try {
    const commit = makeBranch(red.repo, 'task-red', addFile('docs/red.txt', 'red\n'));
    const res = await red.stub.seedResult({ taskId: 'task-red', commit });
    merge.setEnabled(red.cfg, true);
    await red.stub.postApproval({ resId: res.id, commit });
    red.stub.state.gh.mode = 'red';
    const { now } = clock();
    await runCycle(red.cfg, { now });

    assert.strictEqual(masterSha(red.repo), red.repo.base);
    const out = red.stub.mergeOutcomes();
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].meta.outcome, 'rejected');
    assert.match(out[0].text, /тесты не прошли|conclusion=failure/);
    assert.strictEqual(remoteRefSha(red.repo, 'refs/heads/merge/task-red'), null);
  } finally {
    await red.stub.stop();
  }

  const missing = await setup({
    MERGE_CHECK_INTERVAL_MS: '60000',
    MERGE_TEST_TIMEOUT_MS: '100000'
  });
  try {
    const commit = makeBranch(missing.repo, 'task-missing', addFile('docs/missing.txt', 'x\n'));
    const res = await missing.stub.seedResult({ taskId: 'task-missing', commit });
    merge.setEnabled(missing.cfg, true);
    const approval = await missing.stub.postApproval({ resId: res.id, commit });
    missing.stub.state.gh.mode = 'missing';
    const { c, now } = clock();
    const t0 = c.t;
    await runCycle(missing.cfg, { now });
    assert.strictEqual(masterSha(missing.repo), missing.repo.base);
    assert.strictEqual(missing.stub.state.gh.requests.length, 1);
    assert.strictEqual(missing.stub.mergeOutcomes().length, 0);
    assert.ok(remoteRefSha(missing.repo, 'refs/heads/merge/task-missing'));

    // Не чаще раза в 2 минуты (в тесте интервал 60с): до интервала запроса нет.
    c.t = t0 + 59999;
    await runCycle(missing.cfg, { now });
    assert.strictEqual(missing.stub.state.gh.requests.length, 1);
    c.t = t0 + 60000;
    await runCycle(missing.cfg, { now });
    assert.strictEqual(missing.stub.state.gh.requests.length, 2);

    // Отсутствие check не успех; через 30 минут (в тесте 100с) — отказ.
    c.t = t0 + 100001;
    await runCycle(missing.cfg, { now });
    assert.strictEqual(masterSha(missing.repo), missing.repo.base);
    const out = missing.stub.mergeOutcomes();
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].parent_id, approval.id);
    assert.strictEqual(out[0].meta.outcome, 'rejected');
    assert.match(out[0].text, /нет результата check|test/i);
    assert.strictEqual(remoteRefSha(missing.repo, 'refs/heads/merge/task-missing'), null);
  } finally {
    await missing.stub.stop();
  }
});

test('merge: уход master — кандидат пересобирается и заново проходит тесты', async () => {
  const { stub, repo, cfg } = await setup();
  try {
    const taskId = 'task-moved';
    const commit = makeBranch(repo, taskId, addFile('docs/moved.txt', 'branch\n'));
    const res = await stub.seedResult({ taskId, commit });
    merge.setEnabled(cfg, true);
    await stub.postApproval({ resId: res.id, commit });
    const { c, now } = clock();
    const t0 = c.t;
    stub.state.gh.mode = 'pending';
    await runCycle(cfg, { now });
    const firstCandidate = merge.loadState(cfg).tasks[taskId].candidateSha;
    assert.strictEqual(remoteRefSha(repo, `refs/heads/merge/${taskId}`), firstCandidate);
    assert.strictEqual(masterSha(repo), repo.base);

    const movedMaster = advanceMaster(repo, addFile('docs/external.txt', 'external\n'), 'move master');
    stub.state.gh.mode = 'success';
    c.t = t0 + 60000;
    await runCycle(cfg, { now });

    const taskState = merge.loadState(cfg).tasks[taskId];
    const mergedOut = stub.mergeOutcomes().find(m => m.meta.outcome === 'merged');
    assert.ok(mergedOut, 'expected merge after rebuild');
    assert.strictEqual(taskState.rebuilds, 1);
    assert.notStrictEqual(taskState.candidateSha, firstCandidate);
    assert.strictEqual(masterSha(repo), taskState.candidateSha);
    assert.strictEqual(masterSha(repo), mergedOut.meta.merge_sha);
    assert.ok(isAncestor(repo, movedMaster, masterSha(repo)));
    assert.ok(isAncestor(repo, commit, masterSha(repo)));
    assert.ok(stub.state.gh.requests.length >= 2, 'tests must be awaited again for new candidate');
    assert.strictEqual(stub.state.gh.requests[stub.state.gh.requests.length - 1].sha, taskState.candidateSha);
    assert.strictEqual(remoteRefSha(repo, `refs/heads/merge/${taskId}`), null);
  } finally {
    await stub.stop();
  }
});

test('merge: выключатель — по умолчанию выключен и проверяется перед push в master', async () => {
  const { stub, repo, cfg } = await setup();
  try {
    const taskId = 'task-switch';
    const commit = makeBranch(repo, taskId, addFile('docs/switch.txt', 'switch\n'));
    const res = await stub.seedResult({ taskId, commit });
    const { now } = clock();

    // По умолчанию выключено: ничего не делаем.
    const offRes = await runCycle(cfg, { now });
    assert.strictEqual(offRes.enabled, false);
    assert.strictEqual(masterSha(repo), repo.base);
    assert.strictEqual(stub.state.gh.requests.length, 0);
    assert.strictEqual(stub.mergeOutcomes().length, 0);
    assert.strictEqual(remoteRefSha(repo, `refs/heads/merge/${taskId}`), null);

    merge.setEnabled(cfg, true);
    await stub.postApproval({ resId: res.id, commit });
    // Заглушка check-runs выключает автослияние в момент проверки тестов:
    // push в master должен быть остановлен проверкой выключателя.
    stub.state.gh.handler = (sha) => {
      merge.setEnabled(cfg, false);
      return { status: 200, body: { total_count: 1, check_runs: [checkRun(sha)] } };
    };
    await runCycle(cfg, { now });
    assert.strictEqual(masterSha(repo), repo.base);
    assert.strictEqual(merge.loadState(cfg).tasks[taskId].phase, 'ready_merge');
    assert.strictEqual(stub.mergeOutcomes().filter(m => m.meta.outcome === 'merged').length, 0);

    // Включаем снова — кандидат уже проверен, происходит fast-forward master.
    stub.state.gh.handler = null;
    merge.setEnabled(cfg, true);
    await runCycle(cfg, { now });
    const mergedOut = stub.mergeOutcomes().find(m => m.meta.outcome === 'merged');
    assert.ok(mergedOut);
    assert.strictEqual(masterSha(repo), mergedOut.meta.merge_sha);
  } finally {
    await stub.stop();
  }
});

test('merge: откат после неподтверждённого health — один revert и выключение', async () => {
  const { stub, repo, cfg } = await setup({
    MERGE_DEPLOY_TIMEOUT_MS: '1000',
    MERGE_HEALTH_INTERVAL_MS: '100'
  });
  try {
    const taskId = 'task-rollback';
    const commit = makeBranch(repo, taskId, (c) => {
      fs.writeFileSync(path.join(c, 'docs', 'rollback.txt'), 'new file\n');
    });
    const res = await stub.seedResult({ taskId, commit });
    merge.setEnabled(cfg, true);
    await stub.postApproval({ resId: res.id, commit });
    const { c, now } = clock();
    const t0 = c.t;
    await runCycle(cfg, { now });

    const merged = stub.mergeOutcomes().find(m => m.meta.outcome === 'merged');
    assert.ok(merged);
    const mergeSha = merged.meta.merge_sha;
    assert.strictEqual(masterSha(repo), mergeSha);
    assert.strictEqual(showFile(repo, masterSha(repo), 'docs/rollback.txt'), 'new file\n');
    assert.strictEqual(merge.isEnabled(cfg), true);

    for (const dt of [150000, 300000, 450000]) {
      c.t = t0 + dt;
      await runCycle(cfg, { now });
      assert.strictEqual(stub.mergeOutcomes().filter(m => m.meta.outcome === 'rolled-back').length, 0);
      assert.strictEqual(merge.isEnabled(cfg), true);
    }
    c.t = t0 + 600000;
    await runCycle(cfg, { now });
    const rolled = stub.mergeOutcomes().find(m => m.meta.outcome === 'rolled-back');
    assert.ok(rolled, 'rolled-back outcome expected');
    const revertSha = rolled.meta.revert_sha;
    assert.ok(revertSha && revertSha !== mergeSha);
    assert.strictEqual(masterSha(repo), revertSha);
    assert.notStrictEqual(masterSha(repo), mergeSha);
    assert.deepStrictEqual(commitParents(repo, revertSha), [mergeSha]);
    assert.strictEqual(showFile(repo, revertSha, 'docs/rollback.txt'), null);
    assert.strictEqual(merge.isEnabled(cfg), false, 'auto-merge must be disabled after rollback');
    assert.strictEqual(remoteRefSha(repo, `refs/heads/merge/${taskId}`), null);

    // Повторный запуск/сон не делает второй revert и не дублирует отчёт.
    c.t += 5000;
    await runCycle(cfg, { now });
    assert.strictEqual(masterSha(repo), revertSha);
    assert.strictEqual(stub.mergeOutcomes().filter(m => m.meta.outcome === 'rolled-back').length, 1);
    assert.strictEqual(stub.mergeOutcomes().filter(m => m.meta.outcome === 'merged').length, 1);
  } finally {
    await stub.stop();
  }
});

test('merge: если master ушёл дальше, при сбое деплоя не откатывать, а выключить и сообщить', async () => {
  const { stub, repo, cfg } = await setup({
    MERGE_DEPLOY_TIMEOUT_MS: '1000',
    MERGE_HEALTH_INTERVAL_MS: '100'
  });
  try {
    const taskId = 'task-no-revert';
    const commit = makeBranch(repo, taskId, addFile('docs/no-revert.txt', 'x\n'));
    const res = await stub.seedResult({ taskId, commit });
    merge.setEnabled(cfg, true);
    await stub.postApproval({ resId: res.id, commit });
    const { c, now } = clock();
    const t0 = c.t;
    await runCycle(cfg, { now });
    const mergeSha = stub.mergeOutcomes().find(m => m.meta.outcome === 'merged').meta.merge_sha;
    const afterMerge = advanceMaster(repo, addFile('docs/later.txt', 'later\n'), 'later commit');
    assert.ok(isAncestor(repo, mergeSha, afterMerge));

    for (const dt of [150000, 300000, 450000, 600000]) {
      c.t = t0 + dt;
      await runCycle(cfg, { now });
    }
    assert.strictEqual(masterSha(repo), afterMerge, 'master must not be reverted');
    assert.strictEqual(merge.isEnabled(cfg), false);
    const skipped = stub.mergeOutcomes().find(m => m.meta.outcome === 'rollback-skipped');
    assert.ok(skipped, 'rollback-skipped outcome expected');
    assert.match(skipped.text, /master ушёл дальше/);
    assert.strictEqual(stub.mergeOutcomes().filter(m => m.meta.outcome === 'rolled-back').length, 0);
    assert.strictEqual(commitParents(repo, afterMerge).length, 1);

    c.t += 5000;
    await runCycle(cfg, { now });
    assert.strictEqual(masterSha(repo), afterMerge);
    assert.strictEqual(stub.mergeOutcomes().filter(m => m.meta.outcome === 'rollback-skipped').length, 1);
  } finally {
    await stub.stop();
  }
});

test('merge: перезапуск и сон — состояние сохраняется, нет двойного слияния/опроса/отчёта', async () => {
  const env = {
    MERGE_CHECK_INTERVAL_MS: '60000',
    MERGE_DEPLOY_TIMEOUT_MS: '10000',
    MERGE_HEALTH_INTERVAL_MS: '1000'
  };
  const { stub, repo, stateDir, cfg } = await setup(env);
  try {
    const taskId = 'task-restart';
    const commit = makeBranch(repo, taskId, addFile('docs/restart.txt', 'restart\n'));
    const res = await stub.seedResult({ taskId, commit });
    merge.setEnabled(cfg, true);
    await stub.postApproval({ resId: res.id, commit });
    stub.state.gh.mode = 'pending';
    const { c, now } = clock();
    const t0 = c.t;
    await runCycle(cfg, { now });
    assert.strictEqual(stub.state.gh.requests.length, 1);
    assert.strictEqual(masterSha(repo), repo.base);

    // «Перезапуск»: новый объект конфига, то же состояние; до интервала не опрашиваем.
    const cfg2 = makeCfg(stub, repo, stateDir, env);
    c.t = t0 + 1000;
    await runCycle(cfg2, { now });
    assert.strictEqual(stub.state.gh.requests.length, 1);
    assert.strictEqual(masterSha(repo), repo.base);

    stub.state.gh.mode = 'success';
    c.t = t0 + 60000;
    await runCycle(cfg2, { now });
    const mergedOut = stub.mergeOutcomes().find(m => m.meta.outcome === 'merged');
    assert.ok(mergedOut);
    const mergedSha = mergedOut.meta.merge_sha;
    assert.strictEqual(masterSha(repo), mergedSha);
    assert.strictEqual(stub.mergeOutcomes().filter(m => m.meta.outcome === 'merged').length, 1);

    // Перезапуск во время ожидания деплоя: master уже слит, повторного merge нет.
    const healthBefore = stub.state.health.requests;
    const cfg3 = makeCfg(stub, repo, stateDir, env);
    // До следующего health-опроса (1000 мс) опроса нет.
    c.t = t0 + 60500;
    await runCycle(cfg3, { now });
    assert.strictEqual(stub.state.health.requests, healthBefore);
    assert.strictEqual(merge.loadState(cfg3).tasks[taskId].phase, 'deploying');
    // На плановом опросе health подтверждает деплой; повторного merge нет.
    c.t = t0 + 61000;
    stub.state.health.body = { ok: true, commit: mergedSha };
    await runCycle(cfg3, { now });
    assert.strictEqual(masterSha(repo), mergedSha);
    assert.strictEqual(stub.mergeOutcomes().filter(m => m.meta.outcome === 'merged').length, 1);
    assert.strictEqual(stub.state.health.requests, healthBefore + 1);
    assert.strictEqual(merge.loadState(cfg3).tasks[taskId].phase, 'done');

    // Ещё один перезапуск после завершения ничего не делает.
    c.t += 100000;
    await runCycle(cfg3, { now });
    assert.strictEqual(masterSha(repo), mergedSha);
    assert.strictEqual(stub.mergeOutcomes().filter(m => m.meta.outcome === 'merged').length, 1);
  } finally {
    await stub.stop();
  }
});

test('cli merge: --on/--off/--status и проверка аргументов --confirm', () => {
  const stateDir = fs.mkdtempSync(path.join(TMP, 'cli-state-'));
  const env = { ...process.env, CODE_STATE_DIR: stateDir };
  const script = path.join(ROOT, 'scripts', 'hub-merge.js');
  let r = spawnSync(process.execPath, [script, '--status'], { env, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /auto-merge: off/);

  r = spawnSync(process.execPath, [script, '--on'], { env, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  r = spawnSync(process.execPath, [script, '--status'], { env, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /auto-merge: on/);

  r = spawnSync(process.execPath, [script, '--off'], { env, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  r = spawnSync(process.execPath, [script, '--status'], { env, encoding: 'utf8' });
  assert.match(r.stdout, /auto-merge: off/);

  r = spawnSync(process.execPath, [script, '--confirm', 'task-x', 'abc123'], { env, encoding: 'utf8' });
  assert.strictEqual(r.status, 2);
  r = spawnSync(process.execPath, [script, '--confirm', '../bad', 'a'.repeat(40)], { env, encoding: 'utf8' });
  assert.strictEqual(r.status, 2);
  r = spawnSync(process.execPath, [script, '--confirm', 'task-x', 'a'.repeat(40)], { env, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /confirmed/);
});

// ===== Тесты правок F1-F6 =====

test('merge F1: health опрашивается первым — успех после дедлайна не откатывает деплой', async () => {
  const { stub, repo, cfg } = await setup({
    MERGE_DEPLOY_TIMEOUT_MS: '1000',
    MERGE_HEALTH_INTERVAL_MS: '100'
  });
  try {
    const taskId = 'f1-health-first';
    const commit = makeBranch(repo, taskId, addFile('docs/f1-first.txt', 'ok\n'));
    const res = await stub.seedResult({ taskId, commit });
    merge.setEnabled(cfg, true);
    await stub.postApproval({ resId: res.id, commit });
    const { c, now } = clock();
    const t0 = c.t;
    await runCycle(cfg, { now });

    const merged = stub.mergeOutcomes().find(m => m.meta.outcome === 'merged');
    assert.ok(merged);
    const mergeSha = merged.meta.merge_sha;
    const healthBefore = stub.state.health.requests;
    stub.state.health.body = { ok: true, commit: mergeSha };
    c.t = t0 + 5000;
    await runCycle(cfg, { now });

    assert.strictEqual(stub.state.health.requests, healthBefore + 1);
    assert.strictEqual(stub.mergeOutcomes().filter(m => m.meta.outcome === 'rolled-back').length, 0);
    assert.strictEqual(masterSha(repo), mergeSha);
    const task = merge.loadState(cfg).tasks[taskId];
    assert.strictEqual(task.phase, 'done');
    assert.strictEqual(task.deployed, true);
    assert.strictEqual(merge.isEnabled(cfg), true);
  } finally {
    await stub.stop();
  }
});

test('merge F1: health.commit — потомок mergeSha подтверждает деплой', async () => {
  const { stub, repo, cfg } = await setup({
    MERGE_DEPLOY_TIMEOUT_MS: '1000',
    MERGE_HEALTH_INTERVAL_MS: '100'
  });
  try {
    const taskId = 'f1-descendant';
    const commit = makeBranch(repo, taskId, addFile('docs/f1-desc.txt', 'desc\n'));
    const res = await stub.seedResult({ taskId, commit });
    merge.setEnabled(cfg, true);
    await stub.postApproval({ resId: res.id, commit });
    const { c, now } = clock();
    const t0 = c.t;
    await runCycle(cfg, { now });
    const merged = stub.mergeOutcomes().find(m => m.meta.outcome === 'merged');
    assert.ok(merged);
    const mergeSha = merged.meta.merge_sha;
    const descendant = advanceMaster(repo, addFile('docs/f1-next.txt', 'next\n'), 'f1 descendant');
    assert.ok(isAncestor(repo, mergeSha, descendant));
    const healthBefore = stub.state.health.requests;
    stub.state.health.body = { ok: true, commit: descendant };
    c.t = t0 + 5000;
    await runCycle(cfg, { now });

    assert.strictEqual(stub.state.health.requests, healthBefore + 1);
    assert.strictEqual(stub.mergeOutcomes().filter(m => m.meta.outcome === 'rolled-back').length, 0);
    const task = merge.loadState(cfg).tasks[taskId];
    assert.strictEqual(task.phase, 'done');
    assert.strictEqual(task.deployed, true);
    assert.strictEqual(stub.mergeOutcomes().filter(m => m.meta.outcome === 'merged').length, 1);
    assert.strictEqual(masterSha(repo), descendant);
  } finally {
    await stub.stop();
  }
});

test('merge F1: откат только после 5 неудачных опросов за 10 минут; пауза >5 минут сбрасывает счёт', async () => {
  const { stub, repo, cfg } = await setup({
    MERGE_DEPLOY_TIMEOUT_MS: '1000',
    MERGE_HEALTH_INTERVAL_MS: '100'
  });
  try {
    const taskId = 'f1-fail-count';
    const commit = makeBranch(repo, taskId, addFile('docs/f1-count.txt', 'count\n'));
    const res = await stub.seedResult({ taskId, commit });
    merge.setEnabled(cfg, true);
    await stub.postApproval({ resId: res.id, commit });
    const { c, now } = clock();
    const t0 = c.t;
    await runCycle(cfg, { now });
    const mergeSha = stub.mergeOutcomes().find(m => m.meta.outcome === 'merged').meta.merge_sha;

    for (const dt of [150000, 300000]) {
      c.t = t0 + dt;
      await runCycle(cfg, { now });
      assert.strictEqual(stub.mergeOutcomes().filter(m => m.meta.outcome === 'rolled-back').length, 0);
      assert.strictEqual(merge.isEnabled(cfg), true);
    }
    // Пауза 10 минут (>5 минут): отсчёт начинается заново с этого опроса.
    for (const dt of [900000, 1050000, 1200000, 1350000]) {
      c.t = t0 + dt;
      await runCycle(cfg, { now });
      assert.strictEqual(stub.mergeOutcomes().filter(m => m.meta.outcome === 'rolled-back').length, 0);
      assert.strictEqual(merge.isEnabled(cfg), true);
    }
    // 5-й опрос после паузы и ровно 10 минут между первым и последним — откат.
    c.t = t0 + 1500000;
    await runCycle(cfg, { now });
    const rolled = stub.mergeOutcomes().find(m => m.meta.outcome === 'rolled-back');
    assert.ok(rolled, 'rolled-back expected after 5 failed polls over 10 minutes');
    assert.strictEqual(masterSha(repo), rolled.meta.revert_sha);
    assert.notStrictEqual(masterSha(repo), mergeSha);
    assert.strictEqual(merge.isEnabled(cfg), false);
  } finally {
    await stub.stop();
  }
});

test('merge F2: перед таймаутом запрашивает check-runs; зелёный результат после таймаута принимается', async () => {
  const { stub, repo, cfg } = await setup({
    MERGE_CHECK_INTERVAL_MS: '120000',
    MERGE_TEST_TIMEOUT_MS: '100000'
  });
  try {
    const taskId = 'f2-green-late';
    const commit = makeBranch(repo, taskId, addFile('docs/f2-green.txt', 'green\n'));
    const res = await stub.seedResult({ taskId, commit });
    merge.setEnabled(cfg, true);
    await stub.postApproval({ resId: res.id, commit });
    stub.state.gh.mode = 'pending';
    const { c, now } = clock();
    const t0 = c.t;
    await runCycle(cfg, { now });
    assert.strictEqual(stub.state.gh.requests.length, 1);
    assert.strictEqual(merge.loadState(cfg).tasks[taskId].phase, 'awaiting_checks');

    stub.state.gh.mode = 'success';
    c.t = t0 + 100001;
    await runCycle(cfg, { now });
    assert.strictEqual(stub.state.gh.requests.length, 2, 'check-runs must be requested before timeout rejection');
    const merged = stub.mergeOutcomes().find(m => m.meta.outcome === 'merged');
    assert.ok(merged, 'green check must be accepted regardless of deadline');
    assert.strictEqual(stub.mergeOutcomes().filter(m => m.meta.outcome === 'rejected').length, 0);
    assert.strictEqual(masterSha(repo), merged.meta.merge_sha);
  } finally {
    await stub.stop();
  }
});

test('merge F2: после паузы воркера таймаут ждёт ещё 10 минут наблюдения', async () => {
  const { stub, repo, cfg } = await setup({
    MERGE_CHECK_INTERVAL_MS: '60000',
    MERGE_TEST_TIMEOUT_MS: '100000'
  });
  try {
    const taskId = 'f2-pause';
    const commit = makeBranch(repo, taskId, addFile('docs/f2-pause.txt', 'pause\n'));
    const res = await stub.seedResult({ taskId, commit });
    merge.setEnabled(cfg, true);
    const approval = await stub.postApproval({ resId: res.id, commit });
    stub.state.gh.mode = 'missing';
    const { c, now } = clock();
    const t0 = c.t;
    await runCycle(cfg, { now });
    assert.strictEqual(stub.state.gh.requests.length, 1);

    const wake = t0 + 20 * 60 * 1000;
    c.t = wake;
    await runCycle(cfg, { now });
    assert.strictEqual(stub.state.gh.requests.length, 2, 'health-check request after pause still happens');
    assert.strictEqual(stub.mergeOutcomes().filter(m => m.meta.outcome === 'rejected').length, 0);
    assert.strictEqual(merge.loadState(cfg).tasks[taskId].phase, 'awaiting_checks');

    for (const dt of [240000, 480000]) {
      c.t = wake + dt;
      await runCycle(cfg, { now });
      assert.strictEqual(stub.mergeOutcomes().filter(m => m.meta.outcome === 'rejected').length, 0);
      assert.strictEqual(merge.loadState(cfg).tasks[taskId].phase, 'awaiting_checks');
    }
    c.t = wake + 600000;
    await runCycle(cfg, { now });
    const rejected = stub.mergeOutcomes().find(m => m.meta.outcome === 'rejected');
    assert.ok(rejected, 'timeout after another 10 minutes of observation expected');
    assert.strictEqual(rejected.parent_id, approval.id);
    assert.match(rejected.text, /нет результата check|test/i);
    assert.strictEqual(remoteRefSha(repo, `refs/heads/merge/${taskId}`), null);
  } finally {
    await stub.stop();
  }
});

test('merge F3: пока задача deploying, другие одобрения ждут и не пушатся в master', async () => {
  const { stub, repo, cfg } = await setup({ MERGE_HEALTH_INTERVAL_MS: '100' });
  try {
    const taskA = 'f3-a';
    const taskB = 'f3-b';
    const commitA = makeBranch(repo, taskA, addFile('docs/f3-a.txt', 'a\n'));
    const commitB = makeBranch(repo, taskB, addFile('docs/f3-b.txt', 'b\n'));
    const resA = await stub.seedResult({ taskId: taskA, commit: commitA });
    const resB = await stub.seedResult({ taskId: taskB, commit: commitB });
    merge.setEnabled(cfg, true);
    await stub.postApproval({ resId: resA.id, commit: commitA });
    await stub.postApproval({ resId: resB.id, commit: commitB });
    const { c, now } = clock();
    const t0 = c.t;
    await runCycle(cfg, { now });

    let merged = stub.mergeOutcomes().filter(m => m.meta.outcome === 'merged');
    assert.strictEqual(merged.length, 1, 'only one merge at a time');
    const stateA = merge.loadState(cfg).tasks[taskA];
    assert.ok(stateA);
    assert.strictEqual(stateA.phase, 'deploying');
    assert.strictEqual(masterSha(repo), stateA.mergeSha);
    const stateAfterFirst = merge.loadState(cfg);
    assert.ok(!stateAfterFirst.tasks[taskB] || stateAfterFirst.tasks[taskB].phase !== 'done');

    // Пока A всё ещё deploying, повторный цикл не должен пушить B.
    c.t = t0 + 1000;
    await runCycle(cfg, { now });
    assert.strictEqual(masterSha(repo), stateA.mergeSha);
    assert.strictEqual(stub.mergeOutcomes().filter(m => m.meta.outcome === 'merged').length, 1);

    // A подтвердился — теперь B может слиться.
    stub.state.health.body = { ok: true, commit: stateA.mergeSha };
    c.t = t0 + 2000;
    await runCycle(cfg, { now });
    assert.strictEqual(merge.loadState(cfg).tasks[taskA].phase, 'done');
    merged = stub.mergeOutcomes().filter(m => m.meta.outcome === 'merged');
    assert.strictEqual(merged.length, 2);
    const stateB = merge.loadState(cfg).tasks[taskB];
    assert.ok(stateB);
    assert.strictEqual(masterSha(repo), stateB.mergeSha);
  } finally {
    await stub.stop();
  }
});

test('cli merge F4: CODE_STATE_DIR из --env/EnvironmentFile, ошибка без него, секреты не печатаются', () => {
  const script = path.join(ROOT, 'scripts', 'hub-merge.js');
  const tmpHome = fs.mkdtempSync(path.join(TMP, 'f4-home-'));
  const secret = 'SECRET_F4_VALUE_DO_NOT_PRINT';
  const baseEnv = { ...process.env, HOME: tmpHome };
  delete baseEnv.CODE_STATE_DIR;

  let r = spawnSync(process.execPath, [script, '--status'], { env: baseEnv, encoding: 'utf8' });
  assert.notStrictEqual(r.status, 0, 'CLI must fail when CODE_STATE_DIR cannot be determined');
  assert.match(r.stderr, /CODE_STATE_DIR/);
  assert.strictEqual(fs.existsSync(path.join(tmpHome, '.local', 'state', 'hub-worker')), false);

  const stateA = path.join(TMP, 'f4-env-state-');
  fs.mkdirSync(stateA);
  const envFile = path.join(TMP, 'f4-worker.env');
  fs.writeFileSync(envFile, `CODE_STATE_DIR=${stateA}\nHUB_API_KEY=${secret}\n`);
  r = spawnSync(process.execPath, [script, '--env', envFile, '--on'], { env: baseEnv, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes(stateA), 'used state dir must be printed');
  assert.ok(!r.stdout.includes(secret) && !r.stderr.includes(secret));
  assert.ok(fs.existsSync(path.join(stateA, 'merge-enabled')));

  r = spawnSync(process.execPath, [script, '--env', envFile, '--status'], { env: baseEnv, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /auto-merge: on/);
  assert.ok(r.stdout.includes(stateA));
  assert.ok(!r.stdout.includes(secret) && !r.stderr.includes(secret));

  const stateB = path.join(TMP, 'f4-service-state-');
  fs.mkdirSync(stateB);
  const serviceEnv = path.join(TMP, 'f4-service.env');
  fs.writeFileSync(serviceEnv, `CODE_STATE_DIR=${stateB}\nHUB_API_KEY=${secret}\n`);
  const binDir = path.join(TMP, 'f4-bin-');
  fs.mkdirSync(binDir);
  const fakeSystemctl = path.join(binDir, 'systemctl');
  fs.writeFileSync(
    fakeSystemctl,
    `#!/bin/sh\necho "[Service]"\necho "EnvironmentFile=-${serviceEnv}"\n`,
    { mode: 0o755 }
  );
  const svcEnv = { ...baseEnv, PATH: binDir + path.delimiter + (process.env.PATH || '') };
  r = spawnSync(process.execPath, [script, '--off'], { env: svcEnv, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes(stateB), 'EnvironmentFile state dir must be used and printed');
  assert.ok(!r.stdout.includes(secret) && !r.stderr.includes(secret));

  r = spawnSync(process.execPath, [script, '--status'], { env: svcEnv, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes(stateB));
});

test('merge F5: временная ошибка fetch/clone не отклоняет одобрение — повтор в следующем цикле', async () => {
  const { stub, repo, stateDir, cfg } = await setup();
  try {
    const taskId = 'f5-transient';
    const commit = makeBranch(repo, taskId, addFile('docs/f5.txt', 'retry\n'));
    const res = await stub.seedResult({ taskId, commit });
    const badUrl = path.join(TMP, `f5-missing-${Date.now()}.git`);
    const cfgBad = makeCfg(stub, repo, stateDir, {
      CODE_REPO_URL: badUrl,
      CODE_REPO_PUSH_URL: badUrl
    });
    merge.setEnabled(cfgBad, true);
    const approval = await stub.postApproval({ resId: res.id, commit });
    const { c, now } = clock();
    await runCycle(cfgBad, { now });

    let state = merge.loadState(cfgBad);
    assert.strictEqual(state.handledApprovals[approval.id], undefined, 'transient error must not be final rejection');
    assert.strictEqual(stub.mergeOutcomes().filter(m => m.meta.outcome === 'rejected').length, 0);
    assert.strictEqual(masterSha(repo), repo.base);

    c.t += 1000;
    const cfgGood = makeCfg(stub, repo, stateDir);
    await runCycle(cfgGood, { now });
    const merged = stub.mergeOutcomes().find(m => m.meta.outcome === 'merged');
    assert.ok(merged, 'approval must be processed after transient error recovered');
    assert.strictEqual(masterSha(repo), merged.meta.merge_sha);
    state = merge.loadState(cfgGood);
    assert.strictEqual(state.tasks[taskId].phase, 'deploying');
  } finally {
    await stub.stop();
  }
});

test('merge F6: --on запоминает время включения и не обрабатывает более старые одобрения', async () => {
  const { stub, repo, stateDir, cfg } = await setup();
  try {
    const script = path.join(ROOT, 'scripts', 'hub-merge.js');
    const oldTask = 'f6-old';
    const oldCommit = makeBranch(repo, oldTask, addFile('docs/f6-old.txt', 'old\n'));
    const oldRes = await stub.seedResult({ taskId: oldTask, commit: oldCommit });
    const oldApproval = await stub.postApproval({ resId: oldRes.id, commit: oldCommit });
    await new Promise(resolve => setTimeout(resolve, 5));
    const cli = spawnSync(process.execPath, [script, '--on'], {
      env: { ...process.env, CODE_STATE_DIR: stateDir },
      encoding: 'utf8'
    });
    assert.strictEqual(cli.status, 0, cli.stderr + cli.stdout);

    const newTask = 'f6-new';
    const newCommit = makeBranch(repo, newTask, addFile('docs/f6-new.txt', 'new\n'));
    const newRes = await stub.seedResult({ taskId: newTask, commit: newCommit });
    const newApproval = await stub.postApproval({ resId: newRes.id, commit: newCommit });
    const { now } = clock();
    await runCycle(cfg, { now });

    const merged = stub.mergeOutcomes().filter(m => m.meta.outcome === 'merged');
    assert.strictEqual(merged.length, 1);
    assert.strictEqual(merged[0].parent_id, newApproval.id);
    const state = merge.loadState(cfg);
    assert.strictEqual(state.tasks[oldTask], undefined, 'approval created before --on must be ignored');
    assert.ok(state.tasks[newTask]);
    assert.strictEqual(stub.mergeOutcomes().filter(m =>
      m.meta.outcome === 'rejected' && m.parent_id === oldApproval.id
    ).length, 0);
    assert.strictEqual(masterSha(repo), merged[0].meta.merge_sha);
  } finally {
    await stub.stop();
  }
});
