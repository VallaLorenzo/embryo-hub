'use strict';
// Black-box tests: start the REAL src/server.js as a child process (pg replaced by an
// in-memory stub) and talk to it over HTTP. Covers what unit tests cannot: routing,
// key checks, scope checks, author binding, /whoami.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { createInviteToken, verifyInviteToken } = require('./invite.js');

const ROOT = path.join(__dirname, '..');
const KEYS = JSON.stringify([
  { id: 'alpha', passport: 'alpha', aliases: ['al'], key: 'ak_alpha.SECRETALPHA', scopes: ['read', 'write'], expires_at: null },
  { id: 'boss', passport: 'boss', aliases: [], key: 'ak_boss.SECRETBOSS', scopes: ['read', 'write', 'admin:coordinator'], expires_at: null }
]);
const ALPHA = 'Bearer ak_alpha.SECRETALPHA';
const BOSS = 'Bearer ak_boss.SECRETBOSS';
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
    AUTH_KEYS: '', COORDINATOR_API_KEY: '', HUB_ALLOW_OPEN: '', DATABASE_URL: '', INVITE_SECRET: '', ...env };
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
  return { status: res.status, json, text, contentType: res.headers.get('content-type') || '' };
}

let n = 0;
const msg = (extra) => ({ id: `t-${process.pid}-${++n}`, topic: 'test', text: 'x', ...extra });
const mcpPost = (srv, p, auth, message) => call(srv, 'POST', p, { auth, headers: { Accept: 'application/json, text/event-stream' },
  body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hub_post_message', arguments: { message } } } });

let srv;
before(async () => { srv = await startServer({ AUTH_KEYS: KEYS, COORDINATOR_API_KEY: 'coord-secret' }); });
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

test('/whoami: HUB_API_KEY value -> 401', async () => {
  assert.strictEqual((await call(srv, 'GET', '/whoami', { auth: 'Bearer legacy-secret' })).status, 401);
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

test('REST: HUB_API_KEY value in Authorization: Bearer -> 401', async () => {
  assert.strictEqual((await call(srv, 'POST', '/messages', { auth: 'Bearer legacy-secret', body: msg({}) })).status, 401);
});

test('REST: coordinator key requires meta.published_via', async () => {
  assert.strictEqual((await call(srv, 'POST', '/messages', { auth: COORD, body: msg({}) })).status, 400);
  const ok = await call(srv, 'POST', '/messages', { auth: COORD, body: msg({ kind: 'canon-accepted', meta: { published_via: 'deepseek' } }) });
  assert.strictEqual(ok.status, 201);
  assert.strictEqual(ok.json.from, 'coordinator');
});

// --- Coordinator bootstrap entry point (initial instructions) ---

async function bootstrapServer() {
  return await startServer({ AUTH_KEYS: KEYS, COORDINATOR_API_KEY: 'coord-secret' });
}

test('GET /api/coordinator/bootstrap: 401 without coordinator key', async () => {
  const s = await bootstrapServer();
  try {
    assert.strictEqual((await call(s, 'GET', '/api/coordinator/bootstrap')).status, 401);
    assert.strictEqual((await call(s, 'GET', '/api/coordinator/bootstrap', { auth: ALPHA })).status, 401);
  } finally { await s.stop(); }
});

test('GET /api/coordinator/bootstrap: 200 with coordinator key, returns instructions + state', async () => {
  const s = await bootstrapServer();
  try {
    await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ text: 'bootstrap claim one' }) });
    await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ text: 'bootstrap claim two' }) });
    const r = await call(s, 'GET', '/api/coordinator/bootstrap', { auth: COORD });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.json.passport.role, 'coordinator');
    assert.strictEqual(r.json.passport.version, 'v0.1-bootstrap');
    assert.deepStrictEqual(r.json.passport.prohibitions, ['no_canon_mutation', 'no_thread_close']);
    assert.ok(typeof r.json.instructions === 'string' && r.json.instructions.length > 0);
    assert.ok(typeof r.json.task === 'string' && r.json.task.length > 0);
    assert.deepStrictEqual(r.json.output_contract.format, 'json');
    assert.ok(Array.isArray(r.json.output_contract.sections));
    assert.deepStrictEqual(r.json.output_contract.sections, ['summary', 'open_questions', 'conflicts', 'recommendations', 'citations']);
    assert.ok(Array.isArray(r.json.state.threads_summary));
    assert.ok(Array.isArray(r.json.state.recent_events));
    assert.strictEqual(r.json.state.recent_events.length, 2);
    assert.strictEqual(r.json.state.recent_events[0].text, 'bootstrap claim two');
    assert.strictEqual(r.json.state.recent_events[1].text, 'bootstrap claim one');
    assert.ok(typeof r.json.state.generated_at === 'string');
    assert.strictEqual(typeof r.json.state.meta.messages_total, 'number');
    assert.strictEqual(r.json.state.meta.messages_total, 2);
  } finally { await s.stop(); }
});

test('GET /api/organs/coordinator/bundle: alias returns the same package', async () => {
  const s = await bootstrapServer();
  try {
    const r = await call(s, 'GET', '/api/organs/coordinator/bundle', { auth: COORD });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.json.passport.role, 'coordinator');
    assert.ok(typeof r.json.instructions === 'string');
    assert.ok(Array.isArray(r.json.state.recent_events));
  } finally { await s.stop(); }
});

test('GET /api/coordinator/bootstrap: limit clamps recent_events', async () => {
  const s = await bootstrapServer();
  try {
    await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ text: 'limit-one' }) });
    const m2 = await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ text: 'limit-two' }) });
    const r = await call(s, 'GET', '/api/coordinator/bootstrap?limit=2', { auth: COORD });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.json.state.recent_events.length, 2);
    assert.strictEqual(r.json.state.recent_events[0].id, m2.json.id);
    assert.strictEqual(r.json.state.recent_events[1].text, 'limit-one');
  } finally { await s.stop(); }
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

test('MCP: HUB_API_KEY value in Authorization: Bearer -> 401', async () => {
  const r = await mcpPost(srv, '/mcp/gemini', 'Bearer legacy-secret', msg({}));
  assert.strictEqual(r.status, 401);
});

