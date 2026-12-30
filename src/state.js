'use strict';

const KEY_RE = /^[a-z0-9._-]{1,128}$/;
const PREFIX_RE = /^[a-z0-9._-]{0,128}$/;
const MAX_VALUE_BYTES = 4096;
const MAX_LIVE_KEYS = 100;
const MAX_RESPONSE_BYTES = 32768;
const TTL_MIN = 60;
const TTL_MAX = 2592000;

// Реестр namespace — единственный источник правды о разделах state.
// log: true — изменения (set и delete) пишутся в журнал hub_state_log.
const NAMESPACE_REGISTRY = Object.freeze({
  'global/status': Object.freeze({ scope: 'global', section: 'status', log: false }),
  'global/settings': Object.freeze({ scope: 'global', section: 'settings', log: true }),
  'global/flags': Object.freeze({ scope: 'global', section: 'flags', log: true }),
  'personal/vars': Object.freeze({ scope: 'personal', section: 'vars', log: false }),
  'personal/signals': Object.freeze({ scope: 'personal', section: 'signals', log: false })
});

const SCOPES = Object.freeze({
  global: Object.freeze(Object.values(NAMESPACE_REGISTRY).filter(ns => ns.scope === 'global').map(ns => ns.section)),
  personal: Object.freeze(Object.values(NAMESPACE_REGISTRY).filter(ns => ns.scope === 'personal').map(ns => ns.section))
});

const STATUS_LEVELS = ['green', 'yellow', 'red', 'gray'];

const ERROR_STATUS = Object.freeze({
  invalid: 400,
  forbidden: 403,
  conflict: 409,
  limit: 429
});

const SECRET_PATTERNS = [
  /(?:^|[^A-Za-z0-9])ak_[A-Za-z0-9_-]+\.[0-9a-fA-F]+/,
  /ghp_[A-Za-z0-9]+/,
  /github_pat_[A-Za-z0-9_]+/,
  /(?:^|[^A-Za-z0-9])sk-[A-Za-z0-9_-]{4,}/,
  /postgres(?:ql)?:\/\/[^\s:@/]+:[^\s@/]+@/i,
  /PRIVATE KEY/
];

function makeError(code, message, extra = {}) {
  const err = new Error(message);
  err.name = 'StateError';
  err.code = code;
  err.status = ERROR_STATUS[code] || 400;
  if (extra.current_version !== undefined) {
    err.current_version = extra.current_version;
    err.version = extra.current_version;
  }
  Object.assign(err, extra);
  return err;
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function hasScope(principal, scope) {
  return !!(principal && Array.isArray(principal.scopes) && principal.scopes.includes(scope));
}

function isAdmin(principal) {
  return hasScope(principal, 'admin:coordinator');
}

function requirePrincipal(principal) {
  if (!principal || typeof principal.passport !== 'string' || !principal.passport) {
    throw makeError('forbidden', 'Forbidden: valid principal required');
  }
}

function validateOwnerValue(owner) {
  if (typeof owner !== 'string' || !owner.trim() || owner.length > 128 || /[\s\x00-\x1f\x7f]/.test(owner)) {
    throw makeError('invalid', 'Invalid owner');
  }
  return owner;
}

function resolveOwner(principal, args, scope) {
  const hasOwner = args && args.owner !== undefined && args.owner !== null;
  let target = principal.passport;
  if (hasOwner) {
    if (!isAdmin(principal)) {
      throw makeError('forbidden', 'Forbidden: owner override requires admin:coordinator');
    }
    target = validateOwnerValue(args.owner);
  }
  if (scope === 'global') return '';
  if (!isAdmin(principal) && target !== principal.passport) {
    throw makeError('forbidden', 'Forbidden: personal state belongs to another owner');
  }
  return target;
}

function parseScopeNamespace(scopeRaw, namespaceRaw) {
  let scope = null;
  if (scopeRaw !== undefined && scopeRaw !== null) {
    if (typeof scopeRaw !== 'string' || !Object.prototype.hasOwnProperty.call(SCOPES, scopeRaw)) {
      throw makeError('invalid', 'Invalid scope');
    }
    scope = scopeRaw;
  }

  let section = null;
  if (namespaceRaw !== undefined && namespaceRaw !== null) {
    if (typeof namespaceRaw !== 'string' || !namespaceRaw) {
      throw makeError('invalid', 'Invalid namespace');
    }
    if (namespaceRaw.includes('/')) {
      const parts = namespaceRaw.split('/');
      if (parts.length !== 2) throw makeError('invalid', 'Invalid namespace');
      const [s, sec] = parts;
      if (!Object.prototype.hasOwnProperty.call(SCOPES, s) || !SCOPES[s].includes(sec)) {
        throw makeError('invalid', 'Invalid namespace');
      }
      if (scope && scope !== s) throw makeError('invalid', 'Invalid namespace');
      scope = s;
      section = sec;
    } else {
      const matching = Object.keys(SCOPES).filter(s => SCOPES[s].includes(namespaceRaw));
      if (matching.length === 0) throw makeError('invalid', 'Invalid namespace');
      if (scope) {
        if (!SCOPES[scope].includes(namespaceRaw)) throw makeError('invalid', 'Invalid namespace');
        section = namespaceRaw;
      } else {
        scope = matching[0];
        section = namespaceRaw;
      }
    }
  }

  const canonical = scope && section ? `${scope}/${section}` : null;
  const entry = canonical ? NAMESPACE_REGISTRY[canonical] : null;

  return {
    scope,
    section,
    canonical,
    log: !!(entry && entry.log)
  };
}

function validateKey(key) {
  if (typeof key !== 'string' || !KEY_RE.test(key)) {
    throw makeError('invalid', 'Invalid key: must match ^[a-z0-9._-]{1,128}$');
  }
  return key;
}

function validatePrefix(prefix) {
  if (typeof prefix !== 'string' || !PREFIX_RE.test(prefix)) {
    throw makeError('invalid', 'Invalid prefix');
  }
  return prefix;
}

function validateTtl(ttl, required) {
  if (ttl === undefined || ttl === null) {
    if (required) throw makeError('invalid', 'Invalid ttl_seconds: required');
    return null;
  }
  if (!Number.isInteger(ttl) || ttl < TTL_MIN || ttl > TTL_MAX) {
    throw makeError('invalid', `Invalid ttl_seconds: must be an integer between ${TTL_MIN} and ${TTL_MAX}`);
  }
  return ttl;
}

function validateExpectedVersion(value, required) {
  if (value === undefined || value === null) {
    if (required) throw makeError('invalid', 'Invalid expected_version: required');
    return null;
  }
  if (!Number.isInteger(value) || value < 0) {
    throw makeError('invalid', 'Invalid expected_version: must be a non-negative integer');
  }
  return value;
}

function stringHasSecret(value) {
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test(value)) return true;
  }
  return false;
}

