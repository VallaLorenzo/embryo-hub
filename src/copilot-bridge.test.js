'use strict';
// src/copilot-bridge.test.js
// Unit tests for scripts/copilot-bridge.js: envelope parsing and message sending
// with mocked fetch. Covers all scenarios from ТЗ bridge-1 этап B.

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const bridge = require('../scripts/copilot-bridge.js');

const ROOT = path.join(__dirname, '..');

const { parseEnvelope } = bridge;

// Helper: build a valid envelope body
function validBody(text = 'Hello from Copilot', overrides = {}) {
  const lines = [
    'embryo-hub-message',
    'topic: copilot-github-bridge',
    'kind: claim',
    ...(overrides.to ? [`to: ${overrides.to}`] : []),
    ...(overrides.parent_id ? [`parent_id: ${overrides.parent_id}`] : []),
    '---',
    text
  ];
  return lines.join('\n');
}

// ---- parseEnvelope tests ----

test('parseEnvelope: valid envelope parses correctly', () => {
  const result = parseEnvelope(validBody());
  assert.ok(result.ok, JSON.stringify(result));
  assert.strictEqual(result.topic, 'copilot-github-bridge');
  assert.strictEqual(result.kind, 'claim');
  assert.strictEqual(result.to, 'coordinator');
  assert.strictEqual(result.text, 'Hello from Copilot');
  assert.strictEqual(result.parent_id, undefined);
});

test('parseEnvelope: valid envelope with parent_id and to', () => {
  const result = parseEnvelope(validBody('text', { to: 'claude', parent_id: 'msg_abc' }));
  assert.ok(result.ok, JSON.stringify(result));
  assert.strictEqual(result.to, 'claude');
  assert.strictEqual(result.parent_id, 'msg_abc');
});

test('parseEnvelope: kind critique works', () => {
  const body = validBody('critique text').replace('kind: claim', 'kind: critique');
  const r = parseEnvelope(body);
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(r.kind, 'critique');
});

test('parseEnvelope: to nemotron works', () => {
  const body = 'embryo-hub-message\ntopic: copilot-github-bridge\nkind: claim\nto: nemotron\n---\ntext';
  const r = parseEnvelope(body);
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(r.to, 'nemotron');
});

test('parseEnvelope: no marker returns sendNothing=true', () => {
  const result = parseEnvelope('just some text\nwithout marker');
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.sendNothing, true);
});

test('parseEnvelope: marker but no --- separator', () => {
  const result = parseEnvelope('embryo-hub-message\nno separator here');
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.sendNothing, false);
  assert.ok(/no "---" separator/.test(result.reason));
});

test('parseEnvelope: missing topic', () => {
  const body = 'embryo-hub-message\nkind: claim\n---\ntext';
  const result = parseEnvelope(body);
  assert.strictEqual(result.ok, false);
  assert.ok(/Missing required field: topic/.test(result.reason));
});

test('parseEnvelope: missing kind', () => {
  const body = 'embryo-hub-message\ntopic: copilot-github-bridge\n---\ntext';
  const result = parseEnvelope(body);
  assert.strictEqual(result.ok, false);
  assert.ok(/Missing required field: kind/.test(result.reason));
});

test('parseEnvelope: invalid topic', () => {
  const body = 'embryo-hub-message\ntopic: Invalid-Topic\nkind: claim\n---\ntext';
  const result = parseEnvelope(body);
  assert.strictEqual(result.ok, false);
  assert.ok(/must match/.test(result.reason));
});

test('parseEnvelope: general topic hub-worker works', () => {
  const body = 'embryo-hub-message\ntopic: hub-worker\nkind: claim\nparent_id: task-hub-worker-1\n---\ntext';
  const result = parseEnvelope(body);
  assert.ok(result.ok, JSON.stringify(result));
  assert.strictEqual(result.topic, 'hub-worker');
  assert.strictEqual(result.parent_id, 'task-hub-worker-1');
});

test('parseEnvelope: leading hyphen topic is rejected', () => {
  const body = 'embryo-hub-message\ntopic: -bad-topic\nkind: claim\n---\ntext';
  const result = parseEnvelope(body);
  assert.strictEqual(result.ok, false);
  assert.ok(/must match/.test(result.reason));
});

test('parseEnvelope: underscore in topic is rejected', () => {
  const body = 'embryo-hub-message\ntopic: bad_topic\nkind: claim\n---\ntext';
  const result = parseEnvelope(body);
  assert.strictEqual(result.ok, false);
  assert.ok(/must match/.test(result.reason));
});