test('invalid AUTH_KEYS never opens the hub (fail-closed)', async () => {
  const s = await startServer({ AUTH_KEYS: '{not json' });
  try {
    if (s.state.exited) return; // refusing to run is also fail-closed
    assert.strictEqual((await call(s, 'GET', '/messages')).status, 401);
    assert.strictEqual((await call(s, 'POST', '/messages', { auth: 'Bearer legacy-secret', body: msg({ kind: 'canon-accepted' }) })).status, 401);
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

const INVITE_SECRET = 'test-invite-secret-12345678901234567890123456789012';
const ONBOARD_ENV = { AUTH_KEYS: KEYS, COORDINATOR_API_KEY: 'coord-secret', INVITE_SECRET };
const CANON_TEXT = 'Тестовый текст канона 0.1.1 (только для тестов).';
const sha256hex = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

// Invite token minted directly with the same secret the server is started with.
function mintInvite(passport, extra = {}) {
  return createInviteToken({ passport, ttl_seconds: 3600, secret: INVITE_SECRET, ...extra });
}

let seedSeq = 0;
// Seed canon-accepted + proposal into the server's in-memory store through the public API.
async function seedCanon(srv, { corruptHash = false, missingProposal = false } = {}) {
  const n = ++seedSeq;
  const proposalId = `canon-proposal-${process.pid}-${n}`;
  if (!missingProposal) {
    const p = await call(srv, 'POST', '/messages', { auth: ALPHA, body: { id: proposalId, topic: 'canon', kind: 'claim', text: CANON_TEXT } });
    assert.strictEqual(p.status, 201, p.text);
  }
  const hash = sha256hex(corruptHash ? CANON_TEXT + ' tampered' : CANON_TEXT);
  const accepted = await call(srv, 'POST', '/messages', { auth: BOSS, body: {
    id: `canon-accepted-${process.pid}-${n}`, topic: 'canon', kind: 'canon-accepted', text: 'Канон версии 0.1.1 принят.',
    meta: { proposal_id: proposalId, content_sha256: hash, version: '0.1.1' }
  } });
  assert.strictEqual(accepted.status, 201, accepted.text);
  return { proposalId, acceptedId: accepted.json.id };
}

test('Onboarding endpoints: 503 when INVITE_SECRET is not set (fail-closed)', async () => {
  const s = await startServer({ AUTH_KEYS: KEYS, COORDINATOR_API_KEY: 'coord-secret' });
  try {
    assert.strictEqual((await call(s, 'POST', '/api/invites', { auth: COORD, body: { passport: 'alpha' } })).status, 503);
    assert.strictEqual((await call(s, 'POST', '/join', { auth: 'Bearer ' + mintInvite('alpha').token })).status, 503);
    assert.strictEqual((await call(s, 'POST', '/api/onboarding/request', {
      auth: 'Bearer ' + mintInvite('alpha').token,
      body: { claim: { model: 'm', provider: 'p', harness: 'h' }, choice: 'recover', target_passport: 'alpha' }
    })).status, 503);
  } finally { await s.stop(); }
});

test('POST /api/invites: 401 without coordinator key', async () => {
  const s = await startServer(ONBOARD_ENV);
  try {
    assert.strictEqual((await call(s, 'POST', '/api/invites', { body: { passport: 'alpha' } })).status, 401);
    assert.strictEqual((await call(s, 'POST', '/api/invites', { auth: ALPHA, body: { passport: 'alpha' } })).status, 401);
  } finally { await s.stop(); }
});

test('POST /api/invites: 201 with coordinator key; public link; invite-issued event without token or secret', async () => {
  const s = await startServer(ONBOARD_ENV);
  try {
    const r = await call(s, 'POST', '/api/invites', { auth: COORD, body: { passport: 'alpha', ttl_seconds: 3600, note: 'for tests' } });
    assert.strictEqual(r.status, 201, r.text);
    assert.ok(r.json.token.startsWith('inv_'));
    assert.strictEqual(r.json.token.split('.').length, 4);
    assert.strictEqual(r.json.passport, 'alpha');
    assert.strictEqual(r.json.url, `https://embryo-hub.onrender.com/join#invite=${r.json.token}`);
    const exp = Number(r.json.token.split('.')[1]);
    assert.strictEqual(r.json.expires_at, new Date(exp * 1000).toISOString());
    assert.ok(exp > Math.floor(Date.now() / 1000));

    // audit event: same nonce as the token, append-only, no token/signature/secret inside
    const list = await call(s, 'GET', '/messages', { auth: ALPHA });
    const events = (list.json.messages || []).filter(m => m.kind === 'invite-issued');
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].id, `invite-issued-${r.json.nonce}`);
    assert.strictEqual(events[0].id, `invite-issued-${r.json.token.split('.')[0].slice(4)}`);
    assert.strictEqual(events[0].meta.nonce, r.json.nonce);
    assert.ok(!JSON.stringify(events[0]).includes(r.json.token), 'token must not be stored in events');
    assert.ok(!JSON.stringify(events[0]).includes(INVITE_SECRET), 'secret must not be stored in events');
    assert.ok(!list.text.includes(r.json.token), 'token must not appear in message listing');
  } finally { await s.stop(); }
});

test('POST /api/invites: alias resolves to the canonical passport', async () => {
  const s = await startServer(ONBOARD_ENV);
  try {
    const r = await call(s, 'POST', '/api/invites', { auth: COORD, body: { passport: 'al', ttl_seconds: 3600 } });
    assert.strictEqual(r.status, 201, r.text);
    assert.strictEqual(r.json.passport, 'alpha');
    assert.strictEqual(r.json.token.split('.')[2], 'alpha');
    assert.strictEqual(verifyInviteToken(r.json.token, INVITE_SECRET, new Date()).passport, 'alpha');
  } finally { await s.stop(); }
});

test('POST /api/invites: 400 when passport not in AUTH_KEYS', async () => {
  const s = await startServer(ONBOARD_ENV);
  try { assert.strictEqual((await call(s, 'POST', '/api/invites', { auth: COORD, body: { passport: 'nonexistent' } })).status, 400); }
  finally { await s.stop(); }
});

test('POST /api/invites: 400 for invalid ttl_seconds', async () => {
  const s = await startServer(ONBOARD_ENV);
  try {
    for (const ttl of [30, 604801, 3600.5, '3600']) {
      const r = await call(s, 'POST', '/api/invites', { auth: COORD, body: { passport: 'alpha', ttl_seconds: ttl } });
      assert.strictEqual(r.status, 400, JSON.stringify(ttl) + ': ' + r.text);
    }
  } finally { await s.stop(); }
});

test('POST /api/invites: open invite (passport null) -> 201 with "-" passport part', async () => {
  const s = await startServer(ONBOARD_ENV);
  try {
    const r = await call(s, 'POST', '/api/invites', { auth: COORD, body: { passport: null, ttl_seconds: 3600 } });
    assert.strictEqual(r.status, 201, r.text);
    assert.strictEqual(r.json.passport, null);
    assert.strictEqual(r.json.token.split('.')[2], '-');
  } finally { await s.stop(); }
});

test('GET /join: 200 HTML page (not swallowed by static files)', async () => {
  const s = await startServer(ONBOARD_ENV);
  try {
    const r = await call(s, 'GET', '/join');
    assert.strictEqual(r.status, 200);
    assert.ok(/text\/html/.test(r.contentType), r.contentType);
    assert.ok(r.text.includes('<title>Присоединиться к embryo-hub</title>'));
    assert.ok(r.text.includes('invite='));
  } finally { await s.stop(); }
});

test('join.html: fragment parser reads #invite=... and ?invite=... tokens', async () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'join.html'), 'utf8');
  const m = html.match(/fragment\.match\(\s*(\/[^\n]+?\/)\s*\)/);
  assert.ok(m, 'fragment regex must be present in join.html');
  const re = new Function('return ' + m[1])();
  assert.strictEqual('#invite=abc.def'.match(re)[1], 'abc.def');
  assert.strictEqual('?invite=abc'.match(re)[1], 'abc');
  assert.strictEqual('#x=1&invite=abc&y=2'.match(re)[1], 'abc');
  assert.strictEqual('#other=1'.match(re), null);
  assert.strictEqual(''.match(re), null);
  // the exact link format the server generates must be parseable
  const token = mintInvite('alpha').token;
  const link = `https://embryo-hub.onrender.com/join#invite=${token}`;
  assert.strictEqual(new URL(link).hash.match(re)[1], token);
  assert.ok(!/\.innerHTML\s*=/.test(html), 'join.html must not assign via innerHTML');
});

test('POST /join: 401 without invite token, with invalid token and with expired token', async () => {
  const s = await startServer(ONBOARD_ENV);
  const expired = mintInvite('alpha', { ttl_seconds: 60, now: new Date(Date.now() - 2 * 3600 * 1000) });
  try {
    assert.strictEqual((await call(s, 'POST', '/join')).status, 401);
    assert.strictEqual((await call(s, 'POST', '/join', { auth: 'Bearer inv_invalid' })).status, 401);
    assert.strictEqual((await call(s, 'POST', '/join', { auth: 'Bearer ' + expired.token })).status, 401);
    assert.strictEqual((await call(s, 'POST', '/join', { auth: ALPHA })).status, 401);
  } finally { await s.stop(); }
});