function containsSecret(value, seen = new Set()) {
  if (typeof value === 'string') return stringHasSecret(value);
  if (!value || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (containsSecret(item, seen)) return true;
    }
    return false;
  }
  for (const key of Object.keys(value)) {
    if (stringHasSecret(key)) return true;
    if (containsSecret(value[key], seen)) return true;
  }
  return false;
}

// U+0000 недопустим в JSONB-строках PostgreSQL: ищем его в строках и именах полей
// value на любой глубине. null и пустая строка допустимы.
function containsNul(value, seen = new Set()) {
  if (typeof value === 'string') return value.includes('\u0000');
  if (!value || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (containsNul(item, seen)) return true;
    }
    return false;
  }
  for (const key of Object.keys(value)) {
    if (key.includes('\u0000')) return true;
    if (containsNul(value[key], seen)) return true;
  }
  return false;
}

function validateValueForNamespace(ns, value) {
  if (ns.scope === 'global' && ns.section === 'status') {
    if (!isPlainObject(value)) {
      throw makeError('invalid', 'Invalid value: status must be an object');
    }
    for (const key of Object.keys(value)) {
      if (key !== 'level' && key !== 'note') {
        throw makeError('invalid', 'Invalid value: unknown status field');
      }
    }
    if (!STATUS_LEVELS.includes(value.level)) {
      throw makeError('invalid', 'Invalid value: status.level must be green, yellow, red or gray');
    }
    if (value.note !== undefined) {
      if (typeof value.note !== 'string') {
        throw makeError('invalid', 'Invalid value: status.note must be a string');
      }
      if ([...value.note].length > 200) {
        throw makeError('invalid', 'Invalid value: status.note is too long');
      }
    }
  } else if (ns.scope === 'global' && ns.section === 'flags') {
    if (typeof value !== 'boolean') {
      throw makeError('invalid', 'Invalid value: flag must be a boolean');
    }
  }
}

function serializeValue(value) {
  if (value === undefined) throw makeError('invalid', 'Invalid value: JSON value required');
  if (containsNul(value)) throw makeError('invalid', 'Invalid value: U+0000 is not allowed');
  let json;
  try {
    json = JSON.stringify(value);
  } catch (_) {
    throw makeError('invalid', 'Invalid value: must be valid JSON');
  }
  if (typeof json !== 'string') throw makeError('invalid', 'Invalid value: must be valid JSON');
  if (Buffer.byteLength(json, 'utf8') > MAX_VALUE_BYTES) {
    throw makeError('invalid', `Invalid value: JSON exceeds ${MAX_VALUE_BYTES} bytes`);
  }
  if (containsSecret(value)) {
    throw makeError('invalid', 'Invalid value: secret-like content is not allowed');
  }
  return json;
}