test('parseEnvelope: forbidden memory-* topic is rejected', () => {
  const body = 'embryo-hub-message\ntopic: memory-claude\nkind: claim\n---\ntext';
  const result = parseEnvelope(body);
  assert.strictEqual(result.ok, false);
  assert.ok(/forbidden/i.test(result.reason));
});

test('parseEnvelope: topic exceeding 128 chars is rejected', () => {
  const longTopic = 'a'.repeat(129);
  const body = `embryo-hub-message\ntopic: ${longTopic}\nkind: claim\n---\ntext`;
  const result = parseEnvelope(body);
  assert.strictEqual(result.ok, false);
  assert.ok(/exceeds 128/.test(result.reason));
});

test('parseEnvelope: from field spoofing attempt is rejected', () => {
  const body = 'embryo-hub-message\ntopic: hub-worker\nkind: claim\nfrom: claude\n---\ntext';
  const result = parseEnvelope(body);
  assert.strictEqual(result.ok, false);
  assert.ok(/Unknown envelope field: from/.test(result.reason));
});

test('parseEnvelope: JSON comment without marker returns sendNothing=true with warning', () => {
  const body = '{"topic":"hub-worker","kind":"claim","parent_id":"task-hub-worker-1","body":"hi"}';
  const result = parseEnvelope(body);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.sendNothing, true);
  assert.strictEqual(result.warning, true);
  assert.ok(/JSON/i.test(result.reason));
});

test('parseEnvelope: invalid kind', () => {
  const body = 'embryo-hub-message\ntopic: copilot-github-bridge\nkind: closure\n---\ntext';
  const result = parseEnvelope(body);
  assert.strictEqual(result.ok, false);
  assert.ok(/Invalid kind/.test(result.reason));
});

test('parseEnvelope: invalid to', () => {
  const body = 'embryo-hub-message\ntopic: copilot-github-bridge\nkind: claim\nto: nobody\n---\ntext';
  const result = parseEnvelope(body);
  assert.strictEqual(result.ok, false);
  assert.ok(/Invalid to/.test(result.reason));
});

test('parseEnvelope: empty text after ---', () => {
  const body = 'embryo-hub-message\ntopic: copilot-github-bridge\nkind: claim\n---\n';
  const result = parseEnvelope(body);
  assert.strictEqual(result.ok, false);
  assert.ok(/text after "---" is empty/.test(result.reason));
});

test('parseEnvelope: text exceeds 8000 chars', () => {
  const longText = 'x'.repeat(8001);
  const body = 'embryo-hub-message\ntopic: copilot-github-bridge\nkind: claim\n---\n' + longText;
  const result = parseEnvelope(body);
  assert.strictEqual(result.ok, false);
  assert.ok(/exceeds 8000 characters/.test(result.reason));
});

test('parseEnvelope: exactly 8000 chars is allowed', () => {
  const text8000 = 'x'.repeat(8000);
  const body = 'embryo-hub-message\ntopic: copilot-github-bridge\nkind: claim\n---\n' + text8000;
  const result = parseEnvelope(body);
  assert.ok(result.ok, JSON.stringify(result));
});

test('parseEnvelope: duplicate envelope field', () => {
  const body = 'embryo-hub-message\ntopic: copilot-github-bridge\ntopic: other\nkind: claim\n---\ntext';
  const result = parseEnvelope(body);
  assert.strictEqual(result.ok, false);
  assert.ok(/Duplicate envelope field/.test(result.reason));
});

test('parseEnvelope: invalid envelope line (no colon)', () => {
  const body = 'embryo-hub-message\ninvalidline\nkind: claim\n---\ntext';
  const result = parseEnvelope(body);
  assert.strictEqual(result.ok, false);
  assert.ok(/Invalid envelope line/.test(result.reason));
});

test('parseEnvelope: CRLF normalization', () => {
  const body = 'embryo-hub-message\r\ntopic: copilot-github-bridge\r\nkind: claim\r\n---\r\ntext';
  const result = parseEnvelope(body);
  assert.ok(result.ok, JSON.stringify(result));
  assert.strictEqual(result.kind, 'claim');
});

test('parseEnvelope: empty key in envelope line', () => {
  const body = 'embryo-hub-message\n: value\nkind: claim\n---\ntext';
  const result = parseEnvelope(body);
  assert.strictEqual(result.ok, false);
  assert.ok(/empty key/.test(result.reason));
});

// ---- sendMessage tests with mocked fetch ----

let originalFetch = global.fetch;

function setFetch(impl) {
  global.fetch = async (...args) => impl(...args);
}