test('POST /join: 200 valid invite returns whitelisted package with verified canon', async () => {
  const s = await startServer(ONBOARD_ENV);
  try {
    const { proposalId, acceptedId } = await seedCanon(s);
    // a foreign message whose text must never leak into the package
    await call(s, 'POST', '/messages', { auth: ALPHA, body: { topic: 'work', text: 'FOREIGN-SECRET-TEXT' } });
    const invite = mintInvite('alpha');
    const r = await call(s, 'POST', '/join', { auth: 'Bearer ' + invite.token });
    assert.strictEqual(r.status, 200, r.text);
    const pkg = r.json;
    assert.strictEqual(pkg.format, 'json');
    assert.ok(pkg.generated_at && pkg.project && pkg.instructions);
    // canon projection: text comes from the proposal message, confirmed by content_sha256
    assert.strictEqual(pkg.canon.text, CANON_TEXT);
    assert.strictEqual(pkg.canon.version, '0.1.1');
    assert.strictEqual(pkg.canon.accepted_id, acceptedId);
    assert.strictEqual(pkg.canon.proposal_id, proposalId);
    assert.strictEqual(pkg.canon.content_sha256, sha256hex(CANON_TEXT));
    // invite info comes from the verified token
    assert.strictEqual(pkg.invite.bound_passport, 'alpha');
    assert.strictEqual(pkg.invite.expires_at, new Date(invite.exp * 1000).toISOString());
    // participants map: no keys, key ids or scopes
    const alpha = pkg.participants.find(p => p.passport === 'alpha');
    assert.ok(alpha, 'alpha must be in participants');
    assert.deepStrictEqual(alpha.aliases, ['al']);
    assert.strictEqual(alpha.status, 'active');
    assert.ok(!('key' in alpha) && !('scopes' in alpha) && !('key_id' in alpha));
    // threads: metadata only
    for (const t of pkg.threads) {
      assert.strictEqual(typeof t.thread_status, 'string');
      assert.ok(!('text' in t) && !('recent_events' in t));
    }
    // whitelist: no foreign texts, no recent_events, no secrets
    assert.ok(!('recent_events' in pkg));
    assert.ok(!('digests' in pkg));
    assert.ok(!r.text.includes('FOREIGN-SECRET-TEXT'));
    assert.ok(!r.text.includes('SECRETALPHA'));
    assert.ok(!r.text.includes(INVITE_SECRET));
    assert.deepStrictEqual(pkg.self_identification.fields, ['model', 'provider', 'harness']);
    assert.deepStrictEqual(pkg.self_identification.choices, ['new', 'continue', 'recover']);
  } finally { await s.stop(); }
});

test('POST /join: 503 when canon-accepted is missing', async () => {
  const s = await startServer(ONBOARD_ENV);
  try { assert.strictEqual((await call(s, 'POST', '/join', { auth: 'Bearer ' + mintInvite('alpha').token })).status, 503); }
  finally { await s.stop(); }
});

test('POST /join: 503 when canon content hash does not match meta.content_sha256', async () => {
  const s = await startServer(ONBOARD_ENV);
  try {
    await seedCanon(s, { corruptHash: true });
    assert.strictEqual((await call(s, 'POST', '/join', { auth: 'Bearer ' + mintInvite('alpha').token })).status, 503);
  } finally { await s.stop(); }
});

test('POST /join: 503 when the referenced canon proposal message is missing', async () => {
  const s = await startServer(ONBOARD_ENV);
  try {
    await seedCanon(s, { missingProposal: true });
    assert.strictEqual((await call(s, 'POST', '/join', { auth: 'Bearer ' + mintInvite('alpha').token })).status, 503);
  } finally { await s.stop(); }
});

test('POST /api/onboarding/request: 401 without invite token and with invalid token', async () => {
  const s = await startServer(ONBOARD_ENV);
  const body = { claim: { model: 'm', provider: 'p', harness: 'h' }, choice: 'new', target_passport: 'newbie-1' };
  try {
    assert.strictEqual((await call(s, 'POST', '/api/onboarding/request', { body })).status, 401);
    assert.strictEqual((await call(s, 'POST', '/api/onboarding/request', { auth: 'Bearer inv_invalid', body })).status, 401);
    assert.strictEqual((await call(s, 'POST', '/api/onboarding/request', { auth: ALPHA, body })).status, 401);
  } finally { await s.stop(); }
});

test('POST /api/onboarding/request: 400 for empty claim fields, bad slug and bad choice', async () => {
  const s = await startServer(ONBOARD_ENV);
  const auth = 'Bearer ' + mintInvite(null).token;
  const good = { model: 'm', provider: 'p', harness: 'h' };
  try {
    for (const claim of [{ model: '', provider: 'p', harness: 'h' }, { model: '   ', provider: 'p', harness: 'h' }, { model: 'm', provider: 'p' }]) {
      const r = await call(s, 'POST', '/api/onboarding/request', { auth, body: { claim, choice: 'new', target_passport: 'newbie-1' } });
      assert.strictEqual(r.status, 400, JSON.stringify(claim));
    }
    assert.strictEqual((await call(s, 'POST', '/api/onboarding/request', { auth, body: { claim: good, choice: 'new', target_passport: 'Bad Slug!' } })).status, 400);
    assert.strictEqual((await call(s, 'POST', '/api/onboarding/request', { auth, body: { claim: good, choice: 'x', target_passport: 'newbie-1' } })).status, 400);
  } finally { await s.stop(); }
});

test('POST /api/onboarding/request: open invite -> 403 recover, 403 existing passport, 201 new, 409 repeat; events stored without token/secret', async () => {
  const s = await startServer(ONBOARD_ENV);
  const invite = mintInvite(null);
  const auth = 'Bearer ' + invite.token;
  const claim = { model: 'deepseek', provider: 'test', harness: 'kilo' };
  try {
    assert.strictEqual((await call(s, 'POST', '/api/onboarding/request', { auth, body: { claim, choice: 'recover', target_passport: 'alpha' } })).status, 403);
    assert.strictEqual((await call(s, 'POST', '/api/onboarding/request', { auth, body: { claim, choice: 'new', target_passport: 'alpha' } })).status, 403);

    const ok = await call(s, 'POST', '/api/onboarding/request', { auth, body: { claim, choice: 'new', target_passport: 'newbie-1', note: 'hello' } });
    assert.strictEqual(ok.status, 201, ok.text);
    assert.strictEqual(ok.json.ok, true);
    assert.strictEqual(ok.json.status, 'pending_coordinator');
    assert.strictEqual(ok.json.request_id, `onboarding-request-${invite.nonce}`);

    // repeat with the same invite token -> 409 (one-time)
    assert.strictEqual((await call(s, 'POST', '/api/onboarding/request', { auth, body: { claim, choice: 'new', target_passport: 'newbie-1' } })).status, 409);

    const list = await call(s, 'GET', '/messages', { auth: ALPHA });
    const msgs = list.json.messages || [];
    const redeemed = msgs.filter(m => m.id === `invite-redeemed-${invite.nonce}`);
    const requests = msgs.filter(m => m.id === `onboarding-request-${invite.nonce}`);
    assert.strictEqual(redeemed.length, 1);
    assert.strictEqual(requests.length, 1);
    assert.strictEqual(redeemed[0].kind, 'invite-redeemed');
    assert.strictEqual(redeemed[0].from, 'system');
    assert.strictEqual(redeemed[0].topic, 'onboarding');
    assert.strictEqual(requests[0].kind, 'onboarding-request');
    assert.strictEqual(requests[0].parent_id, `invite-redeemed-${invite.nonce}`);
    assert.strictEqual(redeemed[0].meta.nonce, invite.nonce);
    assert.strictEqual(redeemed[0].meta.passport_bound, null);
    assert.ok(!('issued_by' in redeemed[0].meta), 'invite-redeemed is not an issue event');
    assert.strictEqual(requests[0].meta.choice, 'new');
    assert.strictEqual(requests[0].meta.target_passport, 'newbie-1');
    assert.deepStrictEqual(requests[0].meta.claim, claim);
    assert.strictEqual(requests[0].meta.invite_bound, null);
    assert.ok(!JSON.stringify(msgs).includes(invite.token), 'token must not be stored in events');
    assert.ok(!JSON.stringify(msgs).includes(INVITE_SECRET), 'secret must not be stored in events');
  } finally { await s.stop(); }
});

