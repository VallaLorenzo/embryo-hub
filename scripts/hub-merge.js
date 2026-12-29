'use strict';

// Автослияние одобренных code-веток (этап 2 hub-worker).
// Выключено по умолчанию. Воркер не выполняет код из веток: только git
// (хуки отключены, без force), проверка защищённых путей, публичный API
// check-runs и health-проба после деплоя. Логика изолирована здесь;
// scripts/hub-worker.js только подключает runMergeCycle.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const DEFAULTS = {
  hubUrl: 'https://embryo-hub.onrender.com',
  agent: 'deepseek',
  reviewers: 'claude',
  stateDir: path.join(os.homedir(), '.local', 'state', 'hub-worker'),
  githubApiUrl: 'https://api.github.com',
  checkIntervalMs: 120 * 1000,
  checkTimeoutMs: 30 * 60 * 1000,
  deployTimeoutMs: 15 * 60 * 1000,
  healthIntervalMs: 15 * 1000,
  maxRebuilds: 3,
  httpTimeoutMs: 30 * 1000,
  gitTimeoutMs: 120 * 1000
};

const WORKER_PAUSE_MS = 5 * 60 * 1000;
const DEPLOY_FAILURE_MIN_POLLS = 5;
const DEPLOY_FAILURE_MIN_SPAN_MS = 10 * 60 * 1000;
const CHECK_PAUSE_OBSERVATION_MS = 10 * 60 * 1000;
const MAX_TRANSIENT_RETRIES = 5;

// Базовый список защищённых путей (не сокращается настройками/сообщениями).
const DEFAULT_PROTECTED_PATHS = [
  'scripts/**',
  'src/auth.js',
  'src/server.js',
  'src/mcp.js',
  'package.json',
  'package-lock.json',
  '.github/**',
  '.git*',
  'render.yaml',
  'Dockerfile'
];

function parseList(value) {
  return String(value == null ? '' : value)
    .split(/[\s,]+/)
    .map(s => s.trim())
    .filter(Boolean);
}

function parseMs(env, names, def, { allowZero = true } = {}) {
  for (const name of names) {
    if (env[name] !== undefined && env[name] !== '') {
      const n = Number(env[name]);
      if (!Number.isFinite(n) || (allowZero ? n < 0 : n <= 0)) {
        throw new Error(`${name} must be a ${allowZero ? 'non-negative' : 'positive'} number`);
      }
      return n;
    }
  }
  return def;
}

function parseInteger(env, names, def, min = 0) {
  for (const name of names) {
    if (env[name] !== undefined && env[name] !== '') {
      const n = Number(env[name]);
      if (!Number.isInteger(n) || n < min) {
        throw new Error(`${name} must be an integer >= ${min}`);
      }
      return n;
    }
  }
  return def;
}

function deriveGithubRepo(url) {
  if (!url) return null;
  const s = String(url).trim();
  const m = s.match(/(?:github\.com[:/])([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  if (!m) return null;
  const repo = m[2].replace(/\.git$/i, '');
  if (!/^[A-Za-z0-9_.-]+$/.test(m[1]) || !/^[A-Za-z0-9_.-]+$/.test(repo)) return null;
  return `${m[1]}/${repo}`;
}

function loadConfig(env = process.env, base = null) {
  const hubUrl = String((base && base.hubUrl) || env.HUB_URL || DEFAULTS.hubUrl).replace(/\/+$/, '');
  const agent = String((base && base.agent) || env.WORKER_AGENT || DEFAULTS.agent).trim();
  const hubKey = String((base && base.hubKey) || env.HUB_API_KEY || '').trim();
  const stateDir = (base && base.codeStateDir)
    ? path.resolve(String(base.codeStateDir))
    : (env.CODE_STATE_DIR ? path.resolve(String(env.CODE_STATE_DIR)) : DEFAULTS.stateDir);
  const repoUrl = String((base && base.codeRepoUrl) || env.CODE_REPO_URL || '').trim();
  const repoPushUrl = String((base && base.codeRepoPushUrl) || env.CODE_REPO_PUSH_URL || repoUrl).trim();
  const deployKeyFile = (base && base.codeDeployKeyFile)
    ? path.resolve(String(base.codeDeployKeyFile))
    : (env.CODE_DEPLOY_KEY_FILE ? path.resolve(String(env.CODE_DEPLOY_KEY_FILE)) : '');
  const knownHostsFile = (base && base.codeKnownHostsFile)
    ? path.resolve(String(base.codeKnownHostsFile))
    : (env.CODE_KNOWN_HOSTS_FILE
      ? path.resolve(String(env.CODE_KNOWN_HOSTS_FILE))
      : path.join(stateDir, 'known_hosts'));

  const reviewerRaw = env.MERGE_REVIEWERS !== undefined ? env.MERGE_REVIEWERS : DEFAULTS.reviewers;
  const reviewers = parseList(reviewerRaw);

  const extraProtected = [
    ...parseList(env.MERGE_PROTECTED_PATHS),
    ...parseList(env.MERGE_PROTECTED_PATHS_EXTRA),
    ...parseList(env.MERGE_PROTECTED_EXTRA)
  ];
  const protectedPatterns = [...new Set([...DEFAULT_PROTECTED_PATHS, ...extraProtected])];

  const githubRepoRaw = String(
    env.MERGE_GITHUB_REPO || env.GITHUB_REPOSITORY || deriveGithubRepo(repoPushUrl) || deriveGithubRepo(repoUrl) || ''
  ).trim();
  const githubApiUrl = String(env.MERGE_GITHUB_API_URL || env.GITHUB_API_URL || DEFAULTS.githubApiUrl).replace(/\/+$/, '');
  const healthUrl = String(env.HEALTH_URL || (hubUrl + '/health')).trim();

  const checkIntervalMs = parseMs(env, ['MERGE_CHECK_INTERVAL_MS', 'MERGE_TESTS_POLL_INTERVAL_MS'], DEFAULTS.checkIntervalMs);
  const checkTimeoutMs = parseMs(env, ['MERGE_TEST_TIMEOUT_MS', 'MERGE_TESTS_TIMEOUT_MS'], DEFAULTS.checkTimeoutMs, { allowZero: false });
  const deployTimeoutMs = parseMs(env, ['MERGE_DEPLOY_TIMEOUT_MS'], DEFAULTS.deployTimeoutMs, { allowZero: false });
  const healthIntervalMs = parseMs(env, ['MERGE_HEALTH_INTERVAL_MS'], DEFAULTS.healthIntervalMs);
  const maxRebuilds = parseInteger(env, ['MERGE_MAX_REBUILDS'], DEFAULTS.maxRebuilds, 0);
  const httpTimeoutMs = parseMs(env, ['MERGE_HTTP_TIMEOUT_MS'], DEFAULTS.httpTimeoutMs, { allowZero: false });
  const gitTimeoutMs = (base && base.codeGitTimeoutMs)
    ? Number(base.codeGitTimeoutMs)
    : parseMs(env, ['CODE_GIT_TIMEOUT_MS', 'MERGE_GIT_TIMEOUT_MS'], DEFAULTS.gitTimeoutMs, { allowZero: false });

  return {
    hubUrl,
    hubKey,
    agent,
    stateDir,
    stateFile: path.join(stateDir, 'merge-state.json'),
    enabledFile: path.join(stateDir, 'merge-enabled'),
    confirmFile: path.join(stateDir, 'merge-confirm.json'),
    workDir: path.join(stateDir, 'merge-work'),
    repoDir: path.join(stateDir, 'merge-work', 'repo'),
    repoUrl,
    repoPushUrl,
    deployKeyFile,
    knownHostsFile,
    reviewers,
    protectedPatterns,
    githubRepo: githubRepoRaw,
    githubApiUrl,
    healthUrl,
    checkIntervalMs,
    checkTimeoutMs,
    deployTimeoutMs,
    healthIntervalMs,
    maxRebuilds,
    httpTimeoutMs,
    gitTimeoutMs
  };
}

function validateConfig(cfg) {
  if (!cfg.hubUrl) throw new Error('HUB_URL is required');
  if (!cfg.hubKey) throw new Error('HUB_API_KEY is required for merge cycle');
  if (!cfg.agent) throw new Error('WORKER_AGENT must not be empty');
  if (!Array.isArray(cfg.reviewers) || !cfg.reviewers.length) {
    throw new Error('MERGE_REVIEWERS must contain at least one reviewer');
  }
  if (!cfg.repoUrl && !cfg.repoPushUrl) {
    throw new Error('CODE_REPO_URL/CODE_REPO_PUSH_URL is required for merge cycle');
  }
  if (!cfg.repoPushUrl) throw new Error('CODE_REPO_PUSH_URL (or CODE_REPO_URL) is required for merge cycle');
  if (!cfg.githubRepo || !/^[^/\s]+\/[^/\s]+$/.test(cfg.githubRepo)) {
    throw new Error('MERGE_GITHUB_REPO (owner/repo) is required for check-runs');
  }
  if (/^(git@|ssh:\/\/)/.test(cfg.repoPushUrl)) {
    if (!cfg.deployKeyFile) throw new Error('CODE_DEPLOY_KEY_FILE is required for ssh push URL');
    if (!fs.existsSync(cfg.deployKeyFile)) throw new Error('CODE_DEPLOY_KEY_FILE not found');
  }
}

// ===== Файлы состояния и выключатель =====

function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* best effort */ }
}

function writeFilePrivate(file, data) {
  const dir = path.dirname(file);
  ensurePrivateDir(dir);
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch { /* best effort */ }
  fs.renameSync(tmp, file);
}

function isEnabled(cfg) {
  try {
    return fs.existsSync(cfg.enabledFile);
  } catch {
    return false;
  }
}

function setEnabled(cfg, on) {
  if (on) {
    ensurePrivateDir(cfg.stateDir);
    writeFilePrivate(cfg.enabledFile, `on ${new Date().toISOString()}\n`);
  } else {
    try { fs.rmSync(cfg.enabledFile, { force: true }); } catch { /* ignore */ }
  }
}

function readEnabledAt(cfg) {
  try {
    const raw = fs.readFileSync(cfg.enabledFile, 'utf8');
    const m = String(raw).match(/\d{4}-\d{2}-\d{2}T[^\s]+/);
    if (m) {
      const t = Date.parse(m[0]);
      if (Number.isFinite(t)) return t;
    }
    return fs.statSync(cfg.enabledFile).mtimeMs;
  } catch {
    return null;
  }
}

function emptyState() {
  return { version: 1, tasks: {}, outcomes: {}, handledApprovals: {}, transientRetries: {} };
}

function loadState(cfg) {
  let raw;
  try {
    raw = fs.readFileSync(cfg.stateFile, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return emptyState();
    throw err;
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('merge state file is corrupted');
  }
  if (!parsed.tasks || typeof parsed.tasks !== 'object') parsed.tasks = {};
  if (!parsed.outcomes || typeof parsed.outcomes !== 'object') parsed.outcomes = {};
  if (!parsed.handledApprovals || typeof parsed.handledApprovals !== 'object') parsed.handledApprovals = {};
  if (!parsed.transientRetries || typeof parsed.transientRetries !== 'object') parsed.transientRetries = {};
  return parsed;
}

function saveState(cfg, state) {
  writeFilePrivate(cfg.stateFile, JSON.stringify(state, null, 2) + '\n');
}

function readConfirmations(cfg) {
  try {
    const raw = fs.readFileSync(cfg.confirmFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.confirmations || typeof parsed.confirmations !== 'object') {
      return {};
    }
    return parsed.confirmations;
  } catch (err) {
    if (err && err.code === 'ENOENT') return {};
    // Битый файл подтверждений трактуем fail-closed (подтверждений нет).
    return {};
  }
}

function writeConfirmations(cfg, confirmations) {
  writeFilePrivate(cfg.confirmFile, JSON.stringify({ version: 1, confirmations }, null, 2) + '\n');
}

function isConfirmed(cfg, taskId, sha) {
  const map = readConfirmations(cfg);
  const list = map[taskId];
  if (!Array.isArray(list)) return false;
  const target = String(sha || '').toLowerCase();
  return list.some(s => typeof s === 'string' && s.toLowerCase() === target);
}

function confirmMerge(cfg, taskId, sha) {
  if (!isSafeTaskId(taskId)) throw new Error('недопустимый taskid');
  const s = String(sha || '').trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(s)) throw new Error('нужен полный 40-символьный sha');
  const map = readConfirmations(cfg);
  const list = Array.isArray(map[taskId]) ? map[taskId].slice() : [];
  if (!list.some(x => x.toLowerCase() === s)) list.push(s);
  map[taskId] = list;
  writeConfirmations(cfg, map);
  return { taskId, sha: s };
}

// ===== Защищённые пути =====

function globToRegExp(pattern) {
  let re = '';
  const s = String(pattern);
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '*') {
      if (s[i + 1] === '*') {
        if (s[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else if ('\\^$+?.()|{}[]'.includes(c)) {
      re += '\\' + c;
    } else {
      re += c;
    }
  }
  return new RegExp('^' + re + '$');
}

function isProtectedPath(filePath, patterns = DEFAULT_PROTECTED_PATHS) {
  const p = String(filePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!p) return false;
  const segments = p.split('/');
  // Любой сегмент .git* (включая .github, .gitignore, .git/config) защищён.
  if (segments.some(seg => seg.toLowerCase().startsWith('.git'))) return true;
  for (const pattern of patterns) {
    const pat = String(pattern || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!pat) continue;
    const rx = globToRegExp(pat);
    if (!pat.includes('/')) {
      if (segments.some(seg => rx.test(seg))) return true;
      if (rx.test(p)) return true;
    } else if (rx.test(p)) {
      return true;
    }
  }
  return false;
}

// ===== Вспомогательные проверки =====

function isSafeTaskId(id) {
  if (typeof id !== 'string') return false;
  if (id.length < 1 || id.length > 64) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) return false;
  if (id.includes('..')) return false;
  if (id.endsWith('.')) return false;
  if (id.endsWith('.lock')) return false;
  if (id.includes('@{')) return false;
  return true;
}

function isFullSha(sha) {
  return typeof sha === 'string' && /^[0-9a-fA-F]{40}$/.test(sha);
}

function formatError(err) {
  if (!err) return 'unknown error';
  if (typeof err === 'string') return err;
  return err.message ? String(err.message) : String(err);
}

function snippet(value, max = 300) {
  const s = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max) + '…' : s;
}

function defaultLog(...args) {
  console.log('[hub-merge]', new Date().toISOString(), ...args);
}

// ===== Hub API =====

async function timedFetch(url, options, timeoutMs) {
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: ctrl.signal });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    return { status: res.status, ok: res.ok, json, text };
  } catch (err) {
    const wrapped = new Error(timedOut ? `timeout after ${timeoutMs}ms` : `request failed: ${err.message}`);
    wrapped.timedOut = timedOut;
    throw wrapped;
  } finally {
    clearTimeout(timer);
  }
}