function checkWritePermission(principal, ns, owner, key) {
  if (ns.scope === 'global' && ns.section === 'status') {
    if (!isAdmin(principal) && key !== principal.passport) {
      throw makeError('forbidden', 'Forbidden: status key must be your passport');
    }
    return;
  }
  if (ns.scope === 'global') {
    if (!isAdmin(principal) && !hasScope(principal, 'write:state')) {
      throw makeError('forbidden', 'Forbidden: write:state or admin:coordinator scope required');
    }
    return;
  }
  if (!isAdmin(principal) && owner !== principal.passport) {
    throw makeError('forbidden', 'Forbidden: personal state belongs to another owner');
  }
}

function checkReadPermission(principal, ns, targetOwner) {
  if (ns.scope !== 'personal') return;
  if (!isAdmin(principal) && targetOwner !== principal.passport) {
    throw makeError('forbidden', 'Forbidden: personal state belongs to another owner');
  }
}

function toIso(value) {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

function compareStrings(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function compareTuple(a, b) {
  return compareStrings(a.scope, b.scope) ||
    compareStrings(a.namespace, b.namespace) ||
    compareStrings(a.key, b.key);
}

function encodeCursor(item) {
  return Buffer.from(JSON.stringify([item.scope, item.namespace, item.key]), 'utf8').toString('base64url');
}

function decodeCursor(cursor) {
  if (typeof cursor !== 'string' || !cursor) {
    throw makeError('invalid', 'Invalid after cursor');
  }
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length !== 3 || !parsed.every(v => typeof v === 'string')) {
      throw new Error('bad cursor');
    }
    const [scope, namespace, key] = parsed;
    if (!Object.prototype.hasOwnProperty.call(SCOPES, scope) || !SCOPES[scope].includes(namespace) || !KEY_RE.test(key)) {
      throw new Error('bad cursor');
    }
    return { scope, namespace, key };
  } catch (_) {
    throw makeError('invalid', 'Invalid after cursor');
  }
}

function mapItem(row, nowMs) {
  const parts = String(row.namespace || '').split('/');
  const scope = parts[0];
  const namespace = parts[1];
  const expiresAt = toIso(row.expires_at);
  const expired = expiresAt !== null && Date.parse(expiresAt) <= nowMs;
  let value = row.value;
  if (expired && isPlainObject(value) && Object.prototype.hasOwnProperty.call(value, 'level')) {
    value = { ...value, level: 'gray' };
  }
  return {
    scope,
    namespace,
    key: row.key,
    value,
    version: Number(row.version),
    ttl_seconds: row.ttl_seconds === null || row.ttl_seconds === undefined ? null : Number(row.ttl_seconds),
    expires_at: expiresAt,
    expired,
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at)
  };
}

function normalizeStoreError(err) {
  if (err && typeof err === 'object' && ERROR_STATUS[err.code]) {
    if (err.status === undefined) err.status = ERROR_STATUS[err.code];
    if (err.current_version === undefined && err.version !== undefined) {
      err.current_version = err.version;
    }
    return err;
  }
  return err;
}