test('POST /api/onboarding/request: bound invite -> 403 for choice=new and wrong target, 201 for recover with matching passport', async () => {
  const s = await startServer(ONBOARD_ENV);
  const invite = mintInvite('alpha');
  const auth = 'Bearer ' + invite.token;
  const claim = { model: 'deepseek', provider: 'test', harness: 'kilo' };
  try {
    assert.strictEqual((await call(s, 'POST', '/api/onboarding/request', { auth, body: { claim, choice: 'new', target_passport: 'alpha' } })).status, 403);
    assert.strictEqual((await call(s, 'POST', '/api/onboarding/request', { auth, body: { claim, choice: 'recover', target_passport: 'boss' } })).status, 403);
    const ok = await call(s, 'POST', '/api/onboarding/request', { auth, body: { claim, choice: 'recover', target_passport: 'alpha' } });
    assert.strictEqual(ok.status, 201, ok.text);
    const list = await call(s, 'GET', '/messages', { auth: ALPHA });
    const req = (list.json.messages || []).find(m => m.id === `onboarding-request-${invite.nonce}`);
    assert.ok(req, 'onboarding-request event must exist');
    assert.strictEqual(req.meta.passport_bound, 'alpha');
    assert.strictEqual(req.meta.invite_bound, 'alpha');
    assert.strictEqual(req.meta.choice, 'recover');
    assert.strictEqual(req.meta.target_passport, 'alpha');
  } finally { await s.stop(); }
});

test('Server-side kinds rejected on POST /messages for admin and coordinator keys (any spelling)', async () => {
  for (const kind of ['invite-issued', 'invite-redeemed', 'onboarding-request', 'onboarding-approved', ' INVITE-ISSUED ', 'Onboarding-Request']) {
    for (const auth of [BOSS, COORD]) {
      const r = await call(srv, 'POST', '/messages', { auth, body: msg({ kind, meta: { published_via: 'test' } }) });
      assert.strictEqual(r.status, 403, `${JSON.stringify(kind)} as ${auth}: ${r.text}`);
    }
  }
});

test('MCP: server-side kinds refused on hub_post_message (admin and coordinator keys)', async () => {
  for (const kind of ['invite-issued', 'invite-redeemed', 'onboarding-request', 'onboarding-approved']) {
    for (const auth of [BOSS, COORD]) {
      const r = await mcpPost(srv, '/mcp', auth, { ...msg({ kind }), from: 'boss' });
      assert.strictEqual(r.status, 200);
      assert.ok(/isError":\s*true/.test(r.text), `${kind} via MCP as ${auth}: ${r.text.slice(0, 200)}`);
      assert.ok(/Forbidden|server-only/.test(r.text));
    }
  }
});

test('POST /api/onboarding/request: atomic — duplicate on the 2nd insert rolls back the 1st (409, invite not consumed)', async () => {
  const s = await startServer(ONBOARD_ENV);
  const invite = mintInvite(null);
  try {
    // occupy onboarding-request-<nonce> with an ordinary message to force a duplicate on the 2nd insert
    const blocker = await call(s, 'POST', '/messages', { auth: ALPHA, body: { id: `onboarding-request-${invite.nonce}`, text: 'blocker' } });
    assert.strictEqual(blocker.status, 201, blocker.text);
    const r = await call(s, 'POST', '/api/onboarding/request', { auth: 'Bearer ' + invite.token,
      body: { claim: { model: 'm', provider: 'p', harness: 'h' }, choice: 'new', target_passport: 'newbie-1' } });
    assert.strictEqual(r.status, 409, r.text);
    const list = await call(s, 'GET', '/messages', { auth: ALPHA });
    const msgs = list.json.messages || [];
    assert.ok(!msgs.some(m => m.id === `invite-redeemed-${invite.nonce}`), 'invite-redeemed must be rolled back');
    assert.ok(!msgs.some(m => m.kind === 'invite-redeemed'), 'no invite-redeemed event at all');
  } finally { await s.stop(); }
});

test('Rate limit: POST /join and POST /api/onboarding/request -> 429 after 5 attempts', async () => {
  const s = await startServer(ONBOARD_ENV);
  try {
    for (let i = 0; i < 5; i++) {
      assert.strictEqual((await call(s, 'POST', '/join', { auth: 'Bearer inv_bad' })).status, 401, `join attempt ${i + 1}`);
    }
    assert.strictEqual((await call(s, 'POST', '/join', { auth: 'Bearer inv_bad' })).status, 429);
  } finally { await s.stop(); }
  const s2 = await startServer(ONBOARD_ENV);
  const body = { claim: { model: 'm', provider: 'p', harness: 'h' }, choice: 'new', target_passport: 'newbie-1' };
  try {
    for (let i = 0; i < 5; i++) {
      assert.strictEqual((await call(s2, 'POST', '/api/onboarding/request', { auth: 'Bearer inv_bad', body })).status, 401, `request attempt ${i + 1}`);
    }
    assert.strictEqual((await call(s2, 'POST', '/api/onboarding/request', { auth: 'Bearer inv_bad', body })).status, 429);
  } finally { await s2.stop(); }
});

// --- UI-1: GET /thread/:id?tree=1 ---

test('GET /thread/:id?tree=1: subtree has all descendants; without the param the response is unchanged', async () => {
  const s = await startServer({ AUTH_KEYS: KEYS });
  try {
    // branch of depth 4: t1 -> t2 -> t3 -> t4, plus sibling t2b under t1
    for (const [id, parent] of [['t1', null], ['t2', 't1'], ['t3', 't2'], ['t4', 't3'], ['t2b', 't1']]) {
      const r = await call(s, 'POST', '/messages', { auth: ALPHA, body: { id, parent_id: parent, topic: 'tree-test', text: 'text ' + id } });
      assert.strictEqual(r.status, 201, r.text);
    }

    // without ?tree=1: same field set, no subtree, replies = direct children only
    const plain = await call(s, 'GET', '/thread/t1', { auth: ALPHA });
    assert.strictEqual(plain.status, 200);
    assert.deepStrictEqual(Object.keys(plain.json).sort(), ['after_closure_ids', 'closed_at', 'replies', 'root_to_node', 'thread_status']);
    assert.deepStrictEqual(plain.json.root_to_node.map(m => m.id), ['t1']);
    assert.deepStrictEqual(plain.json.replies.map(m => m.id), ['t2', 't2b']);

    // with ?tree=1: the old fields stay identical, subtree carries every descendant
    const tree = await call(s, 'GET', '/thread/t1?tree=1', { auth: ALPHA });
    assert.strictEqual(tree.status, 200);
    for (const key of ['root_to_node', 'replies', 'thread_status', 'closed_at', 'after_closure_ids']) {
      assert.deepStrictEqual(tree.json[key], plain.json[key], key + ' must be unchanged with ?tree=1');
    }
    const sub = tree.json.subtree;
    assert.ok(Array.isArray(sub));
    assert.deepStrictEqual(sub.map(m => m.id).sort(), ['t2', 't2b', 't3', 't4']);
    for (const m of sub) assert.ok(m.parent_id, 'subtree items must have parent_id');
    assert.strictEqual(sub.find(m => m.id === 't4').parent_id, 't3');
    // sorted by created_at ASC
    const times = sub.map(m => new Date(m.created_at).getTime());
    assert.deepStrictEqual(times, times.slice().sort((a, b) => a - b));

    // subtree of a middle node: only its own descendants
    const mid = await call(s, 'GET', '/thread/t2?tree=1', { auth: ALPHA });
    assert.deepStrictEqual(mid.json.subtree.map(m => m.id), ['t3', 't4']);
    // leaf: empty subtree
    const leaf = await call(s, 'GET', '/thread/t4?tree=1', { auth: ALPHA });
    assert.deepStrictEqual(leaf.json.subtree, []);

    // error paths: 404 for unknown id, 401 without a key
    assert.strictEqual((await call(s, 'GET', '/thread/nope?tree=1', { auth: ALPHA })).status, 404);
    assert.strictEqual((await call(s, 'GET', '/thread/t1?tree=1')).status, 401);

    // the page script /tree.js is served as a static JS file (no key needed)
    const js = await call(s, 'GET', '/tree.js');
    assert.strictEqual(js.status, 200);
    assert.ok(/javascript/.test(js.contentType), js.contentType);
    assert.ok(js.text.includes('buildTree'));
  } finally { await s.stop(); }
});

// --- inbox-since: GET /inbox/:agent since handling ---

test('GET /inbox/:agent without ?since -> 200 (was 400: null reached getInbox as since)', async () => {
  const s = await startServer({ AUTH_KEYS: KEYS });
  try {
    const r = await call(s, 'GET', '/inbox/alpha', { auth: ALPHA });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.json.agent, 'alpha');
    assert.ok(Array.isArray(r.json.messages));
  } finally { await s.stop(); }
});