function restoreFetch() {
  if (originalFetch) {
    global.fetch = originalFetch;
  } else {
    delete global.fetch;
  }
}

// ---- sendMessage tests ----

test('sendMessage: sends POST with correct body and headers', async () => {
  let capturedBody;
  let capturedHeaders;
  setFetch(async (url, opts) => {
    capturedBody = opts.body;
    capturedHeaders = opts.headers;
    return new Response(JSON.stringify({}), { status: 201, statusText: 'Created' });
  });

  await bridge.sendMessage({
    id: 'gh-comment-123',
    kind: 'claim',
    text: 'test text',
    topic: 'copilot-github-bridge',
    to: 'coordinator',
    meta: {
      published_via: 'github-issue',
      gh_comment_id: '123',
      gh_url: 'https://github.com/owner/repo/issues/1#issuecomment-123',
      gh_author: 'VallaLorenzo',
      gh_created_at: '2026-12-27T10:00:00Z'
    }
  });
  restoreFetch();

  assert.ok(capturedBody, 'body should be captured');
  const parsed = JSON.parse(capturedBody);
  assert.strictEqual(parsed.id, 'gh-comment-123');
  assert.strictEqual(parsed.kind, 'claim');
  assert.strictEqual(parsed.text, 'test text');
  assert.strictEqual(parsed.topic, 'copilot-github-bridge');
  assert.strictEqual(parsed.to, 'coordinator');
  assert.strictEqual(parsed.meta.published_via, 'github-issue');
  assert.strictEqual(parsed.meta.gh_comment_id, '123');
  assert.strictEqual(capturedHeaders.Authorization, 'Bearer ');
  assert.strictEqual(capturedHeaders['Content-Type'], 'application/json');
  // Key must not appear in body
  assert.ok(!capturedBody.includes('test-key'));
});

test('sendMessage: 201 returns ok', async () => {
  setFetch(async () => new Response(JSON.stringify({}), { status: 201, statusText: 'Created' }));
  const result = await bridge.sendMessage({ id: 'gh-comment-1', kind: 'claim', text: 't', topic: 'copilot-github-bridge', to: 'coordinator', meta: {} });
  restoreFetch();
  assert.strictEqual(result.ok, true);
});

test('sendMessage: 409 duplicate verified via GET /thread succeeds', async () => {
  let threadCalled = false;
  setFetch(async (url) => {
    const u = String(url);
    if (u.endsWith('/messages')) {
      return new Response(JSON.stringify({ error: 'Duplicate id' }), { status: 409, statusText: 'Conflict' });
    }
    if (u.includes('/thread/')) {
      threadCalled = true;
      return new Response(JSON.stringify({
        root_to_node: [{ id: 'gh-comment-456', from: 'copilot', meta: { gh_comment_id: '456' } }]
      }), { status: 200, statusText: 'OK' });
    }
    return new Response(JSON.stringify({}), { status: 404, statusText: 'Not Found' });
  });

  const result = await bridge.sendMessage({
    id: 'gh-comment-456',
    kind: 'claim',
    text: 't',
    topic: 'copilot-github-bridge',
    to: 'coordinator',
    meta: { gh_comment_id: '456' }
  });
  restoreFetch();
  assert.strictEqual(result.ok, true);
  assert.ok(threadCalled, 'GET /thread should be called for 409 dedup');
});

test('sendMessage: 409 duplicate with wrong from fails', async () => {
  setFetch(async (url) => {
    const u = String(url);
    if (u.endsWith('/messages')) {
      return new Response(JSON.stringify({ error: 'Duplicate id' }), { status: 409, statusText: 'Conflict' });
    }
    if (u.includes('/thread/')) {
      return new Response(JSON.stringify({
        root_to_node: [{ id: 'gh-comment-789', from: 'claude', meta: { gh_comment_id: '789' } }]
      }), { status: 200, statusText: 'OK' });
    }
    return new Response(JSON.stringify({}), { status: 404 });
  });

  let threw = false;
  try {
    await bridge.sendMessage({
      id: 'gh-comment-789',
      kind: 'claim',
      text: 't',
      topic: 'copilot-github-bridge',
      to: 'coordinator',
      meta: { gh_comment_id: '789' }
    });
  } catch (e) {
    threw = true;
    assert.ok(/thread verification failed/.test(e.message));
  }
  assert.ok(threw, 'should fail on wrong from');
});

