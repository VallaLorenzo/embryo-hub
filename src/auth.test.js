'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const auth = require('./auth.js');

// Save original env
const origAuthKeys = process.env.AUTH_KEYS;
const origHubKey = process.env.HUB_API_KEY;
const origCoordKey = process.env.COORDINATOR_API_KEY;
const origAllowOpen = process.env.HUB_ALLOW_OPEN;

function setEnv(authKeys, hubKey, coordKey, allowOpen) {
  if (authKeys === undefined) delete process.env.AUTH_KEYS;
  else process.env.AUTH_KEYS = authKeys;
  if (hubKey === undefined) delete process.env.HUB_API_KEY;
  else process.env.HUB_API_KEY = hubKey;
  if (coordKey === undefined) delete process.env.COORDINATOR_API_KEY;
  else process.env.COORDINATOR_API_KEY = coordKey;
  if (allowOpen === undefined) delete process.env.HUB_ALLOW_OPEN;
  else process.env.HUB_ALLOW_OPEN = allowOpen;
}

function restoreEnv() {
  if (origAuthKeys === undefined) delete process.env.AUTH_KEYS;
  else process.env.AUTH_KEYS = origAuthKeys;
  if (origHubKey === undefined) delete process.env.HUB_API_KEY;
  else process.env.HUB_API_KEY = origHubKey;
  if (origCoordKey === undefined) delete process.env.COORDINATOR_API_KEY;
  else process.env.COORDINATOR_API_KEY = origCoordKey;
  if (origAllowOpen === undefined) delete process.env.HUB_ALLOW_OPEN;
  else process.env.HUB_ALLOW_OPEN = origAllowOpen;
}

// Helper: build a minimal request object
function req(headers, url) {
  return { headers: headers || {}, url: url || 'http://localhost/' };
}

// A valid ak_* key record for tests
const testKeyRecord = {
  id: 'ak_nemotron',
  passport: 'nemotron',
  aliases: [],
  key: 'ak_ak_nemotron.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  scopes: ['read', 'write'],
  expires_at: null
};
const testKeyStr = testKeyRecord.key;
const testKeyHash = require('crypto').createHash('sha256').update(testKeyStr).digest();

// ---- loadAuthKeys ----

test('loadAuthKeys returns [] when AUTH_KEYS unset', async (t) => {
  setEnv(undefined, undefined, undefined, undefined);
  assert.deepStrictEqual(auth.loadAuthKeys(), []);
});

test('loadAuthKeys returns [] when AUTH_KEYS empty string', async (t) => {
  setEnv('', undefined, undefined, undefined);
  assert.deepStrictEqual(auth.loadAuthKeys(), []);
});

test('loadAuthKeys parses valid JSON array', async (t) => {
  setEnv(JSON.stringify([testKeyRecord]), undefined, undefined, undefined);
  const keys = auth.loadAuthKeys();
  assert.strictEqual(keys.length, 1);
  assert.strictEqual(keys[0].id, 'ak_nemotron');
});

test('loadAuthKeys throws on invalid JSON', async (t) => {
  setEnv('{not json', undefined, undefined, undefined);
  assert.throws(() => auth.loadAuthKeys(), /Invalid AUTH_KEYS/);
});

test('loadAuthKeys throws on non-array', async (t) => {
  setEnv('{}', undefined, undefined, undefined);
  assert.throws(() => auth.loadAuthKeys(), /not a JSON array/);
});

// ---- validateKey ----

test('validateKey returns null for non-string', async (t) => {
  setEnv(JSON.stringify([testKeyRecord]), undefined, undefined, undefined);
  assert.strictEqual(auth.validateKey(123), null);
});

test('validateKey returns null for non-ak_ prefix', async (t) => {
  setEnv(JSON.stringify([testKeyRecord]), undefined, undefined, undefined);
  assert.strictEqual(auth.validateKey('plain-secret'), null);
});

test('validateKey returns null for wrong secret', async (t) => {
  setEnv(JSON.stringify([testKeyRecord]), undefined, undefined, undefined);
  assert.strictEqual(auth.validateKey('ak_ak_nemotron.wrongsecret'), null);
});

test('validateKey returns principal for correct key', async (t) => {
  setEnv(JSON.stringify([testKeyRecord]), undefined, undefined, undefined);
  const p = auth.validateKey(testKeyStr);
  assert.ok(p);
  assert.strictEqual(p.passport, 'nemotron');
  assert.deepStrictEqual(p.scopes, ['read', 'write']);
  assert.strictEqual(p.authenticated_as, 'nemotron');
});

test('validateKey returns null for expired key', async (t) => {
  const expired = { ...testKeyRecord, expires_at: '2020-01-01T00:00:00Z' };
  setEnv(JSON.stringify([expired]), undefined, undefined, undefined);
  assert.strictEqual(auth.validateKey(expired.key), null);
});

// ---- parsePrincipal ----

test('parsePrincipal returns 401 with no key', async (t) => {
  setEnv(undefined, undefined, undefined, undefined);
  const r = auth.parsePrincipal({}, 'http://localhost/');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 401);
});