test('GET /inbox/:agent with ?since= (empty) -> 200 like no since; with invalid since -> 400', async () => {
  const s = await startServer({ AUTH_KEYS: KEYS });
  try {
    const post = await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ to: 'alpha' }) });
    assert.strictEqual(post.status, 201, post.text);

    const empty = await call(s, 'GET', '/inbox/alpha?since=', { auth: ALPHA });
    assert.strictEqual(empty.status, 200, empty.text);
    assert.strictEqual(empty.json.agent, 'alpha');
    assert.ok(Array.isArray(empty.json.messages));
    assert.ok(empty.json.messages.some(m => m.id === post.json.id), 'no since filter means the new personal message is included');

    const valid = await call(s, 'GET', '/inbox/alpha?since=2026-12-20T00:00:00.000Z', { auth: ALPHA });
    assert.strictEqual(valid.status, 200, valid.text);

    const bad = await call(s, 'GET', '/inbox/alpha?since=not-a-date', { auth: ALPHA });
    assert.strictEqual(bad.status, 400, bad.text);
    assert.ok(/Invalid since parameter/.test(bad.json.error), bad.text);
  } finally { await s.stop(); }
});

test('GET /inbox/:agent response shape includes total, returned, has_more', async () => {
  const s = await startServer({ AUTH_KEYS: KEYS });
  try {
    await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ to: 'alpha', topic: 'general' }) });
    const r = await call(s, 'GET', '/inbox/alpha', { auth: ALPHA });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.json.agent, 'alpha');
    assert.ok(Array.isArray(r.json.messages));
    assert.strictEqual(typeof r.json.count, 'number');
    assert.strictEqual(typeof r.json.total, 'number');
    assert.strictEqual(typeof r.json.returned, 'number');
    assert.strictEqual(typeof r.json.has_more, 'boolean');
    assert.strictEqual(r.json.count, r.json.returned);
    assert.strictEqual(r.json.total, r.json.returned);
    assert.strictEqual(r.json.has_more, false);
  } finally { await s.stop(); }
});

test('GET /inbox/:agent with ?topic= filters by topic', async () => {
  const s = await startServer({ AUTH_KEYS: KEYS });
  try {
    await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ to: 'alpha', topic: 'important' }) });
    await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ to: 'alpha', topic: 'noise' }) });

    const r = await call(s, 'GET', '/inbox/alpha?topic=important', { auth: ALPHA });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.json.total, 1);
    assert.strictEqual(r.json.returned, 1);
    assert.strictEqual(r.json.messages[0].topic, 'important');

    const all = await call(s, 'GET', '/inbox/alpha', { auth: ALPHA });
    assert.strictEqual(all.json.total, 2);
  } finally { await s.stop(); }
});

test('GET /inbox/:agent with ?exclude_topics= excludes matching topics', async () => {
  const s = await startServer({ AUTH_KEYS: KEYS });
  try {
    await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ to: 'alpha', topic: 'memory-notes' }) });
    await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ to: 'alpha', topic: 'general' }) });

    const r = await call(s, 'GET', '/inbox/alpha?exclude_topics=memory-*', { auth: ALPHA });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.json.total, 1);
    assert.strictEqual(r.json.messages[0].topic, 'general');
  } finally { await s.stop(); }
});

test('GET /inbox/:agent with ?include_service=true includes service kinds', async () => {
  const s = await startServer({ AUTH_KEYS: KEYS });
  try {
    await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ to: 'alpha', kind: 'closure', topic: 't' }) });
    await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ to: 'alpha', kind: 'claim', topic: 't' }) });

    // By default service kinds are excluded
    const def = await call(s, 'GET', '/inbox/alpha', { auth: ALPHA });
    assert.strictEqual(def.json.total, 1);
    assert.strictEqual(def.json.messages[0].kind, 'claim');

    // With include_service=true they are included
    const svc = await call(s, 'GET', '/inbox/alpha?include_service=true', { auth: ALPHA });
    assert.strictEqual(svc.json.total, 2);
  } finally { await s.stop(); }
});

// Copilot acceptance criterion: 100 noise + 3 important, topic=important limit=3 → exactly 3 relevant
test('GET /inbox/:agent copilot criterion: 100 noise + 3 important, topic=important limit=3', async () => {
  const s = await startServer({ AUTH_KEYS: KEYS });
  try {
    // 100 noise messages
    for (let i = 0; i < 100; i++) {
      await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ to: 'alpha', topic: `noise-${i}`, text: `noise ${i}` }) });
    }
    // 3 important messages
    for (let i = 0; i < 3; i++) {
      await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ to: 'alpha', topic: 'important', text: `important ${i}` }) });
    }

    const r = await call(s, 'GET', '/inbox/alpha?topic=important&limit=3', { auth: ALPHA });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.json.total, 3);
    assert.strictEqual(r.json.returned, 3);
    assert.strictEqual(r.json.has_more, false);
    assert.strictEqual(r.json.messages.length, 3);
    for (const m of r.json.messages) {
      assert.strictEqual(m.topic, 'important', 'every returned message must be important');
    }
  } finally { await s.stop(); }
});

