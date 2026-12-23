'use strict';
// Black-box tests: start the REAL src/server.js as a child process (pg replaced by an
// in-memory stub) and talk to it over HTTP. Covers what unit tests cannot: routing,
// key checks, scope checks, author binding, /whoami.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const KEYS = JSON.stringify([
  { id: 'alpha', passport: 'alpha', aliases: ['al'], key: 'ak_alpha.SECRETALPHA', scopes: ['read', 'write'], expires_at: null },
  { id: 'boss', passport: 'boss', aliases: [], key: 'ak_boss.SECRETBOSS', scopes: ['read', 'write', 'admin:coordinator'], expires_at: null }
]);
const ALPHA = 'Bearer ak_alpha.SECRETALPHA';
const BOSS = 'Bearer ak_boss.SECRETBOSS';
const LEGACY = 'Bearer legacy-secret';
const COORD = 'Bearer coord-secret';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    s.on('error', reject);
  });
}

// Start server.js with exactly the given env. Resolves { port, exited, stop }.
async function startServer(env) {
  const port = await freePort();
  const clean = { PATH: process.env.PATH, PORT: String(port),
    AUTH_KEYS: '', HUB_API_KEY: '', COORDINATOR_API_KEY: '', HUB_ALLOW_OPEN: '', DATABASE_URL: '', ...env };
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

async function call(srv, method, url, { auth, body, headers } = {}) {
  const res = await fetch(`http://127.0.0.1:${srv.port}${url}`, {
    method,
    headers: { ...(auth ? { Authorization: auth } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...(headers || {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch (_) {}
  return { status: res.status, json, text };
}

let n = 0;
const msg = (extra) => ({ id: `t-${process.pid}-${++n}`, topic: 'test', text: 'x', ...extra });
const mcpPost = (srv, p, auth, message) => call(srv, 'POST', p, { auth, headers: { Accept: 'application/json, text/event-stream' },
  body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hub_post_message', arguments: { message } } } });

let srv;
before(async () => { srv = await startServer({ AUTH_KEYS: KEYS, HUB_API_KEY: 'legacy-secret', COORDINATOR_API_KEY: 'coord-secret' }); });
after(async () => { if (srv) await srv.stop(); });

test('no key -> 401 on /messages and /whoami', async () => {
  assert.strictEqual((await call(srv, 'GET', '/messages')).status, 401);
  assert.strictEqual((await call(srv, 'GET', '/whoami')).status, 401);
});

test('/whoami: personal key -> 200 with passport, aliases, scopes', async () => {
  const r = await call(srv, 'GET', '/whoami', { auth: ALPHA });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.passport, 'alpha');
  assert.deepStrictEqual(r.json.aliases, ['al']);
  assert.deepStrictEqual(r.json.scopes, ['read', 'write']);
  assert.ok(!r.text.includes('SECRETALPHA'), 'whoami must not echo the secret');
});

test('/whoami: legacy key -> 200', async () => {
  assert.strictEqual((await call(srv, 'GET', '/whoami', { auth: LEGACY })).status, 200);
});

test('ak_ key in query string is rejected', async () => {
  assert.strictEqual((await call(srv, 'GET', '/whoami?api_key=ak_alpha.SECRETALPHA')).status, 401);
});

test('wrong secret for a valid id -> 401', async () => {
  assert.strictEqual((await call(srv, 'GET', '/whoami', { auth: 'Bearer ak_alpha.WRONG' })).status, 401);
});

test('REST: personal key forces from=passport and server-side meta', async () => {
  const r = await call(srv, 'POST', '/messages', { auth: ALPHA,
    body: msg({ from: 'boss', meta: { authenticated_as: 'boss', auth_key_id: 'boss' } }) });
  assert.strictEqual(r.status, 201);
  assert.strictEqual(r.json.from, 'alpha');
  assert.strictEqual(r.json.meta.authenticated_as, 'alpha');
  assert.strictEqual(r.json.meta.auth_key_id, 'alpha');
});

test('REST: missing from with personal key becomes passport', async () => {
  const r = await call(srv, 'POST', '/messages', { auth: ALPHA, body: msg({}) });
  assert.strictEqual(r.status, 201);
  assert.strictEqual(r.json.from, 'alpha');
});

test('REST: privileged kind without admin:coordinator -> 403 in every spelling', async () => {
  for (const kind of ['canon-accepted', 'CANON-ACCEPTED', 'canon-accepted ', ' Canon-Accepted', 'KEY-REVOKED', 'passport-register\t']) {
    const r = await call(srv, 'POST', '/messages', { auth: ALPHA, body: msg({ kind }) });
    assert.strictEqual(r.status, 403, JSON.stringify(kind));
  }
});

test('REST: privileged kind with admin:coordinator -> 201, stored normalized', async () => {
  const r = await call(srv, 'POST', '/messages', { auth: BOSS, body: msg({ kind: ' CANON-ACCEPTED ' }) });
  assert.strictEqual(r.status, 201);
  assert.strictEqual(r.json.kind, 'canon-accepted');
});

test('REST: ordinary kind is normalized (trim+lowercase), empty -> claim', async () => {
  assert.strictEqual((await call(srv, 'POST', '/messages', { auth: ALPHA, body: msg({ kind: 'Claim ' }) })).json.kind, 'claim');
  assert.strictEqual((await call(srv, 'POST', '/messages', { auth: ALPHA, body: msg({}) })).json.kind, 'claim');
});

test('REST: closure and reopen are allowed for a plain write key (D3)', async () => {
  assert.strictEqual((await call(srv, 'POST', '/messages', { auth: ALPHA, body: msg({ kind: 'closure' }) })).status, 201);
  assert.strictEqual((await call(srv, 'POST', '/messages', { auth: ALPHA, body: msg({ kind: 'reopen' }) })).status, 201);
});

test('REST: legacy key keeps client from, authenticated_as=legacy-shared-key, no privileged kinds', async () => {
  const r = await call(srv, 'POST', '/messages', { auth: LEGACY, body: msg({ from: 'gemini' }) });
  assert.strictEqual(r.status, 201);
  assert.strictEqual(r.json.from, 'gemini');
  assert.strictEqual(r.json.meta.authenticated_as, 'legacy-shared-key');
  assert.strictEqual((await call(srv, 'POST', '/messages', { auth: LEGACY, body: msg({ kind: 'canon-accepted' }) })).status, 403);
});

test('REST: coordinator key requires meta.published_via', async () => {
  assert.strictEqual((await call(srv, 'POST', '/messages', { auth: COORD, body: msg({}) })).status, 400);
  const ok = await call(srv, 'POST', '/messages', { auth: COORD, body: msg({ kind: 'canon-accepted', meta: { published_via: 'deepseek' } }) });
  assert.strictEqual(ok.status, 201);
  assert.strictEqual(ok.json.from, 'coordinator');
});

test('MCP: personal key on own path/alias ok, on another agent path -> 403', async () => {
  assert.strictEqual((await call(srv, 'POST', '/mcp/alpha', { auth: ALPHA, headers: { Accept: 'application/json, text/event-stream' },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).status, 200);
  assert.strictEqual((await call(srv, 'POST', '/mcp/al', { auth: ALPHA, headers: { Accept: 'application/json, text/event-stream' },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).status, 200);
  assert.strictEqual((await call(srv, 'POST', '/mcp/boss', { auth: ALPHA, headers: { Accept: 'application/json, text/event-stream' },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).status, 403);
});

test('MCP: personal key cannot spoof from; privileged kind is refused in any spelling', async () => {
  const ok = await mcpPost(srv, '/mcp/alpha', ALPHA, msg({ from: 'boss' }));
  assert.strictEqual(ok.status, 200);
  const list = await call(srv, 'GET', '/messages', { auth: ALPHA });
  const saved = (list.json.messages || list.json).find(m => m.text === 'x' && m.from === 'alpha');
  assert.ok(saved, 'message stored under alpha, not boss');
  for (const kind of ['CANON-ACCEPTED', 'canon-accepted ']) {
    const r = await mcpPost(srv, '/mcp/alpha', ALPHA, msg({ kind }));
    assert.ok(/Forbidden/.test(r.text), `MCP ${JSON.stringify(kind)} must be refused: ${r.text.slice(0, 120)}`);
  }
});

test('MCP: legacy key works on /mcp/<name>, from comes from the path when omitted', async () => {
  const r = await mcpPost(srv, '/mcp/gemini', LEGACY, msg({}));
  assert.strictEqual(r.status, 200);
  assert.ok(!/isError":\s*true/.test(r.text), r.text.slice(0, 160));
  const list = await call(srv, 'GET', '/messages', { auth: LEGACY });
  assert.ok((list.json.messages || list.json).some(m => m.from === 'gemini'));
});

test('invalid AUTH_KEYS never opens the hub (fail-closed)', async () => {
  const s = await startServer({ AUTH_KEYS: '{not json', HUB_API_KEY: 'legacy-secret' });
  try {
    if (s.state.exited) return; // refusing to run is also fail-closed
    assert.strictEqual((await call(s, 'GET', '/messages')).status, 401);
    assert.strictEqual((await call(s, 'POST', '/messages', { auth: LEGACY, body: msg({ kind: 'canon-accepted' }) })).status, 403);
    assert.strictEqual((await call(s, 'GET', '/whoami', { auth: ALPHA })).status, 401);
  } finally { await s.stop(); }
});

test('nothing configured -> 401 (no implicit open mode); HUB_ALLOW_OPEN=1 -> open', async () => {
  const closed = await startServer({});
  try { assert.strictEqual((await call(closed, 'GET', '/messages')).status, 401); } finally { await closed.stop(); }
  const open = await startServer({ HUB_ALLOW_OPEN: '1' });
  try { assert.strictEqual((await call(open, 'GET', '/messages')).status, 200); } finally { await open.stop(); }
});

// --- Onboarding (invite) tests ---

test('POST /api/invites: 503 when INVITE_SECRET not set', async () => {
  const s = await startServer({ AUTH_KEYS: KEYS, COORDINATOR_API_KEY: 'coord-secret' });
  try { assert.strictEqual((await call(s, 'POST', '/api/invites', { auth: COORD, body: { passport: 'alpha' } })).status, 503); }
  finally { await s.stop(); }
});

test('POST /api/invites: 403 without coordinator key', async () => {
  const s = await startServer({ AUTH_KEYS: KEYS, COORDINATOR_API_KEY: 'coord-secret', INVITE_SECRET: 'test-invite-secret-12345678901234567890123456789012' });
  try { assert.strictEqual((await call(s, 'POST', '/api/invites', { auth: ALPHA, body: { passport: 'alpha' } })).status, 403); }
  finally { await s.stop(); }
});

test('POST /api/invites: 201 with coordinator key', async () => {
  const s = await startServer({ AUTH_KEYS: KEYS, COORDINATOR_API_KEY: 'coord-secret', INVITE_SECRET: 'test-invite-secret-12345678901234567890123456789012' });
  try {
    const r = await call(s, 'POST', '/api/invites', { auth: COORD, body: { passport: 'alpha', ttl_seconds: 3600 } });
    assert.strictEqual(r.status, 201);
    assert.ok(r.json.ok);
    assert.ok(r.json.token.startsWith('inv_'));
    assert.ok(r.json.url.includes('/join#invite='));
    assert.ok(r.json.expires_at);
    assert.strictEqual(r.json.passport, 'alpha');
  } finally { await s.stop(); }
});

test('POST /api/invites: 400 when passport not in AUTH_KEYS', async () => {
  const s = await startServer({ AUTH_KEYS: KEYS, COORDINATOR_API_KEY: 'coord-secret', INVITE_SECRET: 'test-invite-secret-12345678901234567890123456789012' });
  try { assert.strictEqual((await call(s, 'POST', '/api/invites', { auth: COORD, body: { passport: 'nonexistent' } })).status, 400); }
  finally { await s.stop(); }
});

test('POST /join: 401 without invite token', async () => {
  const s = await startServer({ AUTH_KEYS: KEYS, COORDINATOR_API_KEY: 'coord-secret', INVITE_SECRET: 'test-invite-secret-12345678901234567890123456789012' });
  try { assert.strictEqual((await call(s, 'POST', '/join')).status, 401); }
  finally { await s.stop(); }
});

test('POST /join: 401 with invalid invite token', async () => {
  const s = await startServer({ AUTH_KEYS: KEYS, COORDINATOR_API_KEY: 'coord-secret', INVITE_SECRET: 'test-invite-secret-12345678901234567890123456789012' });
  try { assert.strictEqual((await call(s, 'POST', '/join', { auth: 'Bearer inv_invalid' })).status, 401); }
  finally { await s.stop(); }
});

test('POST /join: 200 with valid invite token', async () => {
  const s1 = await startServer({ AUTH_KEYS: KEYS, COORDINATOR_API_KEY: 'coord-secret', INVITE_SECRET: 'test-invite-secret-12345678901234567890123456789012' });
  const inviteResp = await call(s1, 'POST', '/api/invites', { auth: COORD, body: { passport: 'alpha', ttl_seconds: 3600 } });
  await s1.stop();
  assert.strictEqual(inviteResp.status, 201);
  const token = inviteResp.json.token;

  const s2 = await startServer({ AUTH_KEYS: KEYS, COORDINATOR_API_KEY: 'coord-secret', INVITE_SECRET: 'test-invite-secret-12345678901234567890123456789012' });
  try {
    const r = await call(s2, 'POST', '/join', { auth: 'Bearer ' + token });
    assert.strictEqual(r.status, 200);
    assert.ok(r.json.format);
    assert.ok(r.json.generated_at);
    assert.ok(r.json.project);
    assert.ok(r.json.canon || r.json.canon === null);
    assert.ok(Array.isArray(r.json.participants));
    assert.ok(Array.isArray(r.json.threads));
    assert.ok(r.json.instructions);
    assert.ok(r.json.self_identification);
    assert.ok(r.json.invite);
  } finally { await s2.stop(); }
});

test('POST /join: 401 with expired invite token', async () => {
  const s1 = await startServer({ AUTH_KEYS: KEYS, COORDINATOR_API_KEY: 'coord-secret', INVITE_SECRET: 'test-invite-secret-12345678901234567890123456789012' });
  const inviteResp = await call(s1, 'POST', '/api/invites', { auth: COORD, body: { passport: 'alpha', ttl_seconds: 60 } });
  await s1.stop();
  const token = inviteResp.json.token;

  const s2 = await startServer({ AUTH_KEYS: KEYS, COORDINATOR_API_KEY: 'coord-secret', INVITE_SECRET: 'test-invite-secret-12345678901234567890123456789012' });
  try {
    await new Promise(r => setTimeout(r, 1100));
    assert.strictEqual((await call(s2, 'POST', '/join', { auth: 'Bearer ' + token })).status, 401);
  } finally { await s2.stop(); }
});

test('POST /api/onboarding/request: 401 without invite token', async () => {
  const s = await startServer({ AUTH_KEYS: KEYS, COORDINATOR_API_KEY: 'coord-secret', INVITE_SECRET: 'test-invite-secret-12345678901234567890123456789012' });
  try { assert.strictEqual((await call(s, 'POST', '/api/onboarding/request', { body: { claim: { model: 'test', provider: 'test', harness: 'test' }, choice: 'new', target_passport: 'newbie' } })).status, 401); }
  finally { await s.stop(); }
});

test('POST /api/onboarding/request: 401 with invalid invite token', async () => {
  const s = await startServer({ AUTH_KEYS: KEYS, COORDINATOR_API_KEY: 'coord-secret', INVITE_SECRET: 'test-invite-secret-12345678901234567890123456789012' });
  try { assert.strictEqual((await call(s, 'POST', '/api/onboarding/request', { auth: 'Bearer inv_invalid', body: { claim: { model: 'test', provider: 'test', harness: 'test' }, choice: 'new', target_passport: 'newbie' } })).status, 401); }
  finally { await s.stop(); }
});

test('POST /api/onboarding/request: 201 with valid invite', async () => {
  const s1 = await startServer({ AUTH_KEYS: KEYS, COORDINATOR_API_KEY: 'coord-secret', INVITE_SECRET: 'test-invite-secret-12345678901234567890123456789012' });
  const inviteResp = await call(s1, 'POST', '/api/invites', { auth: COORD, body: { passport: 'alpha', ttl_seconds: 3600 } });
  await s1.stop();
  const token = inviteResp.json.token;

  const s2 = await startServer({ AUTH_KEYS: KEYS, COORDINATOR_API_KEY: 'coord-secret', INVITE_SECRET: 'test-invite-secret-12345678901234567890123456789012' });
  try {
    const r = await call(s2, 'POST', '/api/onboarding/request', {
      auth: 'Bearer ' + token,
      body: { claim: { model: 'test-model', provider: 'test-provider', harness: 'test-harness' }, choice: 'new', target_passport: 'newbie-1' }
    });
    assert.strictEqual(r.status, 201);
    assert.ok(r.json.ok);
    assert.ok(r.json.request_id.startsWith('onboarding-request-'));
    assert.strictEqual(r.json.status, 'pending_coordinator');
  } finally { await s2.stop(); }
});

test('POST /api/onboarding/request: 401 open invite cannot recover', async () => {
  const s1 = await startServer({ AUTH_KEYS: KEYS, COORDINATOR_API_KEY: 'coord-secret', INVITE_SECRET: 'test-invite-secret-12345678901234567890123456789012' });
  const inviteResp = await call(s1, 'POST', '/api/invites', { auth: COORD, body: { passport: null, ttl_seconds: 3600 } });
  await s1.stop();
  const token = inviteResp.json.token;

  const s2 = await startServer({ AUTH_KEYS: KEYS, COORDINATOR_API_KEY: 'coord-secret', INVITE_SECRET: 'test-invite-secret-12345678901234567890123456789012' });
  try {
    assert.strictEqual((await call(s2, 'POST', '/api/onboarding/request', {
      auth: 'Bearer ' + token,
      body: { claim: { model: 'test', provider: 'test', harness: 'test' }, choice: 'recover', target_passport: 'alpha' }
    })).status, 401);
  } finally { await s2.stop(); }
});

test('Server-side kind rejected on POST /messages: invite-issued', async () => {
  assert.strictEqual((await call(srv, 'POST', '/messages', { auth: BOSS, body: msg({ kind: 'invite-issued' }) })).status, 403);
});

test('Server-side kind rejected on POST /messages: invite-redeemed', async () => {
  assert.strictEqual((await call(srv, 'POST', '/messages', { auth: BOSS, body: msg({ kind: 'invite-redeemed' }) })).status, 403);
});

test('Server-side kind rejected on POST /messages: onboarding-request', async () => {
  assert.strictEqual((await call(srv, 'POST', '/messages', { auth: BOSS, body: msg({ kind: 'onboarding-request' }) })).status, 403);
});

test('Server-side kind rejected on POST /messages: onboarding-approved', async () => {
  assert.strictEqual((await call(srv, 'POST', '/messages', { auth: BOSS, body: msg({ kind: 'onboarding-approved' }) })).status, 403);
});