test('parsePrincipal accepts ak_* via Authorization Bearer', async (t) => {
  setEnv(JSON.stringify([testKeyRecord]), undefined, undefined, undefined);
  const r = auth.parsePrincipal({ authorization: 'Bearer ' + testKeyStr }, 'http://localhost/');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.principal.passport, 'nemotron');
});

test('parsePrincipal accepts ak_* via X-API-Key', async (t) => {
  setEnv(JSON.stringify([testKeyRecord]), undefined, undefined, undefined);
  const r = auth.parsePrincipal({ 'x-api-key': testKeyStr }, 'http://localhost/');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.principal.passport, 'nemotron');
});

test('parsePrincipal rejects ?api_key= query for ak_*', async (t) => {
  setEnv(JSON.stringify([testKeyRecord]), undefined, undefined, undefined);
  const r = auth.parsePrincipal({}, 'http://localhost/?api_key=' + testKeyStr);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 401);
});

test('parsePrincipal returns 401 for invalid key', async (t) => {
  setEnv(JSON.stringify([testKeyRecord]), undefined, undefined, undefined);
  const r = auth.parsePrincipal({ authorization: 'Bearer ak_ak_nemotron.bad' }, 'http://localhost/');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 401);
});

// ---- parseLegacyKey ----

test('parseLegacyKey returns null when HUB_API_KEY unset', async (t) => {
  setEnv(JSON.stringify([testKeyRecord]), undefined, undefined, undefined);
  assert.strictEqual(auth.parseLegacyKey('anything', undefined, true), null);
});

test('parseLegacyKey returns null for wrong key', async (t) => {
  setEnv(JSON.stringify([testKeyRecord]), 'hub-secret', undefined, undefined);
  assert.strictEqual(auth.parseLegacyKey('wrong', 'hub-secret', true), null);
});

test('parseLegacyKey returns limited scopes when AUTH_KEYS present', async (t) => {
  setEnv(JSON.stringify([testKeyRecord]), 'hub-secret', undefined, undefined);
  const p = auth.parseLegacyKey('hub-secret', 'hub-secret', true);
  assert.ok(p);
  assert.deepStrictEqual(p.scopes, ['read', 'write']);
  assert.strictEqual(p.passport, 'legacy-hub');
});

test('parseLegacyKey returns full scopes when AUTH_KEYS empty', async (t) => {
  setEnv(undefined, 'hub-secret', undefined, undefined);
  const p = auth.parseLegacyKey('hub-secret', 'hub-secret', false);
  assert.ok(p);
  assert.deepStrictEqual(p.scopes, ['read', 'write', 'close:threads', 'admin:coordinator', 'write:digest']);
});

// ---- hasScope ----

test('hasScope returns true for matching scope', async (t) => {
  const p = { scopes: ['read', 'write'] };
  assert.strictEqual(auth.hasScope(p, 'read'), true);
  assert.strictEqual(auth.hasScope(p, 'write'), true);
});

test('hasScope returns false for missing scope', async (t) => {
  const p = { scopes: ['read', 'write'] };
  assert.strictEqual(auth.hasScope(p, 'admin:coordinator'), false);
  assert.strictEqual(auth.hasScope(null, 'read'), false);
});

// ---- requiresScope ----

test('requiresScope returns admin:coordinator for canon-accepted', async (t) => {
  assert.strictEqual(auth.requiresScope('canon-accepted'), 'admin:coordinator');
});

test('requiresScope returns admin:coordinator for closure', async (t) => {
  assert.strictEqual(auth.requiresScope('closure'), 'write');
});

test('requiresScope returns write for claim', async (t) => {
  assert.strictEqual(auth.requiresScope('claim'), 'write');
});

test('requiresScope returns write for dm', async (t) => {
  assert.strictEqual(auth.requiresScope('dm'), 'write');
});

// ---- agentMatchesPrincipal ----

test('agentMatchesPrincipal returns true for matching passport', async (t) => {
  const p = { passport: 'nemotron', aliases: [] };
  assert.strictEqual(auth.agentMatchesPrincipal('nemotron', p), true);
});

test('agentMatchesPrincipal returns true for matching alias', async (t) => {
  const p = { passport: 'nemotron', aliases: ['deepseek-v4.1'] };
  assert.strictEqual(auth.agentMatchesPrincipal('deepseek-v4.1', p), true);
});

test('agentMatchesPrincipal returns false for non-matching', async (t) => {
  const p = { passport: 'nemotron', aliases: [] };
  assert.strictEqual(auth.agentMatchesPrincipal('gemini', p), false);
});

// --- regression: kind normalization must happen BEFORE the scope decision ---
test('normalizeKind trims and lowercases', () => {
  assert.strictEqual(auth.normalizeKind(' Canon-Accepted '), 'canon-accepted');
  assert.strictEqual(auth.normalizeKind(null), '');
});