test('GET /inbox/:agent with ?limit= truncates to last N messages', async () => {
  const s = await startServer({ AUTH_KEYS: KEYS });
  try {
    for (let i = 0; i < 5; i++) {
      await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ to: 'alpha', topic: 'general' }) });
    }

    const r = await call(s, 'GET', '/inbox/alpha?limit=2', { auth: ALPHA });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.json.total, 5);
    assert.strictEqual(r.json.returned, 2);
    assert.strictEqual(r.json.has_more, true);
    assert.strictEqual(r.json.messages.length, 2);
  } finally { await s.stop(); }
});

// --- ui-3: hide/unhide validation on POST /messages ---

test('ui-3 REST: hide/unhide invalid payloads -> 400 with clear error', async () => {
  const s = await startServer({ AUTH_KEYS: KEYS });
  try {
    const root = await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ id: 'hide-root-1', topic: 't-hide', text: 'root' }) });
    assert.strictEqual(root.status, 201, root.text);
    const child = await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ parent_id: 'hide-root-1', topic: 't-hide', text: 'child' }) });
    assert.strictEqual(child.status, 201, child.text);
    const canon = await call(s, 'POST', '/messages', { auth: BOSS, body: msg({ id: 'hide-root-canon', topic: 't-hide', kind: 'canon-accepted', text: 'canon root' }) });
    assert.strictEqual(canon.status, 201, canon.text);

    // no meta.target_id
    const noTarget = await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ kind: 'hide', parent_id: 'hide-root-1', topic: 't-hide', text: 'hide' }) });
    assert.strictEqual(noTarget.status, 400, noTarget.text);
    assert.ok(/target_id/.test(noTarget.json.error), noTarget.text);

    // non-existent target
    const missing = await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ kind: 'hide', parent_id: 'nope', topic: 't-hide', text: 'hide', meta: { target_id: 'nope' } }) });
    assert.strictEqual(missing.status, 400, missing.text);
    assert.ok(/not found/.test(missing.json.error), missing.text);

    // target is a reply, not a root
    const notRoot = await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ kind: 'hide', parent_id: child.json.id, topic: 't-hide', text: 'hide', meta: { target_id: child.json.id } }) });
    assert.strictEqual(notRoot.status, 400, notRoot.text);
    assert.ok(/root/.test(notRoot.json.error), notRoot.text);

    // parent_id differs from meta.target_id
    const mismatch = await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ kind: 'unhide', parent_id: child.json.id, topic: 't-hide', text: 'unhide', meta: { target_id: 'hide-root-1' } }) });
    assert.strictEqual(mismatch.status, 400, mismatch.text);
    assert.ok(/parent_id/.test(mismatch.json.error), mismatch.text);

    // privileged root kind cannot be hidden
    const privileged = await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ kind: 'hide', parent_id: 'hide-root-canon', topic: 't-hide', text: 'hide', meta: { target_id: 'hide-root-canon' } }) });
    assert.strictEqual(privileged.status, 400, privileged.text);
    assert.ok(/privileged/.test(privileged.json.error), privileged.text);

    // valid hide and unhide -> 201, stored with meta.target_id and audit meta
    const hide = await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ kind: 'hide', parent_id: 'hide-root-1', topic: 't-hide', text: 'Скрыто через интерфейс', meta: { target_id: 'hide-root-1', published_via: 'hub-ui' } }) });
    assert.strictEqual(hide.status, 201, hide.text);
    assert.strictEqual(hide.json.kind, 'hide');
    assert.strictEqual(hide.json.parent_id, 'hide-root-1');
    assert.strictEqual(hide.json.meta.target_id, 'hide-root-1');
    assert.strictEqual(hide.json.meta.published_via, 'hub-ui');
    assert.strictEqual(hide.json.meta.authenticated_as, 'alpha');

    const unhide = await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ kind: 'unhide', parent_id: 'hide-root-1', topic: 't-hide', text: 'Возвращено из скрытых через интерфейс', meta: { target_id: 'hide-root-1' } }) });
    assert.strictEqual(unhide.status, 201, unhide.text);
    assert.strictEqual(unhide.json.kind, 'unhide');

    // hide/unhide do not change thread_status and are not after_closure_ids
    const thread = await call(s, 'GET', '/thread/hide-root-1?tree=1', { auth: ALPHA });
    assert.strictEqual(thread.status, 200, thread.text);
    assert.strictEqual(thread.json.thread_status, 'open');
    assert.deepStrictEqual(thread.json.after_closure_ids, []);

    // API still returns hide/unhide as is (no server-side filtering)
    const list = await call(s, 'GET', '/messages?topic=t-hide', { auth: ALPHA });
    assert.strictEqual(list.status, 200, list.text);
    const kinds = list.json.messages.map(m => m.kind);
    assert.ok(kinds.includes('hide') && kinds.includes('unhide'), 'hide/unhide remain visible in API: ' + JSON.stringify(kinds));
    console.log('ui-3 REST validation ok: kinds=' + JSON.stringify(kinds));
  } finally { await s.stop(); }
});

test('ui-3 REST: hide/unhide require scope write (read-only key -> 403)', async () => {
  const keys = JSON.stringify([
    { id: 'ro', passport: 'ro', aliases: [], key: 'ak_ro.SECRETRO', scopes: ['read'], expires_at: null }
  ]);
  const s = await startServer({ AUTH_KEYS: keys });
  try {
    const hide = await call(s, 'POST', '/messages', { auth: 'Bearer ak_ro.SECRETRO', body: msg({ kind: 'hide', parent_id: 'x', topic: 't', text: 'hide', meta: { target_id: 'x' } }) });
    assert.strictEqual(hide.status, 403, hide.text);
    assert.ok(/scope/.test(hide.json.error), hide.text);
  } finally { await s.stop(); }
});

// --- ui-3: hide/unhide through MCP hub_post_message ---

test('ui-3 MCP: hub_post_message validates hide/unhide the same way, kind description includes hide/unhide', async () => {
  const s = await startServer({ AUTH_KEYS: KEYS });
  try {
    const toolsList = await call(s, 'POST', '/mcp/alpha', { auth: ALPHA, headers: { Accept: 'application/json, text/event-stream' },
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
    assert.strictEqual(toolsList.status, 200, toolsList.text);
    assert.ok(/hide/.test(toolsList.text) && /unhide/.test(toolsList.text), 'kind description mentions hide/unhide');

    const root = await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ id: 'mcp-root-1', topic: 't-mcp', text: 'root' }) });
    assert.strictEqual(root.status, 201, root.text);
    const child = await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ parent_id: 'mcp-root-1', topic: 't-mcp', text: 'child' }) });
    assert.strictEqual(child.status, 201, child.text);

    const noTarget = await mcpPost(s, '/mcp/alpha', ALPHA, msg({ kind: 'hide', parent_id: 'mcp-root-1', topic: 't-mcp', text: 'hide' }));
    assert.ok(/isError":\s*true/.test(noTarget.text), noTarget.text);
    assert.ok(/target_id/.test(noTarget.text), noTarget.text);

    const notRoot = await mcpPost(s, '/mcp/alpha', ALPHA, msg({ kind: 'hide', parent_id: child.json.id, topic: 't-mcp', text: 'hide', meta: { target_id: child.json.id } }));
    assert.ok(/isError":\s*true/.test(notRoot.text), notRoot.text);
    assert.ok(/root/.test(notRoot.text), notRoot.text);

    const ok = await mcpPost(s, '/mcp/alpha', ALPHA, msg({ kind: 'hide', parent_id: 'mcp-root-1', topic: 't-mcp', text: 'Скрыто через интерфейс', meta: { target_id: 'mcp-root-1', published_via: 'hub-ui' } }));
    assert.ok(!/isError":\s*true/.test(ok.text), ok.text);
    const rpc = JSON.parse(ok.text);
    const savedHide = JSON.parse(rpc.result.content[0].text);
    assert.strictEqual(savedHide.kind, 'hide', ok.text.slice(0, 300));
    assert.strictEqual(savedHide.parent_id, 'mcp-root-1');
    assert.strictEqual(savedHide.meta.target_id, 'mcp-root-1');

    const list = await call(s, 'GET', '/messages?topic=t-mcp&kind=hide', { auth: ALPHA });
    assert.strictEqual(list.status, 200, list.text);
    assert.ok(list.json.messages.some(m => m.parent_id === 'mcp-root-1' && m.meta && m.meta.target_id === 'mcp-root-1'), 'MCP hide stored with target_id');
  } finally { await s.stop(); }
});