async function hubRequest(cfg, method, pathname, body) {
  const headers = { Accept: 'application/json' };
  if (cfg.hubKey) headers.Authorization = `Bearer ${cfg.hubKey}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return timedFetch(cfg.hubUrl + pathname, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  }, cfg.httpTimeoutMs);
}

async function hubGetMessages(cfg, query) {
  const qs = new URLSearchParams(query).toString();
  const res = await hubRequest(cfg, 'GET', `/messages?${qs}`);
  if (!res.ok) throw new Error(`GET /messages ${res.status}: ${snippet(res.text, 300)}`);
  if (res.json && Array.isArray(res.json.messages)) return res.json.messages;
  if (Array.isArray(res.json)) return res.json;
  return [];
}

async function hubGetThread(cfg, id) {
  const res = await hubRequest(cfg, 'GET', `/thread/${encodeURIComponent(id)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GET /thread/${id} ${res.status}: ${snippet(res.text, 300)}`);
  return res.json && typeof res.json === 'object' ? res.json : null;
}

function findMessageInThread(thread, id) {
  if (!thread || typeof thread !== 'object') return null;
  for (const list of [thread.root_to_node, thread.replies, thread.subtree]) {
    if (!Array.isArray(list)) continue;
    const found = list.find(m => m && m.id === id);
    if (found) return found;
  }
  return null;
}

function outcomeMessageId(key) {
  return 'mrg-' + crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 44);
}

function queueOutcome(cfg, state, key, { parent_id, to, outcome, text, meta = {} }) {
  if (state.outcomes[key]) return state.outcomes[key];
  const rec = {
    key,
    id: outcomeMessageId(key),
    parent_id: parent_id || null,
    to: to || 'all',
    topic: 'merges',
    outcome,
    text,
    meta: {
      stage: 'merge',
      outcome,
      ...meta
    },
    delivered: false,
    createdAt: new Date().toISOString()
  };
  state.outcomes[key] = rec;
  return rec;
}

async function flushOutcomes(cfg, state, log) {
  let changed = false;
  for (const rec of Object.values(state.outcomes)) {
    if (!rec || rec.delivered) continue;
    if (!rec.parent_id) { rec.delivered = true; changed = true; continue; }
    let res;
    try {
      res = await hubRequest(cfg, 'POST', '/messages', {
        id: rec.id,
        parent_id: rec.parent_id,
        topic: rec.topic || 'merges',
        round: 1,
        to: rec.to || 'all',
        kind: 'claim',
        text: rec.text,
        meta: rec.meta
      });
    } catch (err) {
      log(`merge outcome ${rec.key} не опубликован: ${formatError(err)}`);
      continue;
    }
    if (res.ok || res.status === 409 || /duplicate/i.test(res.text || '')) {
      rec.delivered = true;
      rec.deliveredAt = new Date().toISOString();
      changed = true;
    } else {
      log(`merge outcome ${rec.key} отклонён хабом: HTTP ${res.status} ${snippet(res.text, 200)}`);
    }
  }
  return changed;
}

// ===== Git (свой клон в CODE_STATE_DIR, хуки отключены, без force) =====

function shQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

function gitEnvFor(cfg, { withSsh = false } = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(k)) delete env[k];
  }
  for (const k of [
    'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE',
    'GIT_CEILING_DIRECTORIES', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS'
  ]) {
    delete env[k];
  }
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_ASKPASS = '';
  if (withSsh && cfg.deployKeyFile) {
    const key = cfg.deployKeyFile.replace(/\\/g, '/');
    const parts = [
      'ssh', '-i', shQuote(key),
      '-o', 'IdentitiesOnly=yes',
      '-o', 'StrictHostKeyChecking=accept-new'
    ];
    if (cfg.knownHostsFile) {
      parts.push('-o', shQuote('UserKnownHostsFile=' + cfg.knownHostsFile.replace(/\\/g, '/')));
    }
    env.GIT_SSH_COMMAND = parts.join(' ');
  }
  return env;
}

function runGit(cfg, args, { withSsh = false } = {}) {
  const res = spawnSync('git', args, {
    env: gitEnvFor(cfg, { withSsh }),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: cfg.gitTimeoutMs,
    windowsHide: true
  });
  return {
    ok: !res.error && res.status === 0,
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error || null
  };
}

function gitFailureText(res) {
  if (!res) return 'нет результата git';
  if (res.error) return formatError(res.error);
  const s = `${res.stderr || ''} ${res.stdout || ''}`.replace(/\s+/g, ' ').trim();
  return `exit ${res.status}${s ? ': ' + snippet(s, 400) : ''}`;
}

function initRepo(cfg) {
  ensurePrivateDir(cfg.stateDir);
  ensurePrivateDir(cfg.workDir);
  const repoDir = cfg.repoDir;
  const gitDir = path.join(repoDir, '.git');
  if (!fs.existsSync(gitDir)) {
    try { fs.rmSync(repoDir, { recursive: true, force: true }); } catch { /* ignore */ }
    const cloneUrl = cfg.repoUrl || cfg.repoPushUrl;
    const clone = runGit(cfg, [
      '-c', 'core.hooksPath=/dev/null', 'clone', '--quiet', '--no-checkout',
      cloneUrl, repoDir
    ]);
    if (!clone.ok) throw new Error(`git clone merge-клона не удался: ${gitFailureText(clone)}`);
  }
  for (const [key, value] of [
    ['core.hooksPath', '/dev/null'],
    ['core.fsmonitor', 'false'],
    ['commit.gpgsign', 'false'],
    ['core.autocrlf', 'false']
  ]) {
    runGit(cfg, ['-C', repoDir, 'config', key, value]);
  }
  return repoDir;
}

function revParse(cfg, repoDir, ref) {
  const r = runGit(cfg, ['-C', repoDir, 'rev-parse', '--verify', ref]);
  if (!r.ok) return null;
  const sha = r.stdout.trim();
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

function isMissingRemoteRefText(res) {
  const text = `${(res && res.stderr) || ''} ${(res && res.stdout) || ''}`;
  return /couldn't find remote ref|could not find remote ref|no such remote ref/i.test(text);
}

function fetchRemoteRefs(cfg, repoDir, { taskId = null, mergeRef = false } = {}) {
  const url = cfg.repoPushUrl || cfg.repoUrl;
  const masterSpec = '+refs/heads/master:refs/hub-merge/master';
  const specs = [masterSpec];
  if (taskId) specs.push(`+refs/heads/agent/${taskId}:refs/hub-merge/agent/${taskId}`);
  const f = runGit(cfg, [
    '-C', repoDir, '-c', 'core.hooksPath=/dev/null',
    'fetch', '--quiet', '--no-tags', url, ...specs
  ], { withSsh: true });
  if (!f.ok) {
    if (!isMissingRemoteRefText(f)) return { ok: false, error: gitFailureText(f) };
    // Отсутствующая ветка (например, agent/<taskid>) — не сетевая ошибка.
    // Master при этом всё равно нужно получить отдельно.
    const fm = runGit(cfg, [
      '-C', repoDir, '-c', 'core.hooksPath=/dev/null',
      'fetch', '--quiet', '--no-tags', url, masterSpec
    ], { withSsh: true });
    if (!fm.ok) return { ok: false, error: gitFailureText(fm) };
    let mergeSha = null;
    let mergeFetchOk = null;
    if (taskId && mergeRef) {
      const m = runGit(cfg, [
        '-C', repoDir, '-c', 'core.hooksPath=/dev/null',
        'fetch', '--quiet', '--no-tags', url,
        `+refs/heads/merge/${taskId}:refs/hub-merge/merge/${taskId}`
      ], { withSsh: true });
      mergeFetchOk = m.ok || isMissingRemoteRefText(m);
      if (m.ok) mergeSha = revParse(cfg, repoDir, `refs/hub-merge/merge/${taskId}`);
    }
    return {
      ok: true,
      masterSha: revParse(cfg, repoDir, 'refs/hub-merge/master'),
      branchSha: taskId ? revParse(cfg, repoDir, `refs/hub-merge/agent/${taskId}`) : null,
      mergeSha,
      mergeFetchOk
    };
  }
  let mergeSha = null;
  let mergeFetchOk = null;
  if (taskId && mergeRef) {
    const m = runGit(cfg, [
      '-C', repoDir, '-c', 'core.hooksPath=/dev/null',
      'fetch', '--quiet', '--no-tags', url,
      `+refs/heads/merge/${taskId}:refs/hub-merge/merge/${taskId}`
    ], { withSsh: true });
    mergeFetchOk = m.ok || isMissingRemoteRefText(m);
    if (m.ok) mergeSha = revParse(cfg, repoDir, `refs/hub-merge/merge/${taskId}`);
  }
  return {
    ok: true,
    masterSha: revParse(cfg, repoDir, 'refs/hub-merge/master'),
    branchSha: taskId ? revParse(cfg, repoDir, `refs/hub-merge/agent/${taskId}`) : null,
    mergeSha,
    mergeFetchOk
  };
}

function deleteMergeRef(cfg, taskId, repoDir, log) {
  try {
    const dir = repoDir || initRepo(cfg);
    const ref = `refs/heads/merge/${taskId}`;
    const ls = runGit(cfg, [
      '-C', dir, '-c', 'core.hooksPath=/dev/null',
      'ls-remote', cfg.repoPushUrl, ref
    ], { withSsh: true });
    if (!ls.ok) {
      if (log) log(`merge: ls-remote ${ref} не удался: ${gitFailureText(ls)}`);
      return false;
    }
    if (!ls.stdout.trim()) return true;
    const del = runGit(cfg, [
      '-C', dir, '-c', 'core.hooksPath=/dev/null',
      'push', '--no-verify', '--porcelain', cfg.repoPushUrl, `:${ref}`
    ], { withSsh: true });
    if (!del.ok) {
      if (log) log(`merge: не удалось удалить ${ref}: ${gitFailureText(del)}`);
      return false;
    }
    return true;
  } catch (err) {
    if (log) log(`merge: очистка ${taskId} не удалась: ${formatError(err)}`);
    return false;
  }
}

function pushCandidateRef(cfg, taskId, candidateSha, repoDir) {
  const ref = `refs/heads/merge/${taskId}`;
  const ls = runGit(cfg, [
    '-C', repoDir, '-c', 'core.hooksPath=/dev/null',
    'ls-remote', cfg.repoPushUrl, ref
  ], { withSsh: true });
  if (!ls.ok) return { ok: false, reason: `ls-remote ${ref}: ${gitFailureText(ls)}` };
  const line = ls.stdout.trim().split('\n')[0] || '';
  const existing = line ? line.split(/\s+/)[0] : null;
  if (existing === candidateSha) return { ok: true, already: true };
  if (existing && existing !== candidateSha) {
    const del = runGit(cfg, [
      '-C', repoDir, '-c', 'core.hooksPath=/dev/null',
      'push', '--no-verify', '--porcelain', cfg.repoPushUrl, `:${ref}`
    ], { withSsh: true });
    if (!del.ok) return { ok: false, reason: `удаление старого ${ref}: ${gitFailureText(del)}` };
  }
  const push = runGit(cfg, [
    '-C', repoDir, '-c', 'core.hooksPath=/dev/null',
    'push', '--no-verify', '--porcelain', cfg.repoPushUrl, `${candidateSha}:${ref}`
  ], { withSsh: true });
  if (!push.ok) return { ok: false, reason: `git push ${ref}: ${gitFailureText(push)}` };
  return { ok: true };
}

// Собирает кандидата: master + merge --no-ff ветки. Проверяет голову ветки,
// конфликт и защищённые пути по фактическому diff (--no-renames). При push
// публикует refs/heads/merge/<taskid> без force.
function createCandidate(cfg, taskId, approvedCommit, { push = true, log } = {}) {
  let repoDir;
  try {
    repoDir = initRepo(cfg);
    const fetched = fetchRemoteRefs(cfg, repoDir, { taskId });
    if (!fetched.ok) {
      return {
        ok: false,
        code: 'fetch-failed',
        transient: true,
        reason: `не удалось получить master/agent/${taskId}: ${fetched.error}`
      };
    }
    const masterSha = fetched.masterSha;
    const branchSha = fetched.branchSha;
    if (!masterSha) return { ok: false, code: 'master-missing', reason: 'не удалось определить origin/master' };
    if (!branchSha) return { ok: false, code: 'branch-missing', reason: `ветка agent/${taskId} не найдена на origin` };
    if (branchSha.toLowerCase() !== String(approvedCommit).toLowerCase()) {
      return {
        ok: false,
        code: 'branch-mismatch',
        masterSha,
        branchSha,
        reason: `голова agent/${taskId} (${branchSha}) не совпадает с одобренным commit ${approvedCommit}`
      };
    }

    runGit(cfg, ['-C', repoDir, '-c', 'core.hooksPath=/dev/null', 'merge', '--abort']);
    const checkout = runGit(cfg, [
      '-C', repoDir, '-c', 'core.hooksPath=/dev/null',
      'checkout', '--quiet', '--detach', '--force', masterSha
    ]);
    if (!checkout.ok) {
      return { ok: false, code: 'git-error', transient: true, masterSha, branchSha, reason: `checkout master: ${gitFailureText(checkout)}` };
    }
    runGit(cfg, ['-C', repoDir, '-c', 'core.hooksPath=/dev/null', 'reset', '--hard', '--quiet', masterSha]);
    runGit(cfg, ['-C', repoDir, '-c', 'core.hooksPath=/dev/null', 'clean', '-ffdx', '--quiet']);

    const merge = runGit(cfg, [
      '-C', repoDir,
      '-c', 'core.hooksPath=/dev/null',
      '-c', 'commit.gpgsign=false',
      '-c', 'merge.renames=false',
      '-c', 'user.name=hub-merge',
      '-c', 'user.email=hub-merge@users.noreply.github.com',
      'merge', '--no-ff', '--no-edit', '--no-verify',
      '-m', `Merge agent/${taskId} into master`,
      branchSha
    ]);
    if (!merge.ok) {
      runGit(cfg, ['-C', repoDir, '-c', 'core.hooksPath=/dev/null', 'merge', '--abort']);
      return {
        ok: false,
        code: 'conflict',
        masterSha,
        branchSha,
        reason: `конфликт/ошибка слияния: ${gitFailureText(merge)}`
      };
    }
    const candidateSha = revParse(cfg, repoDir, 'HEAD');
    if (!candidateSha) {
      return { ok: false, code: 'git-error', transient: true, masterSha, branchSha, reason: 'не удалось определить sha кандидата' };
    }
    const diff = runGit(cfg, [
      '-C', repoDir, '-c', 'core.hooksPath=/dev/null',
      'diff', '--name-only', '--no-renames', '-z', masterSha, candidateSha
    ]);
    if (!diff.ok) {
      return { ok: false, code: 'git-error', transient: true, masterSha, branchSha, candidateSha, reason: `git diff: ${gitFailureText(diff)}` };
    }
    const changedPaths = diff.stdout.split('\0').filter(Boolean);
    const protectedPaths = changedPaths.filter(p => isProtectedPath(p, cfg.protectedPatterns));
    if (protectedPaths.length && !isConfirmed(cfg, taskId, approvedCommit)) {
      return {
        ok: false,
        code: 'needs_confirm',
        masterSha,
        branchSha,
        candidateSha,
        changedPaths,
        protectedPaths,
        reason: `защищённые пути требуют подтверждения: ${protectedPaths.join(', ')}`
      };
    }
    if (push) {
      const pushed = pushCandidateRef(cfg, taskId, candidateSha, repoDir);
      if (!pushed.ok) {
        return {
          ok: false,
          code: 'push-failed',
          transient: true,
          masterSha,
          branchSha,
          candidateSha,
          changedPaths,
          protectedPaths,
          reason: pushed.reason
        };
      }
    }
    return {
      ok: true,
      masterSha,
      branchSha,
      candidateSha,
      changedPaths,
      protectedPaths,
      repoDir
    };
  } catch (err) {
    return { ok: false, code: 'git-error', transient: true, reason: formatError(err) };
  }
}

// ===== Проверка check-runs и health =====

function evaluateCheckRuns(json, sha) {
  const runs = json && Array.isArray(json.check_runs) ? json.check_runs : [];
  const target = String(sha || '').toLowerCase();
  const matching = runs.filter(r => {
    if (!r || r.name !== 'test') return false;
    const appSlug = r.app && typeof r.app === 'object' ? r.app.slug : null;
    if (appSlug !== 'github-actions') return false;
    if (r.head_sha && String(r.head_sha).toLowerCase() !== target) return false;
    return true;
  });
  if (!matching.length) {
    return { status: 'pending', reason: 'check "test" от github-actions отсутствует' };
  }
  const timeOf = r => {
    const v = Date.parse(r.completed_at || r.started_at || r.startedAt || '');
    return Number.isFinite(v) ? v : 0;
  };
  matching.sort((a, b) => {
    const dt = timeOf(a) - timeOf(b);
    if (dt !== 0) return dt;
    return Number(a.id || 0) - Number(b.id || 0);
  });
  const latest = matching[matching.length - 1];
  if (latest.status !== 'completed') {
    return { status: 'pending', reason: `check "test" в статусе ${latest.status || 'unknown'}` };
  }
  if (latest.conclusion !== 'success') {
    return {
      status: 'fail',
      reason: `check "test" завершён с conclusion=${latest.conclusion || 'null'}`
    };
  }
  return { status: 'pass' };
}

async function fetchCheckRuns(cfg, sha) {
  const parts = String(cfg.githubRepo || '').split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error('MERGE_GITHUB_REPO должен быть owner/repo');
  }
  const url = `${cfg.githubApiUrl}/repos/${encodeURIComponent(parts[0])}/${encodeURIComponent(parts[1])}/commits/${encodeURIComponent(sha)}/check-runs?per_page=100`;
  const res = await timedFetch(url, {
    method: 'GET',
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'embryo-hub-worker'
    }
  }, cfg.httpTimeoutMs);
  if (!res.ok) {
    return { ok: false, status: res.status, error: `GitHub API HTTP ${res.status}: ${snippet(res.text, 200)}` };
  }
  return { ok: true, json: res.json };
}

async function fetchHealth(cfg) {
  try {
    const res = await timedFetch(cfg.healthUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' }
    }, cfg.httpTimeoutMs);
    return { ok: res.ok, status: res.status, json: res.json };
  } catch (err) {
    return { ok: false, status: null, json: null, error: formatError(err) };
  }
}

function isHealthCommitDescendant(cfg, mergeSha, healthCommit) {
  const merge = String(mergeSha || '').toLowerCase();
  const commit = String(healthCommit || '').toLowerCase();
  if (!isFullSha(merge) || !isFullSha(commit)) return false;
  if (merge === commit) return true;
  try {
    const repoDir = initRepo(cfg);
    const fetched = fetchRemoteRefs(cfg, repoDir, {});
    if (!fetched.ok) return false;
    const exists = runGit(cfg, ['-C', repoDir, 'cat-file', '-e', `${commit}^{commit}`]);
    if (!exists.ok) return false;
    return runGit(cfg, ['-C', repoDir, 'merge-base', '--is-ancestor', merge, commit]).ok;
  } catch {
    return false;
  }
}

// ===== Одобрения =====

function prepareCritiques(list) {
  const arr = Array.isArray(list) ? list.slice() : [];
  arr.forEach((m, idx) => {
    if (m && typeof m === 'object') {
      try { Object.defineProperty(m, '_mergeIdx', { value: idx, enumerable: false, configurable: true }); } catch { /* ignore */ }
    }
  });
  arr.sort((a, b) => {
    const ta = Date.parse(a && a.created_at ? a.created_at : '');
    const tb = Date.parse(b && b.created_at ? b.created_at : '');
    const na = Number.isFinite(ta) ? ta : 0;
    const nb = Number.isFinite(tb) ? tb : 0;
    if (na !== nb) return na - nb;
    return (a._mergeIdx || 0) - (b._mergeIdx || 0);
  });
  arr.forEach((m, idx) => {
    try { Object.defineProperty(m, '_mergeOrder', { value: idx, enumerable: false, configurable: true }); } catch { /* ignore */ }
  });
  return arr;
}

function validReviewer(cfg, msg) {
  if (!msg || typeof msg !== 'object') return false;
  const meta = msg.meta && typeof msg.meta === 'object' && !Array.isArray(msg.meta) ? msg.meta : null;
  if (!meta) return false;
  const auth = meta.authenticated_as;
  if (typeof auth !== 'string' || !auth) return false;
  if (!Array.isArray(cfg.reviewers) || !cfg.reviewers.includes(auth)) return false;
  if (msg.from !== auth) return false;
  if (auth === cfg.agent || msg.from === cfg.agent) return false;
  return true;
}

function isApproveMsg(cfg, msg) {
  if (!msg || msg.kind !== 'critique') return false;
  const meta = msg.meta && typeof msg.meta === 'object' ? msg.meta : {};
  return meta.verdict === 'approve';
}

function isRejectMsg(msg) {
  if (!msg || msg.kind !== 'critique') return false;
  const meta = msg.meta && typeof msg.meta === 'object' ? msg.meta : {};
  return meta.verdict === 'reject';
}

function isLaterCritique(msg, approvalInfo, critiques) {
  const tMsg = Date.parse(msg && msg.created_at ? msg.created_at : '');
  const tApp = Date.parse(approvalInfo.approvalCreatedAt || '');
  if (Number.isFinite(tMsg) && Number.isFinite(tApp) && tMsg !== tApp) return tMsg > tApp;
  const appIdx = approvalInfo.approvalOrder;
  if (Number.isFinite(appIdx) && Number.isFinite(msg._mergeOrder)) return msg._mergeOrder > appIdx;
  return false;
}

function findLaterReject(cfg, critiques, approvalInfo) {
  for (const m of critiques) {
    if (!isRejectMsg(m)) continue;
    if (!validReviewer(cfg, m)) continue;
    if (m.parent_id !== approvalInfo.resultId) continue;
    if (m.id === approvalInfo.approvalId) continue;
    if (isLaterCritique(m, approvalInfo, critiques)) return m;
  }
  return null;
}

function isPreMergePhase(phase) {
  return phase === 'waiting_confirm' || phase === 'awaiting_checks' || phase === 'ready_merge' || phase === 'merging';
}

// ===== Операции состояния =====

function queueRejectedOutcome(cfg, state, task, { key, reason, outcome = 'rejected', log, nowIso }) {
  queueOutcome(cfg, state, key, {
    parent_id: task.approvalId,
    to: task.approvalFrom,
    outcome,
    text: `Слияние задачи ${task.taskId} отклонено: ${reason}`,
    meta: {
      task_id: task.taskId,
      approval_id: task.approvalId,
      commit: task.commit || null,
      candidate: task.candidateSha || null,
      reason,
      timestamp: nowIso
    }
  });
}

function rejectTask(cfg, state, taskId, { key, reason, outcome = 'rejected', log, nowIso, cleanup = true }) {
  const task = state.tasks[taskId];
  if (!task) return;
  task.phase = 'rejected';
  task.reason = reason;
  task.finishedAt = nowIso;
  queueRejectedOutcome(cfg, state, task, { key: key || `rejected:${task.approvalId}`, reason, outcome, log, nowIso });
  const handled = state.handledApprovals[task.approvalId];
  if (handled) {
    handled.decision = outcome;
    handled.reason = reason;
    handled.finishedAt = nowIso;
  }
  if (cleanup && task.mergeRefPushed) {
    try {
      const repoDir = initRepo(cfg);
      deleteMergeRef(cfg, taskId, repoDir, log);
    } catch (err) {
      if (log) log(`merge: очистка ветки ${taskId} не удалась: ${formatError(err)}`);
    }
  }
  task.mergeRefPushed = false;
}

function enterDeploying(cfg, state, task, { nowMs, log, repoDir }) {
  const mergedAt = task.mergedAt || task.mergeAttemptAt || nowMs;
  task.phase = 'deploying';
  task.mergeSha = task.candidateSha;
  task.mergedAt = mergedAt;
  task.nextHealthAt = task.nextHealthAt || mergedAt;
  task.deployDeadlineAt = task.deployDeadlineAt || (mergedAt + cfg.deployTimeoutMs);
  task.healthFailCount = 0;
  task.healthFailFirstAt = null;
  task.healthFailLastAt = null;
  task.lastHealthAt = null;
  task.pushRetries = 0;
  task.mergeRefPushed = false;
  queueOutcome(cfg, state, `merged:${task.approvalId}:${task.candidateSha}`, {
    parent_id: task.approvalId,
    to: task.approvalFrom,
    outcome: 'merged',
    text: `Задача ${task.taskId} слита в master: ${task.candidateSha} (одобрение ${task.approvalId}, тесты пройдены).`,
    meta: {
      task_id: task.taskId,
      approval_id: task.approvalId,
      branch: task.branch,
      merge_sha: task.candidateSha,
      commit: task.commit,
      rebuilt: task.rebuilds || 0
    }
  });
  if (repoDir) {
    deleteMergeRef(cfg, task.taskId, repoDir, log);
  } else {
    try {
      deleteMergeRef(cfg, task.taskId, null, log);
    } catch (err) {
      if (log) log(`merge: очистка merge-ветки ${task.taskId}: ${formatError(err)}`);
    }
  }
}

function rebuildAfterMasterMoved(cfg, state, taskId, { nowMs, log, nowIso }) {
  const task = state.tasks[taskId];
  if (!task) return { transitioned: false };
  if ((task.rebuilds || 0) >= cfg.maxRebuilds) {
    rejectTask(cfg, state, taskId, {
      key: `rejected:${task.approvalId}:rebuilds`,
      reason: `master ушёл, исчерпан лимит пересборок кандидата (${cfg.maxRebuilds})`,
      log,
      nowIso
    });
    return { transitioned: true };
  }
  try {
    const repoDir = initRepo(cfg);
    deleteMergeRef(cfg, taskId, repoDir, log);
  } catch (err) {
    if (log) log(`merge: не удалось очистить старую merge-ветку ${taskId}: ${formatError(err)}`);
  }
  const c = createCandidate(cfg, taskId, task.commit, { push: true, log });
  if (!c.ok) {
    if (c.transient) {
      const n = (task.candidateRetries || 0) + 1;
      task.candidateRetries = n;
      if (n > MAX_TRANSIENT_RETRIES) {
        rejectTask(cfg, state, taskId, {
          key: `rejected:${task.approvalId}`,
          reason: `после ухода master пересборка кандидата не удалась после ${n} попыток: ${c.reason}`,
          log,
          nowIso
        });
        return { transitioned: true };
      }
      log(`merge: временная ошибка пересборки ${taskId} (${n}/${MAX_TRANSIENT_RETRIES}): ${c.reason}`);
      return { transitioned: false, retry: true };
    }
    if (c.code === 'needs_confirm') {
      task.rebuilds = (task.rebuilds || 0) + 1;
      task.phase = 'waiting_confirm';
      task.protectedPaths = c.protectedPaths || [];
      task.masterSha = c.masterSha || task.masterSha;
      task.branchSha = c.branchSha || task.branchSha;
      task.candidateSha = c.candidateSha || task.candidateSha;
      task.mergeRefPushed = false;
      queueOutcome(cfg, state, `waiting:${task.approvalId}`, {
        parent_id: task.approvalId,
        to: task.approvalFrom,
        outcome: 'awaiting-confirm',
        text: `Задача ${task.taskId}: изменения затрагивают защищённые пути (${(c.protectedPaths || []).join(', ')}). Нужно подтверждение человека на машине: node scripts/hub-merge.js --confirm ${task.taskId} ${task.commit}`,
        meta: {
          task_id: task.taskId,
          approval_id: task.approvalId,
          commit: task.commit,
          protected_paths: c.protectedPaths || []
        }
      });
      return { transitioned: true, continue: false };
    }
    rejectTask(cfg, state, taskId, {
      key: `rejected:${task.approvalId}`,
      reason: `после ухода master пересборка кандидата не удалась: ${c.reason}`,
      log,
      nowIso
    });
    return { transitioned: true };
  }
  task.rebuilds = (task.rebuilds || 0) + 1;
  task.masterSha = c.masterSha;
  task.branchSha = c.branchSha;
  task.candidateSha = c.candidateSha;
  task.protectedPaths = c.protectedPaths || [];
  task.phase = 'awaiting_checks';
  task.mergeRefPushed = true;
  task.candidateRetries = 0;
  task.fetchRetries = 0;
  task.pushRetries = 0;
  task.checkRetries = 0;
  task.checksStartedAt = nowMs;
  task.lastCheckAt = null;
  task.nextCheckAt = nowMs;
  task.checksDeadlineAt = nowMs + cfg.checkTimeoutMs;
  task.checksPassedAt = null;
  task.mergeAttemptAt = null;
  return { transitioned: true, continue: true };
}

function hasActiveDeployment(state, exceptTaskId = null) {
  for (const [id, task] of Object.entries((state && state.tasks) || {})) {
    if (id === exceptTaskId || !task) continue;
    if (task.phase === 'deploying' || task.phase === 'rolling_back') return true;
  }
  return false;
}

async function advanceMergeMaster(cfg, state, taskId, { nowMs, log, nowIso }) {
  const task = state.tasks[taskId];
  if (!task) return { transitioned: false };
  if (hasActiveDeployment(state, taskId)) {
    if (log) log(`merge: ${taskId} ждёт завершения деплоя/отката другой задачи`);
    return { transitioned: false, waiting: true };
  }
  const repoDir = initRepo(cfg);
  const fetched = fetchRemoteRefs(cfg, repoDir, { taskId, mergeRef: true });
  if (!fetched.ok || !fetched.masterSha || fetched.mergeFetchOk === false) {
    const n = (task.fetchRetries || 0) + 1;
    task.fetchRetries = n;
    const why = fetched.error || (fetched.mergeFetchOk === false ? `не удалось получить refs/heads/merge/${taskId}` : 'нет master');
    if (log) log(`merge: fetch перед слиянием ${taskId} не удался (${n}/${MAX_TRANSIENT_RETRIES}): ${why}`);
    if (n > MAX_TRANSIENT_RETRIES) {
      rejectTask(cfg, state, taskId, {
        key: `rejected:${task.approvalId}`,
        reason: `fetch перед слиянием не удался после ${n} попыток: ${why}`,
        log,
        nowIso
      });
      return { transitioned: true };
    }
    return { transitioned: false, retry: true };
  }
  task.fetchRetries = 0;
  const currentMaster = fetched.masterSha;
  const remoteMerge = fetched.mergeSha;
  const candidateSha = task.candidateSha;
  const contains = candidate => {
    if (!candidate) return false;
    if (candidate === currentMaster) return true;
    const r = runGit(cfg, ['-C', repoDir, 'merge-base', '--is-ancestor', candidate, currentMaster]);
    return r.ok;
  };

  if (contains(candidateSha)) {
    task.masterSha = currentMaster === candidateSha ? candidateSha : task.masterSha;
    enterDeploying(cfg, state, task, { nowMs, log, repoDir });
    return { transitioned: true };
  }

  if (currentMaster !== task.masterSha) {
    return rebuildAfterMasterMoved(cfg, state, taskId, { nowMs, log, nowIso });
  }

  if (remoteMerge !== candidateSha) {
    rejectTask(cfg, state, taskId, {
      key: `rejected:${task.approvalId}`,
      reason: `refs/heads/merge/${taskId} (${remoteMerge || 'отсутствует'}) не совпадает с проверенным кандидатом ${candidateSha}`,
      log,
      nowIso
    });
    return { transitioned: true };
  }

  // Выключатель проверяется перед КАЖДЫМ push в master.
  if (!isEnabled(cfg)) {
    if (log) log(`merge: автослияние выключено перед push в master для ${taskId}`);
    return { transitioned: false, disabled: true };
  }

  // Фиксируем намерение до side effect: после перезапуска увидим состояние
  // merging и проверим, попал ли кандидат в master.
  task.phase = 'merging';
  task.mergeAttemptAt = nowMs;
  saveState(cfg, state);

  const push = runGit(cfg, [
    '-C', repoDir, '-c', 'core.hooksPath=/dev/null',
    'push', '--no-verify', '--porcelain',
    cfg.repoPushUrl, `${candidateSha}:refs/heads/master`
  ], { withSsh: true });

  if (push.ok) {
    enterDeploying(cfg, state, task, { nowMs, log, repoDir });
    return { transitioned: true };
  }

  // Push отклонён: выясняем, ушёл ли master, или кандидат уже успел попасть.
  const after = fetchRemoteRefs(cfg, repoDir, { taskId, mergeRef: true });
  const masterAfter = after.ok ? after.masterSha : null;
  if (masterAfter && contains(candidateSha)) {
    enterDeploying(cfg, state, task, { nowMs, log, repoDir });
    return { transitioned: true };
  }
  if (masterAfter && masterAfter !== task.masterSha) {
    return rebuildAfterMasterMoved(cfg, state, taskId, { nowMs, log, nowIso });
  }
  const n = (task.pushRetries || 0) + 1;
  task.pushRetries = n;
  const why = gitFailureText(push);
  if (n > MAX_TRANSIENT_RETRIES) {
    rejectTask(cfg, state, taskId, {
      key: `rejected:${task.approvalId}`,
      reason: `git push в master не удался после ${n} попыток: ${why}`,
      log,
      nowIso
    });
    return { transitioned: true };
  }
  if (log) log(`merge: git push в master не удался (${n}/${MAX_TRANSIENT_RETRIES}), повторим: ${why}`);
  task.phase = 'ready_merge';
  task.mergeAttemptAt = null;
  return { transitioned: false, retry: true };
}

function pushRollbackCommit(cfg, state, taskId, { nowMs, log, nowIso, repoDir }) {
  const task = state.tasks[taskId];
  if (!task || !task.revertSha) return { done: false };
  const dir = repoDir || initRepo(cfg);
  const push = runGit(cfg, [
    '-C', dir, '-c', 'core.hooksPath=/dev/null',
    'push', '--no-verify', '--porcelain',
    cfg.repoPushUrl, `${task.revertSha}:refs/heads/master`
  ], { withSsh: true });
  if (push.ok) {
    task.phase = 'done';
    task.rolledBack = true;
    task.finishedAt = nowIso;
    task.revertPushedAt = nowMs;
    queueOutcome(cfg, state, `rolled_back:${task.approvalId}:${task.mergeSha}`, {
      parent_id: task.approvalId,
      to: task.approvalFrom,
      outcome: 'rolled-back',
      text: `Деплой ${task.mergeSha} не подтверждён; выполнен revert ${task.revertSha}, автослияние выключено.`,
      meta: {
        task_id: task.taskId,
        approval_id: task.approvalId,
        merge_sha: task.mergeSha,
        revert_sha: task.revertSha
      }
    });
    return { done: true };
  }
  const after = fetchRemoteRefs(cfg, dir, { taskId, mergeRef: false });
  const masterAfter = after.ok ? after.masterSha : null;
  const containsRevert = () => {
    if (!masterAfter) return false;
    if (masterAfter === task.revertSha) return true;
    return runGit(cfg, ['-C', dir, 'merge-base', '--is-ancestor', task.revertSha, masterAfter]).ok;
  };
  if (containsRevert()) {
    task.phase = 'done';
    task.rolledBack = true;
    task.finishedAt = nowIso;
    queueOutcome(cfg, state, `rolled_back:${task.approvalId}:${task.mergeSha}`, {
      parent_id: task.approvalId,
      to: task.approvalFrom,
      outcome: 'rolled-back',
      text: `Деплой ${task.mergeSha} не подтверждён; выполнен revert ${task.revertSha}, автослияние выключено.`,
      meta: {
        task_id: task.taskId,
        approval_id: task.approvalId,
        merge_sha: task.mergeSha,
        revert_sha: task.revertSha
      }
    });
    return { done: true };
  }
  if (masterAfter && masterAfter !== task.mergeSha) {
    task.phase = 'done';
    task.rolledBack = false;
    task.rollbackSkipped = true;
    task.finishedAt = nowIso;
    queueOutcome(cfg, state, `rollback_skipped:${task.approvalId}:${task.mergeSha}`, {
      parent_id: task.approvalId,
      to: task.approvalFrom,
      outcome: 'rollback-skipped',
      text: `Деплой ${task.mergeSha} не подтверждён, но master ушёл дальше (${masterAfter}); revert не выполнялся, автослияние выключено.`,
      meta: {
        task_id: task.taskId,
        approval_id: task.approvalId,
        merge_sha: task.mergeSha,
        master_sha: masterAfter
      }
    });
    return { done: true };
  }
  task.revertAttempts = (task.revertAttempts || 0) + 1;
  if (task.revertAttempts > 3) {
    task.phase = 'done';
    task.rollbackFailed = true;
    task.finishedAt = nowIso;
    queueOutcome(cfg, state, `rollback_failed:${task.approvalId}:${task.mergeSha}`, {
      parent_id: task.approvalId,
      to: task.approvalFrom,
      outcome: 'rollback-failed',
      text: `Деплой ${task.mergeSha} не подтверждён; revert ${task.revertSha} не удалось отправить (${gitFailureText(push)}), автослияние выключено.`,
      meta: {
        task_id: task.taskId,
        approval_id: task.approvalId,
        merge_sha: task.mergeSha,
        revert_sha: task.revertSha
      }
    });
    return { done: true };
  }
  if (log) log(`merge: push revert ${task.revertSha} не удался (${gitFailureText(push)}); повторим позже`);
  return { done: false, retry: true };
}

function failDeployAndRollback(cfg, state, taskId, { nowMs, log, nowIso, reason }) {
  const task = state.tasks[taskId];
  if (!task) return;
  // Автослияние выключается при любом провале деплоя (до revert).
  setEnabled(cfg, false);
  task.autoMergeDisabled = true;
  const repoDir = initRepo(cfg);
  const fetched = fetchRemoteRefs(cfg, repoDir, { taskId, mergeRef: false });
  if (!fetched.ok || !fetched.masterSha) {
    if (log) log(`merge: не удалось прочитать master для отката ${taskId}: ${fetched.error || 'нет master'}`);
    task.phase = 'rolling_back';
    task.rollbackReason = reason;
    return;
  }
  const currentMaster = fetched.masterSha;
  if (currentMaster !== task.mergeSha) {
    task.phase = 'done';
    task.rollbackSkipped = true;
    task.finishedAt = nowIso;
    queueOutcome(cfg, state, `rollback_skipped:${task.approvalId}:${task.mergeSha}`, {
      parent_id: task.approvalId,
      to: task.approvalFrom,
      outcome: 'rollback-skipped',
      text: `Деплой ${task.mergeSha} не подтверждён (${reason}), но master ушёл дальше (${currentMaster}); revert не выполнялся, автослияние выключено.`,
      meta: {
        task_id: task.taskId,
        approval_id: task.approvalId,
        merge_sha: task.mergeSha,
        master_sha: currentMaster
      }
    });
    return;
  }

  // Один revert-коммит поверх merge-коммита; без force.
  const checkout = runGit(cfg, [
    '-C', repoDir, '-c', 'core.hooksPath=/dev/null',
    'checkout', '--quiet', '--detach', '--force', task.mergeSha
  ]);
  if (!checkout.ok) {
    task.phase = 'done';
    task.rollbackFailed = true;
    task.finishedAt = nowIso;
    queueOutcome(cfg, state, `rollback_failed:${task.approvalId}:${task.mergeSha}`, {
      parent_id: task.approvalId,
      to: task.approvalFrom,
      outcome: 'rollback-failed',
      text: `Деплой ${task.mergeSha} не подтверждён; не удалось подготовить revert: ${gitFailureText(checkout)}, автослияние выключено.`,
      meta: { task_id: task.taskId, approval_id: task.approvalId, merge_sha: task.mergeSha }
    });
    return;
  }
  runGit(cfg, ['-C', repoDir, '-c', 'core.hooksPath=/dev/null', 'reset', '--hard', '--quiet', task.mergeSha]);
  runGit(cfg, ['-C', repoDir, '-c', 'core.hooksPath=/dev/null', 'revert', '--abort']);

  const revert = runGit(cfg, [
    '-C', repoDir,
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'commit.gpgsign=false',
    '-c', 'user.name=hub-merge',
    '-c', 'user.email=hub-merge@users.noreply.github.com',
    'revert', '-m', '1', '--no-edit', task.mergeSha
  ]);
  if (!revert.ok) {
    runGit(cfg, ['-C', repoDir, '-c', 'core.hooksPath=/dev/null', 'revert', '--abort']);
    task.phase = 'done';
    task.rollbackFailed = true;
    task.finishedAt = nowIso;
    queueOutcome(cfg, state, `rollback_failed:${task.approvalId}:${task.mergeSha}`, {
      parent_id: task.approvalId,
      to: task.approvalFrom,
      outcome: 'rollback-failed',
      text: `Деплой ${task.mergeSha} не подтверждён; git revert не удался: ${gitFailureText(revert)}, автослияние выключено.`,
      meta: { task_id: task.taskId, approval_id: task.approvalId, merge_sha: task.mergeSha }
    });
    return;
  }
  const revertSha = revParse(cfg, repoDir, 'HEAD');
  if (!revertSha) {
    task.phase = 'done';
    task.rollbackFailed = true;
    task.finishedAt = nowIso;
    queueOutcome(cfg, state, `rollback_failed:${task.approvalId}:${task.mergeSha}`, {
      parent_id: task.approvalId,
      to: task.approvalFrom,
      outcome: 'rollback-failed',
      text: `Деплой ${task.mergeSha} не подтверждён; не удалось определить sha revert-коммита, автослияние выключено.`,
      meta: { task_id: task.taskId, approval_id: task.approvalId, merge_sha: task.mergeSha }
    });
    return;
  }
  task.phase = 'rolling_back';
  task.revertSha = revertSha;
  task.revertCreatedAt = nowMs;
  task.rollbackReason = reason;
  task.revertAttempts = 0;
  // Сохраняем ДО push: перезапуск не создаст второй revert-коммит.
  saveState(cfg, state);
  pushRollbackCommit(cfg, state, taskId, { nowMs, log, nowIso, repoDir });
}

function resumeRollback(cfg, state, taskId, { nowMs, log, nowIso }) {
  const task = state.tasks[taskId];
  if (!task || !task.revertSha) return;
  let repoDir;
  try {
    repoDir = initRepo(cfg);
  } catch (err) {
    if (log) log(`merge: init repo для отката ${taskId} не удался: ${formatError(err)}`);
    return;
  }
  const fetched = fetchRemoteRefs(cfg, repoDir, { taskId, mergeRef: false });
  if (!fetched.ok || !fetched.masterSha) return;
  const currentMaster = fetched.masterSha;
  const isAncestor = (a, b) => a === b || runGit(cfg, ['-C', repoDir, 'merge-base', '--is-ancestor', a, b]).ok;
  if (isAncestor(task.revertSha, currentMaster)) {
    task.phase = 'done';
    task.rolledBack = true;
    task.finishedAt = nowIso;
    queueOutcome(cfg, state, `rolled_back:${task.approvalId}:${task.mergeSha}`, {
      parent_id: task.approvalId,
      to: task.approvalFrom,
      outcome: 'rolled-back',
      text: `Деплой ${task.mergeSha} не подтверждён; выполнен revert ${task.revertSha}, автослияние выключено.`,
      meta: {
        task_id: task.taskId,
        approval_id: task.approvalId,
        merge_sha: task.mergeSha,
        revert_sha: task.revertSha
      }
    });
    return;
  }
  if (currentMaster !== task.mergeSha) {
    task.phase = 'done';
    task.rollbackSkipped = true;
    task.finishedAt = nowIso;
    queueOutcome(cfg, state, `rollback_skipped:${task.approvalId}:${task.mergeSha}`, {
      parent_id: task.approvalId,
      to: task.approvalFrom,
      outcome: 'rollback-skipped',
      text: `Деплой ${task.mergeSha} не подтверждён, но master ушёл дальше (${currentMaster}); revert не выполнялся, автослияние выключено.`,
      meta: {
        task_id: task.taskId,
        approval_id: task.approvalId,
        merge_sha: task.mergeSha,
        master_sha: currentMaster
      }
    });
    return;
  }
  pushRollbackCommit(cfg, state, taskId, { nowMs, log, nowIso, repoDir });
}

async function advanceDeploy(cfg, state, taskId, { nowMs, nowIso, log }) {
  const task = state.tasks[taskId];
  if (!task || task.phase !== 'deploying') return;
  const prevPollAt = typeof task.lastHealthAt === 'number' ? task.lastHealthAt : null;
  const deployDeadlineAt = Number(task.deployDeadlineAt || 0);
  const deadlinePollDue = nowMs >= deployDeadlineAt && (prevPollAt === null || prevPollAt < deployDeadlineAt);
  if (nowMs < (task.nextHealthAt || 0) && !deadlinePollDue) return;
  // Сохраняем расписание опроса до сетевого вызова.
  task.lastHealthAt = nowMs;
  task.nextHealthAt = nowMs + cfg.healthIntervalMs;
  saveState(cfg, state);
  const h = await fetchHealth(cfg);
  const commit = h.json && typeof h.json.commit === 'string' ? h.json.commit.toLowerCase() : null;
  const mergeSha = String(task.mergeSha || '').toLowerCase();
  let healthy = false;
  if (h.ok && h.json && h.json.ok === true && commit) {
    if (commit === mergeSha) {
      healthy = true;
    } else if (isFullSha(commit) && isHealthCommitDescendant(cfg, mergeSha, commit)) {
      healthy = true;
    }
  }
  if (healthy) {
    task.phase = 'done';
    task.deployed = true;
    task.finishedAt = nowIso;
    task.deployedAt = nowMs;
    task.deployedCommit = commit;
    task.healthFailCount = 0;
    task.healthFailFirstAt = null;
    task.healthFailLastAt = null;
    return;
  }
  task.lastHealthError = h.ok
    ? `ok=${h.json && h.json.ok}, commit=${h.json && h.json.commit}`
    : (h.error || `HTTP ${h.status}`);
  task.lastHealthErrorAt = nowIso;

  if (prevPollAt !== null && nowMs - prevPollAt > WORKER_PAUSE_MS) {
    task.healthFailCount = 0;
    task.healthFailFirstAt = null;
    task.healthFailLastAt = null;
  }
  if (!task.healthFailCount) {
    task.healthFailCount = 1;
    task.healthFailFirstAt = nowMs;
  } else {
    task.healthFailCount += 1;
  }
  task.healthFailLastAt = nowMs;

  const failedPolls = task.healthFailCount || 0;
  const firstAt = task.healthFailFirstAt;
  const lastAt = task.healthFailLastAt;
  const spanMs = (typeof firstAt === 'number' && typeof lastAt === 'number') ? (lastAt - firstAt) : 0;
  if (failedPolls >= DEPLOY_FAILURE_MIN_POLLS && spanMs >= DEPLOY_FAILURE_MIN_SPAN_MS) {
    failDeployAndRollback(cfg, state, taskId, {
      nowMs,
      nowIso,
      log,
      reason: `health не подтвердил commit=${task.mergeSha}: ${failedPolls} неудачных опросов за ${spanMs} мс`
    });
  }
}

// ===== Приём одобрений =====

async function admitApproval(cfg, state, approval, critiques, { nowMs, nowIso, log }) {
  const retryKey = `approval:${approval.id}`;
  const clearTransient = () => {
    if (state.transientRetries) delete state.transientRetries[retryKey];
  };
  const rejectApproval = (reason, decision = 'rejected') => {
    clearTransient();
    state.handledApprovals[approval.id] = {
      taskId: null,
      approvalId: approval.id,
      decision,
      reason,
      at: nowIso
    };
    queueOutcome(cfg, state, `rejected:${approval.id}`, {
      parent_id: approval.id,
      to: approval.from || 'all',
      outcome: 'rejected',
      text: `Одобрение ${approval.id} отклонено: ${reason}`,
      meta: {
        approval_id: approval.id,
        result_id: approval.parent_id || null,
        commit: approval.meta && approval.meta.commit ? String(approval.meta.commit).toLowerCase() : null,
        reason
      }
    });
    return { accepted: false, taskId: null, reason };
  };
  const transientFailure = (what, reason) => {
    const n = Number((state.transientRetries && state.transientRetries[retryKey]) || 0) + 1;
    if (!state.transientRetries) state.transientRetries = {};
    state.transientRetries[retryKey] = n;
    if (n > MAX_TRANSIENT_RETRIES) {
      return rejectApproval(`${what} после ${n} попыток: ${reason}`);
    }
    log(`merge: временная ошибка для одобрения ${approval.id} (${n}/${MAX_TRANSIENT_RETRIES}): ${reason}`);
    return { accepted: false, retry: true, transient: true, reason };
  };

  if (!validReviewer(cfg, approval)) {
    return rejectApproval('ревьюер не входит в MERGE_REVIEWERS, meta.authenticated_as не равен from или совпадает с воркером');
  }
  const meta = approval.meta;
  const approvalSha = typeof meta.commit === 'string' ? meta.commit.trim() : '';
  if (!isFullSha(approvalSha)) {
    return rejectApproval('meta.commit должен быть полным 40-символьным sha');
  }
  const commitLower = approvalSha.toLowerCase();
  if (typeof approval.parent_id !== 'string' || !approval.parent_id) {
    return rejectApproval('parent_id должен указывать на результат res- задачи code');
  }

  const laterReject = findLaterReject(cfg, critiques, {
    approvalId: approval.id,
    resultId: approval.parent_id,
    approvalCreatedAt: approval.created_at,
    approvalOrder: approval._mergeOrder
  });
  if (laterReject) {
    return rejectApproval(`одобрение отменено более поздним reject ревьюера (${laterReject.id})`, 'cancelled');
  }

  let thread;
  try {
    thread = await hubGetThread(cfg, approval.parent_id);
  } catch (err) {
    log(`merge: не удалось получить результат ${approval.parent_id}: ${formatError(err)}`);
    return transientFailure(`не удалось получить результат ${approval.parent_id}`, formatError(err));
  }
  if (!thread) return rejectApproval(`результат ${approval.parent_id} не найден`);
  const result = findMessageInThread(thread, approval.parent_id);
  if (!result) return rejectApproval(`сообщение результата ${approval.parent_id} не найдено в треде`);
  if (result.from !== cfg.agent || result.kind !== 'claim') {
    return rejectApproval('parent_id указывает не на claim-результат этого воркера');
  }
  const resMeta = result.meta && typeof result.meta === 'object' && !Array.isArray(result.meta) ? result.meta : null;
  if (!resMeta || resMeta.stage !== 'result' || resMeta.outcome !== 'ok') {
    return rejectApproval('результат не является успешным результатом задачи');
  }
  const taskId = result.parent_id;
  if (!isSafeTaskId(taskId)) {
    return rejectApproval(`недопустимый taskid результата: ${JSON.stringify(taskId)}`);
  }
  const expectedBranch = `agent/${taskId}`;
  if (resMeta.branch !== expectedBranch) {
    return rejectApproval(`результат не относится к ветке ${expectedBranch}`);
  }
  if (!isFullSha(resMeta.commit)) {
    return rejectApproval('в результате нет полного 40-символьного meta.commit');
  }
  if (String(resMeta.commit).toLowerCase() !== commitLower) {
    return rejectApproval(`meta.commit одобрения (${commitLower}) не совпадает с meta.commit результата (${resMeta.commit})`);
  }

  const existing = state.tasks[taskId];
  if (existing) {
    if (existing.approvalId === approval.id) {
      state.handledApprovals[approval.id] = { taskId, approvalId: approval.id, decision: existing.phase, at: nowIso };
      return { accepted: false, taskId, duplicate: true };
    }
    if (existing.phase !== 'rejected') {
      return rejectApproval(`задача ${taskId} уже обрабатывается/завершена (фаза ${existing.phase})`);
    }
    const newer = isLaterCritique(
      { created_at: approval.created_at, _mergeOrder: approval._mergeOrder },
      { approvalCreatedAt: existing.approvalCreatedAt, approvalOrder: existing.approvalOrder },
      critiques
    );
    if (!newer) {
      return rejectApproval(`повторное/устаревшее одобрение для отклонённой задачи ${taskId}`);
    }
  }

  const cand = createCandidate(cfg, taskId, commitLower, { push: true, log });
  if (!cand.ok) {
    if (cand.transient) {
      return transientFailure('не удалось подготовить кандидата', cand.reason);
    }
    if (cand.code === 'needs_confirm') {
      clearTransient();
      const task = {
        taskId,
        approvalId: approval.id,
        approvalFrom: approval.from || 'all',
        approvalCreatedAt: approval.created_at || null,
        approvalOrder: approval._mergeOrder,
        resultId: approval.parent_id,
        branch: expectedBranch,
        commit: commitLower,
        phase: 'waiting_confirm',
        protectedPaths: cand.protectedPaths || [],
        masterSha: cand.masterSha || null,
        branchSha: cand.branchSha || null,
        candidateSha: cand.candidateSha || null,
        mergeRefPushed: false,
        rebuilds: 0,
        candidateRetries: 0,
        createdAt: nowIso
      };
      state.tasks[taskId] = task;
      state.handledApprovals[approval.id] = {
        taskId,
        approvalId: approval.id,
        decision: 'waiting_confirm',
        reason: cand.reason,
        at: nowIso
      };
      queueOutcome(cfg, state, `waiting:${approval.id}`, {
        parent_id: approval.id,
        to: approval.from || 'all',
        outcome: 'awaiting-confirm',
        text: `Задача ${taskId}: изменения затрагивают защищённые пути (${(cand.protectedPaths || []).join(', ')}). Нужно подтверждение человека на машине: node scripts/hub-merge.js --confirm ${taskId} ${commitLower}`,
        meta: {
          task_id: taskId,
          approval_id: approval.id,
          commit: commitLower,
          protected_paths: cand.protectedPaths || []
        }
      });
      return { accepted: true, taskId, waitingConfirm: true };
    }
    rejectApproval(`кандидат отклонён: ${cand.reason}`);
    state.handledApprovals[approval.id].taskId = taskId;
    return { accepted: false, taskId, reason: cand.reason };
  }

  clearTransient();
  const task = {
    taskId,
    approvalId: approval.id,
    approvalFrom: approval.from || 'all',
    approvalCreatedAt: approval.created_at || null,
    approvalOrder: approval._mergeOrder,
    resultId: approval.parent_id,
    branch: expectedBranch,
    commit: commitLower,
    phase: 'awaiting_checks',
    masterSha: cand.masterSha,
    branchSha: cand.branchSha,
    candidateSha: cand.candidateSha,
    protectedPaths: cand.protectedPaths || [],
    mergeRefPushed: true,
    rebuilds: 0,
    candidateRetries: 0,
    checkRetries: 0,
    fetchRetries: 0,
    pushRetries: 0,
    checksStartedAt: nowMs,
    lastCheckAt: null,
    nextCheckAt: nowMs,
    checksDeadlineAt: nowMs + cfg.checkTimeoutMs,
    createdAt: nowIso
  };
  state.tasks[taskId] = task;
  state.handledApprovals[approval.id] = {
    taskId,
    approvalId: approval.id,
    decision: 'accepted',
    at: nowIso
  };
  return { accepted: true, taskId };
}

async function advanceTaskLoop(cfg, state, taskId, critiques, { nowFn, log }) {
  for (let guard = 0; guard < 16; guard++) {
    const task = state.tasks[taskId];
    if (!task || !isPreMergePhase(task.phase)) return;
    const nowMs = nowFn();
    const nowIso = new Date(nowMs).toISOString();

    if (task.phase !== 'merging') {
      const rej = findLaterReject(cfg, critiques, task);
      if (rej) {
        rejectTask(cfg, state, taskId, {
          key: `cancelled:${task.approvalId}`,
          reason: `одобрение отменено более поздним reject ревьюера (${rej.id})`,
          outcome: 'rejected',
          log,
          nowIso
        });
        saveState(cfg, state);
        return;
      }
    }

    if (task.phase === 'waiting_confirm') {
      if (!isConfirmed(cfg, taskId, task.commit)) return;
      const c = createCandidate(cfg, taskId, task.commit, { push: true, log });
      if (!c.ok) {
        if (c.transient) {
          const n = (task.candidateRetries || 0) + 1;
          task.candidateRetries = n;
          task.lastCandidateError = c.reason;
          if (n > MAX_TRANSIENT_RETRIES) {
            rejectTask(cfg, state, taskId, {
              key: `rejected:${task.approvalId}`,
              reason: `${c.reason} (после ${n} попыток)`,
              log,
              nowIso
            });
          } else {
            log(`merge: временная ошибка подготовки ${taskId} (${n}/${MAX_TRANSIENT_RETRIES}): ${c.reason}`);
          }
          saveState(cfg, state);
          return;
        }
        if (c.code === 'needs_confirm') return;
        rejectTask(cfg, state, taskId, {
          key: `rejected:${task.approvalId}`,
          reason: c.reason,
          log,
          nowIso
        });
        saveState(cfg, state);
        return;
      }
      task.candidateRetries = 0;
      task.masterSha = c.masterSha;
      task.branchSha = c.branchSha;
      task.candidateSha = c.candidateSha;
      task.protectedPaths = c.protectedPaths || [];
      task.phase = 'awaiting_checks';
      task.mergeRefPushed = true;
      task.checksStartedAt = nowMs;
      task.lastCheckAt = null;
      task.nextCheckAt = nowMs;
      task.checksDeadlineAt = nowMs + cfg.checkTimeoutMs;
      task.checksPassedAt = null;
      task.checkRetries = 0;
      saveState(cfg, state);
      continue;
    }

    if (task.phase === 'awaiting_checks') {
      const deadlineReached = nowMs >= Number(task.checksDeadlineAt || 0);
      const pollDue = nowMs >= Number(task.nextCheckAt || 0);
      if (!pollDue && !deadlineReached) return;
      const prevCheckAt = typeof task.lastCheckAt === 'number' ? task.lastCheckAt : null;
      if (prevCheckAt !== null && nowMs - prevCheckAt > WORKER_PAUSE_MS) {
        task.checksDeadlineAt = Math.max(
          Number(task.checksDeadlineAt) || 0,
          nowMs + CHECK_PAUSE_OBSERVATION_MS
        );
        task.checksPauseResetAt = nowMs;
      }
      // Не опрашиваем чаще интервала, но перед таймаутом запрашиваем всегда.
      task.lastCheckAt = nowMs;
      task.nextCheckAt = nowMs + cfg.checkIntervalMs;
      saveState(cfg, state);
      let evaluation;
      let transientError = null;
      try {
        const r = await fetchCheckRuns(cfg, task.candidateSha);
        if (!r.ok) {
          transientError = r.error || `GitHub API HTTP ${r.status}`;
        } else {
          evaluation = evaluateCheckRuns(r.json, task.candidateSha);
          task.lastCheckError = evaluation.status === 'pending' ? evaluation.reason : null;
          task.checkRetries = 0;
        }
      } catch (err) {
        transientError = formatError(err);
      }
      if (transientError) {
        task.lastCheckError = transientError;
        task.lastCheckResult = 'pending';
        const n = (task.checkRetries || 0) + 1;
        task.checkRetries = n;
        task.nextCheckAt = nowMs;
        saveState(cfg, state);
        if (n > MAX_TRANSIENT_RETRIES) {
          rejectTask(cfg, state, taskId, {
            key: `rejected:${task.approvalId}:github`,
            reason: `не удалось получить check-runs после ${n} попыток: ${transientError}`,
            log,
            nowIso
          });
          saveState(cfg, state);
        } else {
          log(`merge: временная ошибка check-runs для ${taskId} (${n}/${MAX_TRANSIENT_RETRIES}): ${transientError}`);
        }
        return;
      }
      task.lastCheckResult = evaluation.status;
      saveState(cfg, state);
      if (evaluation.status === 'pass') {
        task.phase = 'ready_merge';
        task.checksPassedAt = nowMs;
        saveState(cfg, state);
        continue;
      }
      if (evaluation.status === 'fail') {
        rejectTask(cfg, state, taskId, {
          key: `rejected:${task.approvalId}:tests`,
          reason: `тесты не прошли: ${evaluation.reason}`,
          log,
          nowIso
        });
        saveState(cfg, state);
        return;
      }
      if (nowMs >= Number(task.checksDeadlineAt || 0)) {
        rejectTask(cfg, state, taskId, {
          key: `rejected:${task.approvalId}:timeout`,
          reason: `нет результата check "test" от github-actions за ${cfg.checkTimeoutMs} мс`,
          log,
          nowIso
        });
        saveState(cfg, state);
        return;
      }
      return;
    }

    if (task.phase === 'ready_merge' || task.phase === 'merging') {
      const r = await advanceMergeMaster(cfg, state, taskId, { nowMs, log, nowIso });
      saveState(cfg, state);
      if (r && r.continue) continue;
      return;
    }
    return;
  }
}

async function runMergeCycle(cfg, runtime = {}) {
  const nowFn = typeof runtime.now === 'function' ? runtime.now : () => Date.now();
  const log = runtime.log || defaultLog;
  const enabled = isEnabled(cfg);
  const state = loadState(cfg);

  // Досылка ранее неопубликованных исходов.
  if (await flushOutcomes(cfg, state, log)) saveState(cfg, state);

  // Деплой/откат уже слитых задач продолжается независимо от выключателя.
  for (const taskId of Object.keys(state.tasks)) {
    const task = state.tasks[taskId];
    if (!task) continue;
    const nowMs = nowFn();
    const nowIso = new Date(nowMs).toISOString();
    if (task.phase === 'deploying') {
      await advanceDeploy(cfg, state, taskId, { nowMs, nowIso, log });
      saveState(cfg, state);
    } else if (task.phase === 'rolling_back') {
      resumeRollback(cfg, state, taskId, { nowMs, nowIso, log });
      saveState(cfg, state);
    }
  }

  if (!enabled) {
    if (await flushOutcomes(cfg, state, log)) saveState(cfg, state);
    return { enabled: false };
  }

  validateConfig(cfg);
  const enabledAtMs = readEnabledAt(cfg);

  let critiques;
  try {
    critiques = prepareCritiques(await hubGetMessages(cfg, { kind: 'critique' }));
  } catch (err) {
    log(`merge: хаб недоступен для critique: ${formatError(err)}`);
    if (await flushOutcomes(cfg, state, log)) saveState(cfg, state);
    return { enabled: true, hubError: true };
  }

  // 1. Уже принятые задачи (включая ожидание подтверждения/тестов).
  for (const taskId of Object.keys(state.tasks)) {
    const task = state.tasks[taskId];
    if (!task || !isPreMergePhase(task.phase)) continue;
    if (!isEnabled(cfg)) break;
    await advanceTaskLoop(cfg, state, taskId, critiques, { nowFn, log });
    saveState(cfg, state);
  }

  // 2. Новые одобрения.
  if (isEnabled(cfg)) {
    const approvals = critiques.filter(m => {
      if (!isApproveMsg(cfg, m)) return false;
      if (typeof m.id !== 'string' || !m.id) return false;
      if (state.handledApprovals[m.id]) return false;
      if (enabledAtMs !== null) {
        const created = Date.parse(m.created_at || '');
        if (Number.isFinite(created) && created < enabledAtMs) return false;
      }
      return true;
    });
    for (const approval of approvals) {
      if (!isEnabled(cfg)) break;
      if (hasActiveDeployment(state)) break;
      const nowMs = nowFn();
      const nowIso = new Date(nowMs).toISOString();
      let res;
      try {
        res = await admitApproval(cfg, state, approval, critiques, { nowMs, nowIso, log });
      } catch (err) {
        log(`merge: ошибка обработки одобрения ${approval.id}: ${formatError(err)}`);
        continue;
      }
      saveState(cfg, state);
      if (res && res.accepted && res.taskId) {
        // Сразу продвигаем новый кандидат (без ожиданий сна).
        await advanceTaskLoop(cfg, state, res.taskId, critiques, { nowFn, log });
        saveState(cfg, state);
      }
    }
  }

  // 3. Деплой/откат после слияний (в том числе только что выполненных).
  for (const taskId of Object.keys(state.tasks)) {
    const task = state.tasks[taskId];
    if (!task) continue;
    const nowMs = nowFn();
    const nowIso = new Date(nowMs).toISOString();
    if (task.phase === 'deploying') {
      await advanceDeploy(cfg, state, taskId, { nowMs, nowIso, log });
      saveState(cfg, state);
    } else if (task.phase === 'rolling_back') {
      resumeRollback(cfg, state, taskId, { nowMs, nowIso, log });
      saveState(cfg, state);
    }
  }

  if (await flushOutcomes(cfg, state, log)) saveState(cfg, state);
  return { enabled: true, tasks: Object.keys(state.tasks).length };
}

// ===== CLI =====

const USAGE = [
  'Использование:',
  '  node scripts/hub-merge.js [--env <файл>] --on',
  '  node scripts/hub-merge.js [--env <файл>] --off',
  '  node scripts/hub-merge.js [--env <файл>] --status',
  '  node scripts/hub-merge.js [--env <файл>] --confirm <taskid> <full-40-sha>',
  '',
  'Автослияние по умолчанию выключено. Каталог CODE_STATE_DIR берётся из --env <файл>,',
  'переменной CODE_STATE_DIR или EnvironmentFile службы hub-worker.service.',
  'Если каталог определить не удалось, CLI завершается с ошибкой.'
].join('\n');

function parseEnvFileContent(raw) {
  const out = {};
  for (const lineRaw of String(raw).split(/\r?\n/)) {
    let line = lineRaw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice('export '.length).trim();
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = line.slice(idx + 1).trim();
    if (val.length >= 2 && (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    )) {
      val = val.slice(1, -1);
    } else {
      val = val.replace(/\s+#.*$/, '').trim();
    }
    out[key] = val;
  }
  return out;
}

function stateDirFromEnvFile(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const map = parseEnvFileContent(raw);
  const value = map.CODE_STATE_DIR;
  if (value === undefined || value === null || String(value).trim() === '') return null;
  return path.resolve(String(value).trim());
}

function findServiceEnvironmentFiles() {
  let unitText = '';
  for (const unit of ['hub-worker.service', 'hub-worker']) {
    const r = spawnSync('systemctl', ['cat', unit], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true
    });
    if (r && !r.error && r.status === 0 && String(r.stdout || '').trim()) {
      unitText = r.stdout;
      break;
    }
  }
  if (!unitText.trim()) {
    for (const unitPath of [
      '/etc/systemd/system/hub-worker.service',
      '/lib/systemd/system/hub-worker.service',
      '/usr/lib/systemd/system/hub-worker.service'
    ]) {
      try {
        unitText = fs.readFileSync(unitPath, 'utf8');
        break;
      } catch { /* continue */ }
    }
  }
  const files = [];
  for (const line of String(unitText).split(/\r?\n/)) {
    const m = line.match(/^\s*EnvironmentFile\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let val = m[1].trim();
    if (!val) continue;
    let ignoreMissing = false;
    if (val.startsWith('-')) {
      ignoreMissing = true;
      val = val.slice(1).trim();
    }
    if (val.length >= 2 && (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    )) {
      val = val.slice(1, -1);
    }
    if (val) files.push({ file: val, ignoreMissing });
  }
  return files;
}

function resolveCliStateDir({ envFile = null } = {}, baseEnv = process.env) {
  if (envFile) {
    const dir = stateDirFromEnvFile(envFile);
    if (dir) return dir;
  }
  if (baseEnv && baseEnv.CODE_STATE_DIR && String(baseEnv.CODE_STATE_DIR).trim() !== '') {
    return path.resolve(String(baseEnv.CODE_STATE_DIR).trim());
  }
  for (const { file, ignoreMissing } of findServiceEnvironmentFiles()) {
    try {
      const dir = stateDirFromEnvFile(file);
      if (dir) return dir;
    } catch (err) {
      if (!ignoreMissing) {
        // Пробуем следующий EnvironmentFile; содержимое env не выводим.
      }
    }
  }
  throw new Error(
    'не удалось определить CODE_STATE_DIR: задайте --env <файл>, переменную CODE_STATE_DIR ' +
    'или EnvironmentFile установленной hub-worker.service'
  );
}

function parseCliArgs(argv) {
  let envFile = null;
  const args = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--env') {
      if (i + 1 >= argv.length) throw new Error('--env требует путь к файлу');
      envFile = argv[++i];
    } else if (a.startsWith('--env=')) {
      envFile = a.slice('--env='.length);
      if (!envFile) throw new Error('--env требует путь к файлу');
    } else {
      args.push(a);
    }
  }
  return { envFile, args };
}

function formatStatus(cfg) {
  const enabled = isEnabled(cfg);
  const state = loadState(cfg);
  const lines = [
    `auto-merge: ${enabled ? 'on' : 'off'}`,
    `state dir: ${cfg.stateDir}`,
    `state: ${cfg.stateFile}`
  ];
  const tasks = Object.values(state.tasks || {});
  if (!tasks.length) lines.push('tasks: none');
  for (const t of tasks) {
    lines.push(`- ${t.taskId}: phase=${t.phase} commit=${t.commit} candidate=${t.candidateSha || '-'} by=${t.approvalId}`);
  }
  const undelivered = Object.values(state.outcomes || {}).filter(o => !o.delivered).length;
  lines.push(`pending outcomes: ${undelivered}`);
  return lines.join('\n');
}

async function main(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    console.error(err.message);
    return 2;
  }
  const args = parsed.args;
  if (!args.length || args.includes('--help') || args.includes('-h')) {
    console.log(USAGE);
    return args.length ? 0 : 2;
  }
  let stateDir;
  try {
    stateDir = resolveCliStateDir({ envFile: parsed.envFile }, process.env);
  } catch (err) {
    console.error(err.message);
    return 2;
  }
  const cfg = loadConfig({ ...process.env, CODE_STATE_DIR: stateDir });
  const first = args[0];
  if (first === '--on') {
    setEnabled(cfg, true);
    console.log(`auto-merge: on (${cfg.enabledFile})`);
    console.log(`state dir: ${cfg.stateDir}`);
    return 0;
  }
  if (first === '--off') {
    setEnabled(cfg, false);
    console.log('auto-merge: off');
    console.log(`state dir: ${cfg.stateDir}`);
    return 0;
  }
  if (first === '--status') {
    console.log(formatStatus(cfg));
    return 0;
  }
  if (first === '--confirm') {
    if (args.length !== 3) {
      console.error('использование: node scripts/hub-merge.js --confirm <taskid> <sha>');
      return 2;
    }
    try {
      const r = confirmMerge(cfg, args[1], args[2]);
      console.log(`confirmed: task=${r.taskId} sha=${r.sha} (${cfg.confirmFile})`);
      console.log(`state dir: ${cfg.stateDir}`);
      return 0;
    } catch (err) {
      console.error(`confirm error: ${err.message}`);
      return 2;
    }
  }
  console.error(`неизвестный аргумент: ${first}\n${USAGE}`);
  return 2;
}

if (require.main === module) {
  main().then(code => { process.exitCode = code; }).catch(err => {
    console.error('[hub-merge] error:', err && err.message ? err.message : err);
    process.exitCode = 1;
  });
}

module.exports = {
  DEFAULTS,
  DEFAULT_PROTECTED_PATHS,
  parseList,
  deriveGithubRepo,
  loadConfig,
  validateConfig,
  isEnabled,
  setEnabled,
  loadState,
  saveState,
  readConfirmations,
  confirmMerge,
  isConfirmed,
  isSafeTaskId,
  isFullSha,
  isProtectedPath,
  globToRegExp,
  evaluateCheckRuns,
  createCandidate,
  runMergeCycle,
  main,
  formatStatus,
  outcomeMessageId
};