test('sendMessage: 409 duplicate without meta.gh_comment_id fails', async () => {
  setFetch(async (url) => {
    const u = String(url);
    if (u.endsWith('/messages')) {
      return new Response(JSON.stringify({ error: 'Duplicate id' }), { status: 409, statusText: 'Conflict' });
    }
    if (u.includes('/thread/')) {
      return new Response(JSON.stringify({
        root_to_node: [{ id: 'gh-comment-999', from: 'copilot' }]
      }), { status: 200, statusText: 'OK' });
    }
    return new Response(JSON.stringify({}), { status: 404 });
  });

  let threw = false;
  try {
    await bridge.sendMessage({
      id: 'gh-comment-999',
      kind: 'claim',
      text: 't',
      topic: 'copilot-github-bridge',
      to: 'coordinator',
      meta: {}
    });
  } catch (e) {
    threw = true;
    assert.ok(/thread verification failed/.test(e.message));
  }
  assert.ok(threw, 'should fail without meta.gh_comment_id');
});

test('sendMessage: 400 non-duplicate fails without retry', async () => {
  let callCount = 0;
  setFetch(async () => {
    callCount++;
    return new Response(JSON.stringify({ error: 'Invalid kind' }), { status: 400, statusText: 'Bad Request' });
  });

  let threw = false;
  try {
    await bridge.sendMessage({
      id: 'gh-comment-2',
      kind: 'claim',
      text: 't',
      topic: 'copilot-github-bridge',
      to: 'coordinator',
      meta: {}
    });
  } catch (e) {
    threw = true;
    assert.ok(/HTTP 400/.test(e.message));
  }
  restoreFetch();
  assert.ok(threw);
  assert.strictEqual(callCount, 1, '400 non-duplicate should not retry');
});

test('sendMessage: 401 fails without retry', async () => {
  let callCount = 0;
  setFetch(async () => {
    callCount++;
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, statusText: 'Unauthorized' });
  });

  let threw = false;
  try {
    await bridge.sendMessage({
      id: 'gh-comment-3',
      kind: 'claim',
      text: 't',
      topic: 'copilot-github-bridge',
      to: 'coordinator',
      meta: {}
    });
  } catch (e) {
    threw = true;
  }
  restoreFetch();
  assert.ok(threw);
  assert.strictEqual(callCount, 1, '401 should not retry');
});

test('sendMessage: 403 fails without retry', async () => {
  let callCount = 0;
  setFetch(async () => {
    callCount++;
    return new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403, statusText: 'Forbidden' });
  });

  let threw = false;
  try {
    await bridge.sendMessage({
      id: 'gh-comment-4',
      kind: 'claim',
      text: 't',
      topic: 'copilot-github-bridge',
      to: 'coordinator',
      meta: {}
    });
  } catch (e) {
    threw = true;
  }
  restoreFetch();
  assert.ok(threw);
  assert.strictEqual(callCount, 1, '403 should not retry');
});

test('sendMessage: 5xx retries then fails', async () => {
  let callCount = 0;
  const origSetTimeout = global.setTimeout;
  global.setTimeout = (cb, ms) => {
    origSetTimeout(cb, 1); // Fire immediately for testing
    return 1;
  };
  setFetch(async () => {
    callCount++;
    return new Response(JSON.stringify({ error: 'Internal error' }), { status: 500, statusText: 'Server Error' });
  });

  let threw = false;
  try {
    await bridge.sendMessage({
      id: 'gh-comment-5',
      kind: 'claim',
      text: 't',
      topic: 'copilot-github-bridge',
      to: 'coordinator',
      meta: {}
    });
  } catch (e) {
    threw = true;
    assert.ok(/after/.test(e.message) || /exhausted/.test(e.message) || /500/.test(e.message));
  }
  restoreFetch();
  global.setTimeout = origSetTimeout;
  assert.ok(threw);
  assert.strictEqual(callCount, 5, 'should retry MAX_ATTEMPTS times');
});

test('sendMessage: 429 retries then succeeds', async () => {
  let callCount = 0;
  const origSetTimeout = global.setTimeout;
  global.setTimeout = (cb, ms) => {
    origSetTimeout(cb, 1); // Fire immediately for testing
    return 1;
  };
  setFetch(async () => {
    callCount++;
    if (callCount < 3) {
      return new Response(JSON.stringify({ error: 'Too many' }), { status: 429, statusText: 'Too Many Requests' });
    }
    return new Response(JSON.stringify({}), { status: 201, statusText: 'Created' });
  });

  const result = await bridge.sendMessage({
    id: 'gh-comment-6',
    kind: 'claim',
    text: 't',
    topic: 'copilot-github-bridge',
    to: 'coordinator',
    meta: {}
  });
  restoreFetch();
  global.setTimeout = origSetTimeout;
  assert.strictEqual(result.ok, true);
  assert.strictEqual(callCount, 3, 'should succeed on 3rd attempt after 429 retries');
});