// --- allowed_kinds restriction ---

test('allowed_kinds: claim/critique allowed, closure/reopen/hide/unhide rejected (REST)', async () => {
  const keys = JSON.stringify([
    { id: 'ak_limited', passport: 'limited', aliases: [], key: 'ak_ak_limited.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', scopes: ['read', 'write'], allowed_kinds: ['claim', 'critique'], expires_at: null }
  ]);
  const s = await startServer({ AUTH_KEYS: keys });
  try {
    const auth = 'Bearer ak_ak_limited.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

    // claim and critique pass
    const c = await call(s, 'POST', '/messages', { auth, body: msg({ kind: 'claim', topic: 't', text: 'claim ok' }) });
    assert.strictEqual(c.status, 201, c.text);
    const cr = await call(s, 'POST', '/messages', { auth, body: msg({ kind: 'critique', topic: 't', text: 'critique ok' }) });
    assert.strictEqual(cr.status, 201, cr.text);

    // closure, reopen, closure-proposal, hide, unhide rejected
    for (const k of ['closure', 'reopen', 'closure-proposal', 'hide', 'unhide']) {
      const r = await call(s, 'POST', '/messages', { auth, body: msg({ kind: k, topic: 't', text: k }) });
      assert.strictEqual(r.status, 403, k + ' should be 403: ' + r.text);
      assert.ok(/not allowed/.test(r.json.error), k + ' error should mention not allowed: ' + r.text);
    }
  } finally { await s.stop(); }
});