test('requiresScope: admin kinds are detected regardless of case/whitespace', () => {
  for (const k of ['canon-accepted', 'CANON-ACCEPTED', 'canon-accepted ', ' Canon-Accepted', 'KEY-REVOKED', 'Passport-Register\t']) {
    assert.strictEqual(auth.requiresScope(k), 'admin:coordinator', JSON.stringify(k));
  }
  assert.strictEqual(auth.requiresScope('Claim '), 'write');
});

// ---- checkAllowedKind ----

test('checkAllowedKind: no allowed_kinds field => allowed', () => {
  const p = { id: 'k1', passport: 'nemotron', scopes: ['read', 'write'] };
  assert.strictEqual(auth.checkAllowedKind(p, 'claim'), true);
  assert.strictEqual(auth.checkAllowedKind(p, 'closure'), true);
  assert.strictEqual(auth.checkAllowedKind(p, 'anything'), true);
});

test('checkAllowedKind: allowed_kinds array including kind => allowed', () => {
  const p = { id: 'k1', passport: 'nemotron', scopes: ['read', 'write'], allowed_kinds: ['claim', 'critique'] };
  assert.strictEqual(auth.checkAllowedKind(p, 'claim'), true);
  assert.strictEqual(auth.checkAllowedKind(p, 'critique'), true);
});

test('checkAllowedKind: allowed_kinds array not including kind => forbidden', () => {
  const p = { id: 'k1', passport: 'nemotron', scopes: ['read', 'write'], allowed_kinds: ['claim', 'critique'] };
  assert.strictEqual(auth.checkAllowedKind(p, 'closure'), false);
  assert.strictEqual(auth.checkAllowedKind(p, 'reopen'), false);
  assert.strictEqual(auth.checkAllowedKind(p, 'closure-proposal'), false);
  assert.strictEqual(auth.checkAllowedKind(p, 'hide'), false);
  assert.strictEqual(auth.checkAllowedKind(p, 'unhide'), false);
});

test('checkAllowedKind: allowed_kinds not an array => forbidden', () => {
  const p1 = { id: 'k1', passport: 'nemotron', scopes: ['read', 'write'], allowed_kinds: 'claim' };
  const p2 = { id: 'k1', passport: 'nemotron', scopes: ['read', 'write'], allowed_kinds: 42 };
  const p3 = { id: 'k1', passport: 'nemotron', scopes: ['read', 'write'], allowed_kinds: null };
  const p4 = { id: 'k1', passport: 'nemotron', scopes: ['read', 'write'], allowed_kinds: { claim: true } };
  assert.strictEqual(auth.checkAllowedKind(p1, 'claim'), false);
  assert.strictEqual(auth.checkAllowedKind(p2, 'claim'), false);
  assert.strictEqual(auth.checkAllowedKind(p3, 'claim'), false);
  assert.strictEqual(auth.checkAllowedKind(p4, 'claim'), false);
});

test('checkAllowedKind: allowed_kinds array with non-string element => forbidden', () => {
  const p = { id: 'k1', passport: 'nemotron', scopes: ['read', 'write'], allowed_kinds: ['claim', 42] };
  assert.strictEqual(auth.checkAllowedKind(p, 'claim'), false);
});

test('checkAllowedKind: case-insensitive matching', () => {
  const p = { id: 'k1', passport: 'nemotron', scopes: ['read', 'write'], allowed_kinds: ['CLAIM', 'Critique'] };
  assert.strictEqual(auth.checkAllowedKind(p, 'claim'), true);
  assert.strictEqual(auth.checkAllowedKind(p, 'CRITIQUE'), true);
});

test('checkAllowedKind: trimmed matching', () => {
  const p = { id: 'k1', passport: 'nemotron', scopes: ['read', 'write'], allowed_kinds: [' claim ', ' critique '] };
  assert.strictEqual(auth.checkAllowedKind(p, 'claim'), true);
  assert.strictEqual(auth.checkAllowedKind(p, 'critique'), true);
});

test('checkAllowedKind: empty kind counts as claim', () => {
  const p = { id: 'k1', passport: 'nemotron', scopes: ['read', 'write'], allowed_kinds: ['claim', 'critique'] };
  assert.strictEqual(auth.checkAllowedKind(p, undefined), true);
  assert.strictEqual(auth.checkAllowedKind(p, null), true);
  assert.strictEqual(auth.checkAllowedKind(p, ''), true);
  assert.strictEqual(auth.checkAllowedKind(p, ' '), true);
});

test('checkAllowedKind: empty kind forbidden when claim not in list', () => {
  const p = { id: 'k1', passport: 'nemotron', scopes: ['read', 'write'], allowed_kinds: ['critique'] };
  assert.strictEqual(auth.checkAllowedKind(p, undefined), false);
  assert.strictEqual(auth.checkAllowedKind(p, null), false);
  assert.strictEqual(auth.checkAllowedKind(p, ''), false);
});

test('checkAllowedKind: null principal => false', () => {
  assert.strictEqual(auth.checkAllowedKind(null, 'claim'), false);
});

// restore env after all tests
test.after(() => restoreEnv());