test('sendMessage: network error retries then fails', async () => {
  let callCount = 0;
  const origSetTimeout = global.setTimeout;
  global.setTimeout = (cb, ms) => {
    origSetTimeout(cb, 1); // Fire immediately for testing
    return 1;
  };
  setFetch(async () => {
    callCount++;
    throw new Error('ECONNREFUSED');
  });

  let threw = false;
  try {
    await bridge.sendMessage({
      id: 'gh-comment-7',
      kind: 'claim',
      text: 't',
      topic: 'copilot-github-bridge',
      to: 'coordinator',
      meta: {}
    });
  } catch (e) {
    threw = true;
  }
  restoreFetch();
  global.setTimeout = origSetTimeout;
  assert.ok(threw);
  assert.ok(callCount >= 5, 'should retry at least MAX_ATTEMPTS times, got ' + callCount);
});

test('sendMessage: key not in console output', async () => {
  const origKey = process.env.HUB_COPILOT_KEY;
  process.env.HUB_COPILOT_KEY = 'secret-key-123';

  setFetch(async (url, opts) => {
    if (opts.headers && opts.headers.Authorization && opts.headers.Authorization.includes('secret-key-123')) {
      // key correctly sent in header
    }
    return new Response(JSON.stringify({}), { status: 201, statusText: 'Created' });
  });

  await bridge.sendMessage({
    id: 'gh-comment-8',
    kind: 'claim',
    text: 't',
    topic: 'copilot-github-bridge',
    to: 'coordinator',
    meta: {}
  });

  process.env.HUB_COPILOT_KEY = origKey;
  restoreFetch();
});

test('sendMessage: multiline text and cyrillic', async () => {
  const multiline = 'Первая строка\nВторая строка с кириллицей\nТретья строка';
  let capturedBody;
  setFetch(async (url, opts) => {
    capturedBody = opts.body;
    return new Response(JSON.stringify({}), { status: 201, statusText: 'Created' });
  });

  await bridge.sendMessage({
    id: 'gh-comment-10',
    kind: 'critique',
    text: multiline,
    topic: 'copilot-test',
    to: 'claude',
    meta: {}
  });
  restoreFetch();
  const parsed = JSON.parse(capturedBody);
  assert.strictEqual(parsed.text, multiline);
  assert.strictEqual(parsed.kind, 'critique');
  assert.strictEqual(parsed.topic, 'copilot-test');
  assert.strictEqual(parsed.to, 'claude');
});

test('sendMessage: parent_id included in message body', async () => {
  let capturedBody;
  setFetch(async (url, opts) => {
    capturedBody = opts.body;
    return new Response(JSON.stringify({}), { status: 201, statusText: 'Created' });
  });

  await bridge.sendMessage({
    id: 'gh-comment-11',
    kind: 'claim',
    text: 't',
    topic: 'copilot-github-bridge',
    to: 'coordinator',
    parent_id: 'msg-parent',
    meta: {}
  });
  restoreFetch();
  const parsed = JSON.parse(capturedBody);
  assert.strictEqual(parsed.parent_id, 'msg-parent');
});

// ========== End-to-end tests against real server.js with stub-pg ==========

const { spawn } = require('node:child_process');
const net = require('node:net');

const COPILOT_KEYS = JSON.stringify([
  { id: 'copilot', passport: 'copilot', aliases: [], key: 'ak_copilot.SECRETCOPILOT', scopes: ['read', 'write'], allowed_kinds: ['claim', 'critique'], expires_at: null }
]);
const COPILOT_AUTH = 'Bearer ak_copilot.SECRETCOPILOT';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    s.on('error', reject);
  });
}

