'use strict';

const crypto = require('crypto');

// Parse AUTH_KEYS env var: JSON array of
// {id, passport, aliases:[], key:"ak_<id>.<secret>", scopes:[...], expires_at|null}
// Format: ak_<id>.<secret>, secret = crypto.randomBytes(32) hex
// Throws if AUTH_KEYS is set but invalid JSON (fail-closed, B2).
function loadAuthKeys() {
  const raw = process.env.AUTH_KEYS || '';
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) throw new Error('AUTH_KEYS is not a JSON array');
    return arr;
  } catch (err) {
    throw new Error('Invalid AUTH_KEYS env var: ' + err.message);
  }
}

function hashKey(keyString) {
  return crypto.createHash('sha256').update(keyString).digest(); // returns Buffer for timingSafeEqual
}

function keysEqual(provided, stored) {
  const a = hashKey(provided);
  const b = hashKey(stored);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// Validate an ak_* key string against AUTH_KEYS.
// Returns { id, passport, aliases, scopes } or null.
function validateKey(providedKey) {
  if (typeof providedKey !== 'string' || !providedKey.startsWith('ak_')) return null;

  const parts = providedKey.split('.');
  if (parts.length !== 2) return null;

  const keyId = parts[0].slice(3); // strip 'ak_'
  let keys;
  try {
    keys = loadAuthKeys();
  } catch {
    return null; // AUTH_KEYS invalid => no valid ak_* keys
  }
  const stored = keys.find(k => k.id === keyId);
  if (!stored) return null;

  if (!keysEqual(providedKey, stored.key)) return null;

  // Check expiry
  if (stored.expires_at) {
    const exp = new Date(stored.expires_at).getTime();
    if (!Number.isNaN(exp) && Date.now() > exp) return null;
  }

  return {
    id: stored.id,
    passport: stored.passport,
    aliases: stored.aliases || [],
    scopes: stored.scopes || [],
    keyId: stored.id,
    authenticated_as: stored.passport,
    allowed_kinds: stored.allowed_kinds
  };
}

// Parse principal from request headers and URL.
// Returns { ok: true, principal } or { ok: false, status: 401, error }.
function parsePrincipal(headers, url) {
  // Authorization: Bearer ak_<id>.<secret>
  const auth = headers && headers['authorization'];
  if (auth && auth.startsWith('Bearer ')) {
    const providedKey = auth.slice(7).trim();
    const principal = validateKey(providedKey);
    if (principal) return { ok: true, principal };
    return { ok: false, status: 401, error: 'Unauthorized: invalid API key' };
  }

  // X-API-Key header
  const xKey = headers && headers['x-api-key'];
  if (xKey) {
    const principal = validateKey(xKey);
    if (principal) return { ok: true, principal };
    return { ok: false, status: 401, error: 'Unauthorized: invalid API key' };
  }

  // ?api_key= query parameter -> 401 (ak_* keys only from header)
  const searchParams = new URL(url, 'http://localhost').searchParams;
  const queryKey = searchParams.get('api_key');
  if (queryKey) {
    return { ok: false, status: 401, error: 'Unauthorized: API key must be sent via header, not query parameter' };
  }

  return { ok: false, status: 401, error: 'Unauthorized: valid API key required' };
}

function hasScope(principal, scope) {
  return principal && Array.isArray(principal.scopes) ? principal.scopes.includes(scope) : false;
}

// Return the normalized kind (trimmed, lowercased) for case-insensitive matching.
function normalizeKind(kind) {
  return String(kind == null ? '' : kind).trim().toLowerCase();
}

// Return the scope required for a given message kind, or null if none.
// D3: closure/reopen require only ordinary write (no separate close:threads scope).
// canon-accepted, passport-register, handoff-accept, key-issued, key-revoked -> admin:coordinator
// closure-proposal and ordinary kinds -> write
function requiresScope(rawKind) {
  const kind = normalizeKind(rawKind);
  const adminKinds = ['canon-accepted', 'passport-register', 'handoff-accept', 'key-issued', 'key-revoked'];

  if (adminKinds.includes(kind)) return 'admin:coordinator';
  return 'write';
}

// Legacy HUB_API_KEY support during transition.
// Returns { ok: true, principal } with scopes [read, write] or null.
function parseLegacyKey(providedKey, apiKey, authKeysPresent) {
  if (!apiKey) return null;
  if (providedKey !== apiKey) return null;

  if (authKeysPresent) {
    // Legacy key works but only with [read, write], no privileged kinds
    return {
      id: 'legacy-hub',
      passport: 'legacy-hub',
      aliases: [],
      scopes: ['read', 'write'],
      keyId: 'legacy-hub'
    };
  }
  // No AUTH_KEYS configured: legacy key works as before (full access)
  return {
    id: 'legacy-hub',
    passport: 'legacy-hub',
    aliases: [],
    scopes: ['read', 'write', 'close:threads', 'admin:coordinator', 'write:digest'],
    keyId: 'legacy-hub'
  };
}

// Check that path/header agent matches principal's passport or alias (B3).
// Returns true if allowed, false if 403 should be returned.
function agentMatchesPrincipal(pathAgent, principal) {
  if (!principal) return false;
  if (pathAgent === principal.passport) return true;
  if (Array.isArray(principal.aliases) && principal.aliases.includes(pathAgent)) return true;
  return false;
}

// Check if principal is allowed to write a message of the given kind.
// allowed_kinds is optional per key:
// - field absent => previous behavior (allowed)
// - field present but not an array of strings => forbidden (write blocked)
// - field is array of strings => kind must be included (case-insensitive, trimmed)
function checkAllowedKind(principal, kind) {
  if (!principal) return false;
  const allowed = principal.allowed_kinds;
  if (allowed === undefined) return true;
  if (!Array.isArray(allowed) || !allowed.every(k => typeof k === 'string')) return false;
  // Пустое/отсутствующее kind считается claim — хаб хранит такое сообщение как claim
  const k = String(kind == null ? '' : kind).trim().toLowerCase() || 'claim';
  return allowed.some(a => String(a).trim().toLowerCase() === k);
}

module.exports = {
  loadAuthKeys,
  hashKey,
  keysEqual,
  validateKey,
  parsePrincipal,
  hasScope,
  requiresScope,
  normalizeKind,
  parseLegacyKey,
  agentMatchesPrincipal,
  isProtectedKind,
  checkAllowedKind
};

function isProtectedKind(kind) {
  const k = normalizeKind(kind);
  return k === 'invite-issued' || k === 'invite-redeemed' || k === 'onboarding-request' || k === 'onboarding-approved';
}