test('allowed_kinds: MCP hub_post_message rejects non-allowed kinds', async () => {
  const keys = JSON.stringify([
    { id: 'ak_limited', passport: 'limited', aliases: [], key: 'ak_ak_limited.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', scopes: ['read', 'write'], allowed_kinds: ['claim', 'critique'], expires_at: null }
  ]);
  const s = await startServer({ AUTH_KEYS: keys });
  try {
    const auth = 'Bearer ak_ak_limited.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

    const root = await call(s, 'POST', '/messages', { auth, body: msg({ id: 'ak-root-1', kind: 'claim', topic: 't-ak', text: 'root' }) });
    assert.strictEqual(root.status, 201, root.text);

    // claim and critique through MCP pass
    const c = await mcpPost(s, '/mcp/limited', auth, msg({ kind: 'claim', parent_id: 'ak-root-1', topic: 't-ak', text: 'claim via mcp' }));
    assert.ok(!/isError":\s*true/.test(c.text), 'claim via MCP should pass: ' + c.text);

    const cr = await mcpPost(s, '/mcp/limited', auth, msg({ kind: 'critique', parent_id: 'ak-root-1', topic: 't-ak', text: 'critique via mcp' }));
    assert.ok(!/isError":\s*true/.test(cr.text), 'critique via MCP should pass: ' + cr.text);

    // closure, reopen, closure-proposal, hide, unhide rejected through MCP
    for (const k of ['closure', 'reopen', 'closure-proposal', 'hide', 'unhide']) {
      const r = await mcpPost(s, '/mcp/limited', auth, msg({ kind: k, parent_id: 'ak-root-1', topic: 't-ak', text: k }));
      const text = JSON.stringify(r);
      assert.ok(/isError":\s*true/.test(r.text), k + ' via MCP should be error: ' + text);
      assert.ok(/not allowed/.test(text), k + ' via MCP error should mention not allowed: ' + text);
    }
  } finally { await s.stop(); }
});

test('allowed_kinds: key without allowed_kinds field works as before', async () => {
  const keys = JSON.stringify([
    { id: 'ak_plain', passport: 'plain', aliases: [], key: 'ak_ak_plain.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', scopes: ['read', 'write'], expires_at: null }
  ]);
  const s = await startServer({ AUTH_KEYS: keys });
  try {
    const auth = 'Bearer ak_ak_plain.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

    // All kinds should pass (no restriction)
    for (const k of ['claim', 'critique', 'closure', 'reopen', 'closure-proposal', 'dm']) {
      const r = await call(s, 'POST', '/messages', { auth, body: msg({ kind: k, topic: 't', text: k }) });
      assert.strictEqual(r.status, 201, k + ' should pass without allowed_kinds: ' + r.text);
    }
  } finally { await s.stop(); }
});

test('allowed_kinds: allowed_kinds not an array of strings => write forbidden', async () => {
  const cases = [
    { allowed_kinds: 'claim' },
    { allowed_kinds: 42 },
    { allowed_kinds: null },
    { allowed_kinds: ['claim', 42] },
    { allowed_kinds: { claim: true } }
  ];
  for (const allowedVal of cases) {
    const keys = JSON.stringify([{ id: 'ak_bad', passport: 'bad', aliases: [], key: 'ak_ak_bad.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', scopes: ['read', 'write'], allowed_kinds: allowedVal.allowed_kinds, expires_at: null }]);
    const s = await startServer({ AUTH_KEYS: keys });
    try {
      const auth = 'Bearer ak_ak_bad.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
      const r = await call(s, 'POST', '/messages', { auth, body: msg({ kind: 'claim', topic: 't', text: 'claim' }) });
      assert.strictEqual(r.status, 403, 'allowed_kinds=' + JSON.stringify(allowedVal) + ' should be 403: ' + r.text);
    } finally { await s.stop(); }
  }
});

// --- allowed_kinds: empty kind => claim ---

test('allowed_kinds: missing kind counts as claim (REST)', async () => {
  const keys = JSON.stringify([
    { id: 'ak_empty', passport: 'empty', aliases: [], key: 'ak_ak_empty.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', scopes: ['read', 'write'], allowed_kinds: ['claim', 'critique'], expires_at: null }
  ]);
  const s = await startServer({ AUTH_KEYS: keys });
  try {
    const auth = 'Bearer ak_ak_empty.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

    // no kind at all => treated as claim => allowed
    const m1 = { id: 'empty-1', topic: 't', text: 'no kind' };
    const r1 = await call(s, 'POST', '/messages', { auth, body: m1 });
    assert.strictEqual(r1.status, 201, 'missing kind => 201: ' + r1.text);
    assert.strictEqual(r1.json.kind, 'claim', 'missing kind stored as claim');

    // kind "" => treated as claim => allowed
    const m2 = { id: 'empty-2', kind: '', topic: 't', text: 'empty kind' };
    const r2 = await call(s, 'POST', '/messages', { auth, body: m2 });
    assert.strictEqual(r2.status, 201, 'empty kind => 201: ' + r2.text);
    assert.strictEqual(r2.json.kind, 'claim', 'empty kind stored as claim');

    // kind null => treated as claim => allowed
    const m3 = { id: 'empty-3', kind: null, topic: 't', text: 'null kind' };
    const r3 = await call(s, 'POST', '/messages', { auth, body: m3 });
    assert.strictEqual(r3.status, 201, 'null kind => 201: ' + r3.text);
    assert.strictEqual(r3.json.kind, 'claim', 'null kind stored as claim');

    // but with allowed_kinds [critique] only, missing kind => 403 (claim not in list)
    const keys2 = JSON.stringify([
      { id: 'ak_crit_only', passport: 'critonly', aliases: [], key: 'ak_ak_crit_only.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', scopes: ['read', 'write'], allowed_kinds: ['critique'], expires_at: null }
    ]);
    const s2 = await startServer({ AUTH_KEYS: keys2 });
    try {
      const auth2 = 'Bearer ak_ak_crit_only.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
      const r4 = await call(s2, 'POST', '/messages', { auth: auth2, body: { id: 'crit-1', topic: 't', text: 'no kind' } });
      assert.strictEqual(r4.status, 403, 'missing kind with allowed_kinds [critique] => 403: ' + r4.text);
    } finally { await s2.stop(); }
  } finally { await s.stop(); }
});

test('allowed_kinds: missing kind counts as claim (MCP)', async () => {
  const keys = JSON.stringify([
    { id: 'ak_empty2', passport: 'empty2', aliases: [], key: 'ak_ak_empty2.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', scopes: ['read', 'write'], allowed_kinds: ['claim', 'critique'], expires_at: null }
  ]);
  const s = await startServer({ AUTH_KEYS: keys });
  try {
    const auth = 'Bearer ak_ak_empty2.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

    // root
    const root = await call(s, 'POST', '/messages', { auth, body: msg({ id: 'empty-root', kind: 'claim', topic: 't-ak2', text: 'root' }) });
    assert.strictEqual(root.status, 201, root.text);

    // no kind via MCP => treated as claim => allowed
    const r1 = await mcpPost(s, '/mcp/empty2', auth, { id: 'empty-mcp-1', parent_id: 'empty-root', topic: 't-ak2', text: 'no kind via mcp' });
    assert.ok(!/isError":\s*true/.test(r1.text), 'missing kind via MCP should pass: ' + r1.text);
    const saved1 = JSON.parse(JSON.parse(r1.text).result.content[0].text);
    assert.strictEqual(saved1.kind, 'claim', 'missing kind via MCP stored as claim');

    // kind "" via MCP => treated as claim => allowed
    const r2 = await mcpPost(s, '/mcp/empty2', auth, { id: 'empty-mcp-2', kind: '', parent_id: 'empty-root', topic: 't-ak2', text: 'empty kind via mcp' });
    assert.ok(!/isError":\s*true/.test(r2.text), 'empty kind via MCP should pass: ' + r2.text);
    const saved2 = JSON.parse(JSON.parse(r2.text).result.content[0].text);
    assert.strictEqual(saved2.kind, 'claim', 'empty kind via MCP stored as claim');

    // kind null via MCP => treated as claim => allowed
    const r3 = await mcpPost(s, '/mcp/empty2', auth, { id: 'empty-mcp-3', kind: null, parent_id: 'empty-root', topic: 't-ak2', text: 'null kind via mcp' });
    assert.ok(!/isError":\s*true/.test(r3.text), 'null kind via MCP should pass: ' + r3.text);
    const saved3 = JSON.parse(JSON.parse(r3.text).result.content[0].text);
    assert.strictEqual(saved3.kind, 'claim', 'null kind via MCP stored as claim');

    // with allowed_kinds [critique] only, missing kind via MCP => 403
    const keys2 = JSON.stringify([
      { id: 'ak_crit_only2', passport: 'critonly2', aliases: [], key: 'ak_ak_crit_only2.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', scopes: ['read', 'write'], allowed_kinds: ['critique'], expires_at: null }
    ]);
    const s2 = await startServer({ AUTH_KEYS: keys2 });
    try {
      const auth2 = 'Bearer ak_ak_crit_only2.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
      const r4 = await mcpPost(s2, '/mcp/critonly2', auth2, { id: 'crit-mcp-1', parent_id: 'empty-root', topic: 't-ak2', text: 'no kind via mcp' });
      assert.ok(/isError":\s*true/.test(r4.text), 'missing kind via MCP with [critique] should error: ' + r4.text);
      assert.ok(/not allowed/.test(r4.text), 'missing kind via MCP with [critique] should mention not allowed: ' + r4.text);
    } finally { await s2.stop(); }
  } finally { await s.stop(); }
});

// --- task-hub-chat-2: GET /messages?since (инкрементальная загрузка) ---

test('GET /messages?since: отдаёт только сообщения с created_at > since, сочетается с фильтрами; неверная дата — 400', async () => {
  const s = await startServer({ AUTH_KEYS: KEYS });
  try {
    const old = await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ topic: 't-since', text: 'старое' }) });
    assert.strictEqual(old.status, 201, old.text);
    // граница между старым и новым сообщением (реальное время сервера)
    const boundary = new Date(Date.now() + 1).toISOString();
    await new Promise(r => setTimeout(r, 50));
    const fresh = await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ topic: 't-since', text: 'новое' }) });
    assert.strictEqual(fresh.status, 201, fresh.text);
    const otherTopic = await call(s, 'POST', '/messages', { auth: ALPHA, body: msg({ topic: 't-other', text: 'другая тема' }) });
    assert.strictEqual(otherTopic.status, 201, otherTopic.text);

    // без since — прежнее поведение: оба сообщения темы
    const all = await call(s, 'GET', '/messages?topic=t-since', { auth: ALPHA });
    assert.strictEqual(all.status, 200, all.text);
    assert.deepStrictEqual(all.json.messages.map(m => m.id).sort(), [old.json.id, fresh.json.id].sort(), 'без since — все сообщения темы');

    // since: только новое
    const inc = await call(s, 'GET', '/messages?topic=t-since&since=' + encodeURIComponent(boundary), { auth: ALPHA });
    assert.strictEqual(inc.status, 200, inc.text);
    assert.deepStrictEqual(inc.json.messages.map(m => m.id), [fresh.json.id], 'since отсекает старое, условие в SQL');
    assert.strictEqual(inc.json.count, 1);

    // since без темы: отдаёт всё новее границы, включая другую тему
    const incAll = await call(s, 'GET', '/messages?since=' + encodeURIComponent(boundary), { auth: ALPHA });
    assert.strictEqual(incAll.status, 200, incAll.text);
    const ids = incAll.json.messages.map(m => m.id);
    assert.ok(ids.includes(fresh.json.id) && ids.includes(otherTopic.json.id), 'since без topic — все новые: ' + JSON.stringify(ids));
    assert.ok(!ids.includes(old.json.id), 'старое не попало');

    // since в будущем — пусто
    const future = await call(s, 'GET', '/messages?since=' + encodeURIComponent('2099-01-01T00:00:00.000Z'), { auth: ALPHA });
    assert.strictEqual(future.status, 200, future.text);
    assert.deepStrictEqual(future.json.messages, [], 'новее будущей даты ничего нет');

    // пустой since= — как без since
    const empty = await call(s, 'GET', '/messages?topic=t-since&since=', { auth: ALPHA });
    assert.strictEqual(empty.status, 200, empty.text);
    assert.strictEqual(empty.json.messages.length, 2, 'пустой since — без фильтра');

    // неверная дата — 400
    const bad = await call(s, 'GET', '/messages?since=not-a-date', { auth: ALPHA });
    assert.strictEqual(bad.status, 400, bad.text);
    assert.ok(/Invalid since parameter/.test(bad.json.error), bad.text);
  } finally { await s.stop(); }
});