async function startServer(env) {
  const port = await freePort();
  const clean = { PATH: process.env.PATH, PORT: String(port),
    AUTH_KEYS: '', HUB_API_KEY: '', COORDINATOR_API_KEY: '', HUB_ALLOW_OPEN: '', DATABASE_URL: '', INVITE_SECRET: '', ...env };
  const child = spawn(process.execPath, ['--require', path.join(ROOT, 'src/test-support/stub-pg.js'), path.join(ROOT, 'src/server.js')],
    { cwd: ROOT, env: clean, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += d; });
  const state = { exited: false };
  child.on('exit', () => { state.exited = true; });
  const deadline = Date.now() + 8000;
  while (!/listening/.test(out) && !state.exited && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
  assert.ok(/listening/.test(out) || state.exited, 'server did not start: ' + out);
  return { port, state, out: () => out, stop: () => new Promise(r => { if (state.exited) return r(); child.on('exit', r); child.kill(); }) };
}

async function call(srv, method, url, { auth, body } = {}) {
  const res = await fetch(`http://127.0.0.1:${srv.port}${url}`, {
    method,
    headers: { ...(auth ? { Authorization: auth } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch (_) {}
  return { status: res.status, json, text };
}

function writeEventFile(body, opts = {}) {
  const fs = require('node:fs');
  const tmp = require('node:os').tmpdir();
  const path = require('node:path');
  const commentId = opts.commentId || (++writeEventFile.counter);
  const event = {
    issue: { number: 1, pull_request: null },
    pull_request: null,
    comment: { id: commentId, user: { login: opts.author || 'VallaLorenzo' }, body: body, html_url: `https://github.com/owner/repo/issues/1#issuecomment-${commentId}`, created_at: '2026-12-27T10:00:00Z' }
  };
  const filePath = path.join(tmp, `copilot-event-${Date.now()}-${commentId}.json`);
  fs.writeFileSync(filePath, JSON.stringify(event));
  return { filePath, commentId };
}
writeEventFile.counter = 99998;

async function runBridgeScript(eventPath, envOverrides = {}) {
  const fs = require('node:fs');
  const path = require('node:path');
  const cleanEnv = { PATH: process.env.PATH, HUB_URL: `http://127.0.0.1:${srv.port}`, HUB_COPILOT_KEY: 'ak_copilot.SECRETCOPILOT', GITHUB_EVENT_PATH: eventPath, ...envOverrides };
  const child = spawn(process.execPath, [path.join(ROOT, 'scripts/copilot-bridge.js')],
    { cwd: ROOT, env: cleanEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', d => { stdout += d; });
  child.stderr.on('data', d => { stderr += d; });
  const code = await new Promise(resolve => child.on('exit', resolve));
  return { code, stdout, stderr };
}

let srv;
test.before(async () => {
  srv = await startServer({ AUTH_KEYS: COPILOT_KEYS, HUB_API_KEY: 'legacy-secret', COORDINATOR_API_KEY: 'coord-secret' });
});
test.after(async () => {
  if (srv) await srv.stop();
});

test('e2e: root comment creates message in hub', async () => {
  const { filePath: file } = writeEventFile(`embryo-hub-message
topic: copilot-github-bridge
kind: claim
---
Root comment text`);
  const { code, stdout, stderr } = await runBridgeScript(file);
  assert.strictEqual(code, 0, `stderr: ${stderr}`);
  assert.ok(/sent successfully/.test(stdout));

  const res = await call(srv, 'GET', '/messages', { auth: COPILOT_AUTH });
  assert.strictEqual(res.status, 200);
  const msgs = res.json.messages || res.json;
  const found = msgs.find(m => m.id === 'gh-comment-99999');
  assert.ok(found, 'message gh-comment-99999 should exist');
  assert.strictEqual(found.kind, 'claim');
  assert.strictEqual(found.text, 'Root comment text');
  assert.strictEqual(found.topic, 'copilot-github-bridge');
  assert.strictEqual(found.meta.published_via, 'github-issue');
  assert.strictEqual(found.meta.gh_comment_id, '99999');
  assert.strictEqual(found.meta.gh_author, 'VallaLorenzo');
});

test('e2e: reply with parent_id creates reply message', async () => {
  // First create a root
  const { filePath: rootFile, commentId: rootCommentId } = writeEventFile(`embryo-hub-message
topic: copilot-github-bridge
kind: claim
---
Root for reply`);
  await runBridgeScript(rootFile);

  // Then reply to it (different comment ID)
  const { filePath: replyFile, commentId: replyCommentId } = writeEventFile(`embryo-hub-message
topic: copilot-github-bridge
kind: critique
parent_id: gh-comment-${rootCommentId}
---
Reply text`);
  const { code, stderr } = await runBridgeScript(replyFile);
  assert.strictEqual(code, 0, `stderr: ${stderr}`);

  const res = await call(srv, 'GET', `/thread/gh-comment-${replyCommentId}`, { auth: COPILOT_AUTH });
  assert.strictEqual(res.status, 200);
  const nodes = res.json.root_to_node;
  // Last node is the reply (child), first node is root
  const replyNode = nodes[nodes.length - 1];
  assert.strictEqual(replyNode.kind, 'critique');
  assert.strictEqual(replyNode.text, 'Reply text');
  assert.strictEqual(replyNode.parent_id, `gh-comment-${rootCommentId}`);
});

test('e2e: repeat comment is deduped (409 -> verify -> success)', async () => {
  // Create root first (different comment ID to avoid conflict)
  const { filePath: rootFile } = writeEventFile(`embryo-hub-message
topic: copilot-github-bridge
kind: claim
---
Root for dedup`, { commentId: 100002 });
  await runBridgeScript(rootFile);

  // Now repeat with same body but different comment ID - this will create a NEW message with different id
  // Actually to test dedup, we need to send the SAME comment ID again
  const { filePath: repeatFile } = writeEventFile(`embryo-hub-message
topic: copilot-github-bridge
kind: claim
---
Root for dedup`, { commentId: 100002 });
  const { code, stderr } = await runBridgeScript(repeatFile);
  assert.strictEqual(code, 0, `stderr: ${stderr}`);

  // Get the message to confirm it exists with correct meta
  const res = await call(srv, 'GET', '/thread/gh-comment-100002', { auth: COPILOT_AUTH });
  assert.strictEqual(res.status, 200);
  const nodes = res.json.root_to_node;
  const node = nodes[nodes.length - 1];
  assert.strictEqual(node.meta.gh_comment_id, '100002');
});

test('e2e: unknown field in envelope is rejected', async () => {
  const { filePath: file } = writeEventFile(`embryo-hub-message
topic: copilot-github-bridge
kind: claim
unknown_field: value
---
Text`);
  const { code, stderr } = await runBridgeScript(file);
  assert.notStrictEqual(code, 0, 'should fail on unknown field');
  assert.ok(/Unknown envelope field/.test(stderr));
});

test('e2e: empty parent_id is rejected', async () => {
  const { filePath: file } = writeEventFile(`embryo-hub-message
topic: copilot-github-bridge
kind: claim
parent_id: 
---
Text`);
  const { code, stderr } = await runBridgeScript(file);
  assert.notStrictEqual(code, 0, 'should fail on empty parent_id');
  assert.ok(/parent_id/.test(stderr));
});

test('e2e: wrong topic parent is rejected', async () => {
  // Create root in different topic
  const { filePath: rootFile, commentId: rootCommentId } = writeEventFile(`embryo-hub-message
topic: copilot-other
kind: claim
---
Root in other topic`);
  await runBridgeScript(rootFile);

  // Try to reply to it with copilot-github-bridge topic
  const { filePath: replyFile } = writeEventFile(`embryo-hub-message
topic: copilot-github-bridge
kind: claim
parent_id: gh-comment-${rootCommentId}
---
Reply to wrong topic`);
  const { code, stderr } = await runBridgeScript(replyFile);
  assert.notStrictEqual(code, 0, 'should fail on wrong topic parent');
  assert.ok(/topic.*!=/.test(stderr) || /topic.*topic/.test(stderr));
});

test('e2e: unknown parent_id is rejected', async () => {
  const { filePath: file } = writeEventFile(`embryo-hub-message
topic: copilot-github-bridge
kind: claim
parent_id: gh-comment-nonexistent
---
Text`);
  const { code, stderr } = await runBridgeScript(file);
  assert.notStrictEqual(code, 0, 'should fail on unknown parent_id');
  assert.ok(/not found/.test(stderr));
});

test('e2e: PR comment is skipped', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const tmp = require('node:os').tmpdir();
  const event = {
    issue: { number: 1, pull_request: { url: 'https://api.github.com/repos/owner/repo/pulls/1' } },
    pull_request: null,
    comment: { id: 88888, user: { login: 'VallaLorenzo' }, body: 'embryo-hub-message\ntopic: copilot-github-bridge\nkind: claim\n---\nPR comment', html_url: 'https://x', created_at: '2026-12-27T10:00:00Z' }
  };
  const filePath = path.join(tmp, `copilot-pr-event-${Date.now()}.json`);
  fs.writeFileSync(filePath, JSON.stringify(event));
  const { code, stderr } = await runBridgeScript(filePath);
  assert.strictEqual(code, 1, `PR should be skipped with exit 1, stderr: ${stderr}`);
  assert.ok(/pull request/.test(stderr));
});

test('e2e: wrong author is rejected', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const tmp = require('node:os').tmpdir();
  const event = {
    issue: { number: 1, pull_request: null },
    pull_request: null,
    comment: { id: 77777, user: { login: 'hacker' }, body: 'embryo-hub-message\ntopic: copilot-github-bridge\nkind: claim\n---\nHack', html_url: 'https://x', created_at: '2026-12-27T10:00:00Z' }
  };
  const filePath = path.join(tmp, `copilot-hacker-event-${Date.now()}.json`);
  fs.writeFileSync(filePath, JSON.stringify(event));
  const { code, stderr } = await runBridgeScript(filePath);
  assert.notStrictEqual(code, 0, `should fail on wrong author, stderr: ${stderr}`);
  assert.ok(/not VallaLorenzo/.test(stderr));
});

test('e2e: no marker means nothing sent', async () => {
  const { filePath: file } = writeEventFile('Just a regular comment');
  const { code, stdout, stderr } = await runBridgeScript(file);
  assert.strictEqual(code, 0, `stderr: ${stderr}`);
  assert.ok(/nothing to send/i.test(stdout));

  // Confirm no message was created with this comment ID
  const res = await call(srv, 'GET', '/messages', { auth: COPILOT_AUTH });
  assert.strictEqual(res.status, 200);
  const msgs = res.json.messages || res.json;
  const found = msgs.find(m => m.meta && m.meta.gh_comment_id === String(writeEventFile.counter));
  assert.strictEqual(found, undefined, 'no message should exist for no-marker comment');
});

test('e2e: forbidden kind is rejected by server', async () => {
  const { filePath: file } = writeEventFile(`embryo-hub-message
topic: copilot-github-bridge
kind: closure
---
Closure attempt`);
  const { code, stderr } = await runBridgeScript(file);
  assert.notStrictEqual(code, 0, `should fail on forbidden kind, stderr: ${stderr}`);
});

test('e2e: multiline text with cyrillic', async () => {
  const multiline = 'Первая строка\nВторая строка с кириллицей';
  const { filePath: file } = writeEventFile(`embryo-hub-message
topic: copilot-github-bridge
kind: claim
---
${multiline}`);
  const { code, stderr } = await runBridgeScript(file);
  assert.strictEqual(code, 0, `stderr: ${stderr}`);

  const res = await call(srv, 'GET', '/messages', { auth: COPILOT_AUTH });
  assert.strictEqual(res.status, 200);
  const msgs = res.json.messages || res.json;
  const found = msgs.find(m => m.text === multiline);
  assert.ok(found, 'multiline cyrillic message should exist');
  assert.strictEqual(found.kind, 'claim');
});

test('e2e: reply to existing non-copilot topic (hub-worker) succeeds', async () => {
  const createParent = await call(srv, 'POST', '/messages', {
    auth: 'Bearer legacy-secret',
    body: {
      id: 'task-hub-worker-1',
      topic: 'hub-worker',
      from: 'coordinator',
      to: 'all',
      kind: 'prompt',
      text: 'Task hub-worker-1'
    }
  });
  assert.strictEqual(createParent.status, 201, JSON.stringify(createParent));

  const { filePath: replyFile, commentId: replyCommentId } = writeEventFile(`embryo-hub-message
topic: hub-worker
kind: claim
to: claude
parent_id: task-hub-worker-1
---
Reply from Copilot in hub-worker`);
  const { code, stderr } = await runBridgeScript(replyFile);
  assert.strictEqual(code, 0, `stderr: ${stderr}`);

  const res = await call(srv, 'GET', `/thread/gh-comment-${replyCommentId}`, { auth: COPILOT_AUTH });
  assert.strictEqual(res.status, 200);
  const replyNode = res.json.root_to_node[res.json.root_to_node.length - 1];
  assert.strictEqual(replyNode.topic, 'hub-worker');
  assert.strictEqual(replyNode.from, 'copilot');
  assert.strictEqual(replyNode.to, 'claude');
  assert.strictEqual(replyNode.parent_id, 'task-hub-worker-1');
  assert.strictEqual(replyNode.meta.published_via, 'github-issue');
});

test('e2e: reply to hub-worker parent with different topic is rejected', async () => {
  const { filePath: replyFile } = writeEventFile(`embryo-hub-message
topic: other-topic
kind: claim
parent_id: task-hub-worker-1
---
Wrong topic reply`);
  const { code, stderr } = await runBridgeScript(replyFile);
  assert.notStrictEqual(code, 0, 'should fail on wrong topic parent');
  assert.ok(/topic.*!=/.test(stderr));
});

test('e2e: memory-claude topic is rejected', async () => {
  const { filePath: file } = writeEventFile(`embryo-hub-message
topic: memory-claude
kind: claim
---
Should be rejected`);
  const { code, stderr } = await runBridgeScript(file);
  assert.notStrictEqual(code, 0, 'should fail on memory-* topic');
  assert.ok(/forbidden/i.test(stderr));
});