function jsonByteLength(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

async function getState(store, principal, args = {}) {
  requirePrincipal(principal);
  if (!isPlainObject(args)) args = {};

  if (args.key !== undefined && args.key !== null) validateKey(args.key);
  if (args.prefix !== undefined && args.prefix !== null) validatePrefix(args.prefix);

  const filter = parseScopeNamespace(args.scope, args.namespace);

  let targetOwner = principal.passport;
  if (args.owner !== undefined && args.owner !== null) {
    if (!isAdmin(principal)) {
      throw makeError('forbidden', 'Forbidden: owner override requires admin:coordinator');
    }
    targetOwner = validateOwnerValue(args.owner);
  }

  const requestedScopes = filter.scope ? [filter.scope] : ['global', 'personal'];
  const targets = [];
  for (const scope of requestedScopes) {
    if (scope === 'global') {
      const sections = filter.section ? [filter.section] : SCOPES.global;
      for (const section of sections) {
        targets.push({ scope, section, namespace: `global/${section}`, owner: '' });
      }
    } else {
      const sections = filter.section ? [filter.section] : SCOPES.personal;
      for (const section of sections) {
        checkReadPermission(principal, { scope, section }, targetOwner);
        targets.push({ scope, section, namespace: `personal/${section}`, owner: targetOwner });
      }
    }
  }

  const globalNamespaces = targets.filter(t => t.scope === 'global').map(t => t.namespace);
  const personalNamespaces = targets.filter(t => t.scope === 'personal').map(t => t.namespace);

  const rows = [];
  if (globalNamespaces.length > 0) {
    const globalRows = await store.listState({ owner: '', namespaces: globalNamespaces });
    for (const row of globalRows || []) rows.push(row);
  }
  if (personalNamespaces.length > 0) {
    const personalRows = await store.listState({ owner: targetOwner, namespaces: personalNamespaces });
    for (const row of personalRows || []) rows.push(row);
  }

  const allowed = new Set(targets.map(t => `${t.owner}\u0000${t.namespace}`));
  const nowMs = Date.now();
  let items = rows
    .filter(row => row && !row.deleted_at)
    .filter(row => allowed.has(`${row.owner || ''}\u0000${row.namespace}`))
    .map(row => mapItem(row, nowMs));

  if (args.key !== undefined && args.key !== null) {
    items = items.filter(item => item.key === args.key);
  }
  if (args.prefix !== undefined && args.prefix !== null) {
    items = items.filter(item => item.key.startsWith(args.prefix));
  }

  items.sort(compareTuple);

  let missing;
  if (args.key !== undefined && args.key !== null) {
    missing = items.length > 0 ? [] : [args.key];
  }

  if (args.after !== undefined && args.after !== null) {
    const cursor = decodeCursor(args.after);
    items = items.filter(item => compareTuple(item, cursor) > 0);
  }

  const missingPart = missing === undefined ? {} : { missing };
  const selected = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const candidate = {
      items: selected.concat([item]),
      has_more: true,
      next: encodeCursor(item),
      ...missingPart
    };
    if (jsonByteLength(candidate) > MAX_RESPONSE_BYTES) break;
    selected.push(item);
  }

  const hasMore = selected.length < items.length;
  const last = selected[selected.length - 1];
  return {
    items: selected,
    has_more: hasMore,
    next: hasMore && last ? encodeCursor(last) : null,
    ...missingPart
  };
}

async function setState(store, principal, args = {}) {
  requirePrincipal(principal);
  if (!isPlainObject(args)) throw makeError('invalid', 'Invalid arguments');
  const ns = parseScopeNamespace(args.scope, args.namespace);
  if (!ns.canonical) throw makeError('invalid', 'Invalid namespace');

  const key = validateKey(args.key);
  const owner = resolveOwner(principal, args, ns.scope);
  checkWritePermission(principal, ns, owner, key);

  validateValueForNamespace(ns, args.value);
  serializeValue(args.value);

  const ttlRequired = ns.scope === 'global' && ns.section === 'status';
  const ttlSeconds = validateTtl(args.ttl_seconds, ttlRequired);
  const expectedRequired = ns.scope === 'global' && (ns.section === 'settings' || ns.section === 'flags');
  const expectedVersion = validateExpectedVersion(args.expected_version, expectedRequired);

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = ttlSeconds === null ? null : new Date(nowMs + ttlSeconds * 1000).toISOString();

  let row;
  try {
    row = await store.putState({
      owner,
      namespace: ns.canonical,
      key,
      value: args.value,
      expectedVersion,
      ttlSeconds,
      expiresAt,
      actor: principal.passport,
      now: nowIso,
      log: ns.log
    });
  } catch (err) {
    throw normalizeStoreError(err);
  }
  return mapItem(row, nowMs);
}

async function deleteState(store, principal, args = {}) {
  requirePrincipal(principal);
  if (!isPlainObject(args)) throw makeError('invalid', 'Invalid arguments');
  const ns = parseScopeNamespace(args.scope, args.namespace);
  if (!ns.canonical) throw makeError('invalid', 'Invalid namespace');

  const key = validateKey(args.key);
  const owner = resolveOwner(principal, args, ns.scope);
  checkWritePermission(principal, ns, owner, key);

  const expectedRequired = ns.scope === 'global' && (ns.section === 'settings' || ns.section === 'flags');
  const expectedVersion = validateExpectedVersion(args.expected_version, expectedRequired);

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  let row;
  try {
    row = await store.deleteStateRecord({
      owner,
      namespace: ns.canonical,
      key,
      expectedVersion,
      actor: principal.passport,
      now: nowIso,
      log: ns.log
    });
  } catch (err) {
    throw normalizeStoreError(err);
  }

  return {
    scope: ns.scope,
    namespace: ns.section,
    key,
    version: Number(row.version),
    deleted: true,
    deleted_at: toIso(row.deleted_at) || nowIso
  };
}

module.exports = {
  getState,
  setState,
  deleteState,
  MAX_VALUE_BYTES,
  MAX_LIVE_KEYS,
  MAX_RESPONSE_BYTES
};
