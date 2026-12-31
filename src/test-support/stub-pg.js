'use strict';
// Preload for server.test.js: replaces the `pg` module with an in-memory Pool,
// so the real server.js can run without PostgreSQL. Test-only.
const Module = require('module');
const rows = [];
const stateRows = [];
const stateLogRows = [];

function cloneJson(v) {
  return v === null || v === undefined ? v : JSON.parse(JSON.stringify(v));
}

function cloneStateRow(r) {
  return {
    owner: r.owner,
    namespace: r.namespace,
    key: r.key,
    value: cloneJson(r.value),
    version: r.version,
    ttl_seconds: r.ttl_seconds,
    expires_at: r.expires_at ? new Date(r.expires_at) : null,
    created_at: r.created_at ? new Date(r.created_at) : null,
    updated_at: r.updated_at ? new Date(r.updated_at) : null,
    deleted_at: r.deleted_at ? new Date(r.deleted_at) : null
  };
}

function cloneLogRow(r) {
  return {
    ...r,
    at: r.at ? new Date(r.at) : null,
    old_value: cloneJson(r.old_value),
    new_value: cloneJson(r.new_value)
  };
}

function splitTopLevel(expr, op) {
  const parts = [];
  let depth = 0;
  let start = 0;
  const token = ` ${op} `;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (depth === 0 && expr.startsWith(token, i)) {
      parts.push(expr.slice(start, i));
      i += token.length - 1;
      start = i + 1;
    }
  }
  parts.push(expr.slice(start));
  return parts.map(p => p.trim());
}

function isWrappedInParens(expr) {
  if (!expr.startsWith('(') || !expr.endsWith(')')) return false;
  let depth = 0;
  for (let i = 0; i < expr.length; i++) {
    if (expr[i] === '(') depth++;
    else if (expr[i] === ')') {
      depth--;
      if (depth === 0 && i < expr.length - 1) return false;
    }
  }
  return depth === 0;
}

// SQL LIKE pattern → JS test function. Supports % (any chars) and _ (single char).
function likePattern(pattern) {
  // Escape regex special chars except % and _
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '%') re += '.*';
    else if (ch === '_') re += '.';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + re + '$');
}

function evalCondition(expr, row, params) {
  const orParts = splitTopLevel(expr, 'OR');
  if (orParts.length > 1) return orParts.some(p => evalCondition(p, row, params));
  const andParts = splitTopLevel(expr, 'AND');
  if (andParts.length > 1) return andParts.every(p => evalCondition(p, row, params));
  const e = expr.trim();
  if (isWrappedInParens(e)) return evalCondition(e.slice(1, -1), row, params);

  // to_agent = $n
  const mTo = e.match(/^to_agent\s*=\s*\$(\d+)$/);
  if (mTo) return row.to_agent === params[Number(mTo[1]) - 1];

  // created_at > $n
  const mGt = e.match(/^created_at\s*>\s*\$(\d+)$/);
  if (mGt) return row.created_at > new Date(params[Number(mGt[1]) - 1]);

  // topic = ANY($n) — params[n-1] is an array
  const mAny = e.match(/^topic\s*=\s*ANY\(\$(\d+)\)$/);
  if (mAny) {
    const arr = params[Number(mAny[1]) - 1];
    return Array.isArray(arr) && arr.includes(row.topic);
  }

  // topic <> $n
  const mNe = e.match(/^topic\s*<>\s*\$(\d+)$/);
  if (mNe) return row.topic !== params[Number(mNe[1]) - 1];

  // topic NOT LIKE $n — pattern may contain %
  const mNotLike = e.match(/^topic\s+NOT\s+LIKE\s*\$(\d+)$/);
  if (mNotLike) {
    const pattern = params[Number(mNotLike[1]) - 1];
    return !likePattern(pattern).test(row.topic);
  }

  // kind <> ALL($n) — params[n-1] is an array
  const mKindAll = e.match(/^kind\s*<>\s*ALL\(\$(\d+)\)$/);
  if (mKindAll) {
    const arr = params[Number(mKindAll[1]) - 1];
    return Array.isArray(arr) && !arr.includes(row.kind);
  }

  // col = $n — generic equality for filterMessages dynamic WHERE builder
  // (topic, from_agent, to_agent, kind, status, parent_id, round).
  const mEq = e.match(/^([a-z_]+)\s*=\s*\$(\d+)$/);
  if (mEq) {
    const col = mEq[1];
    const raw = params[Number(mEq[2]) - 1];
    if (col === 'round') return Number(row[col]) === Number(raw);
    if (col === 'created_at') return row.created_at.getTime() === new Date(raw).getTime();
    return row[col] === raw;
  }

  // 1=1 — no-op condition from filterMessages dynamic WHERE builder
  if (e === '1=1') return true;

  // topic NOT LIKE 'memory-%' — literal pattern inlined in SQL
  const mNotLikeLit = e.match(/^topic\s+NOT\s+LIKE\s+'([^']*)'$/);
  if (mNotLikeLit) {
    return !likePattern(mNotLikeLit[1]).test(row.topic);
  }

  throw new Error('cannot evaluate WHERE atom: ' + e);
}

function runQuery(q, p) {
  const sql = String(q || '');

  if (/pg_advisory_xact_lock/i.test(sql)) return { rows: [] };

  if (/INSERT\s+INTO\s+hub_state_log/i.test(sql)) {
    stateLogRows.push({
      id: stateLogRows.length + 1,
      owner: p[0],
      namespace: p[1],
      key: p[2],
      version: Number(p[3]),
      action: p[4],
      actor: p[5],
      at: new Date(p[6]),
      old_value: p[7] === null || p[7] === undefined ? null : JSON.parse(p[7]),
      new_value: p[8] === null || p[8] === undefined ? null : JSON.parse(p[8])
    });
    return { rows: [] };
  }

  if (/FROM\s+hub_state_log/i.test(sql)) {
    const list = stateLogRows
      .filter(r => r.owner === p[0] && r.namespace === p[1] && r.key === p[2])
      .sort((a, b) => (a.version - b.version) || (a.id - b.id))
      .map(cloneLogRow);
    return { rows: list };
  }

  if (/INSERT\s+INTO\s+hub_state\b/i.test(sql)) {
    const existing = stateRows.find(r => r.owner === p[0] && r.namespace === p[1] && r.key === p[2]);
    if (existing) return { rows: [] };
    const row = {
      owner: p[0],
      namespace: p[1],
      key: p[2],
      value: JSON.parse(p[3]),
      version: Number(p[4]),
      ttl_seconds: p[5] === null || p[5] === undefined ? null : Number(p[5]),
      expires_at: p[6] === null || p[6] === undefined ? null : new Date(p[6]),
      created_at: new Date(p[7]),
      updated_at: new Date(p[8]),
      deleted_at: null
    };
    stateRows.push(row);
    return { rows: [cloneStateRow(row)] };
  }

  if (/UPDATE\s+hub_state\b/i.test(sql)) {
    const row = stateRows.find(r => r.owner === p[0] && r.namespace === p[1] && r.key === p[2]);
    if (!row) return { rows: [] };
    if (/deleted_at\s*=\s*\$4/i.test(sql) && /version\s*=\s*\$5/i.test(sql) && /AND\s+version\s*=\s*\$6/i.test(sql)) {
      if (row.deleted_at || Number(row.version) !== Number(p[5])) return { rows: [] };
      row.deleted_at = new Date(p[3]);
      row.version = Number(p[4]);
      row.updated_at = new Date(p[3]);
      return { rows: [cloneStateRow(row)] };
    }
    const isResurrect = /deleted_at\s+IS\s+NOT\s+NULL/i.test(sql);
    const isLive = /AND\s+deleted_at\s+IS\s+NULL/i.test(sql);
    if (Number(row.version) !== Number(p[8])) return { rows: [] };
    if (isResurrect && !row.deleted_at) return { rows: [] };
    if (isLive && row.deleted_at) return { rows: [] };
    row.value = JSON.parse(p[3]);
    row.version = Number(p[4]);
    row.ttl_seconds = p[5] === null || p[5] === undefined ? null : Number(p[5]);
    row.expires_at = p[6] === null || p[6] === undefined ? null : new Date(p[6]);
    row.updated_at = new Date(p[7]);
    row.deleted_at = null;
    return { rows: [cloneStateRow(row)] };
  }

  if (/COUNT\(\*\)/i.test(sql) && /FROM\s+hub_state\b/i.test(sql)) {
    const count = stateRows.filter(r => r.owner === p[0] && r.namespace === p[1] && !r.deleted_at).length;
    return { rows: [{ count }] };
  }

  if (/FROM\s+hub_state\b/i.test(sql)) {
    if (/namespace\s*=\s*ANY\(\$2\)/i.test(sql)) {
      const owner = p[0];
      const namespaces = p[1];
      const list = stateRows
        .filter(r => r.owner === owner && namespaces.includes(r.namespace) && !r.deleted_at)
        .sort((a, b) => (a.namespace < b.namespace ? -1 : a.namespace > b.namespace ? 1 : 0) ||
          (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
        .map(cloneStateRow);
      return { rows: list };
    }
    if (/key\s*=\s*\$3/i.test(sql)) {
      const row = stateRows.find(r => r.owner === p[0] && r.namespace === p[1] && r.key === p[2]);
      return { rows: row ? [cloneStateRow(row)] : [] };
    }
    return { rows: [] };
  }

  if (/INSERT INTO messages/.test(q)) {
    rows.push({ id: p[0], parent_id: p[1], topic: p[2], round: p[3], from_agent: p[4], to_agent: p[5],
      kind: p[6], status: p[7], text: p[8], meta: p[9] ? JSON.parse(p[9]) : null, created_at: new Date() });
    return { rows: [] };
  }
  if (/WHERE id = \$1/.test(q)) return { rows: rows.filter(r => r.id === p[0]) };
  if (/FROM messages/.test(q)) {
    const s = String(q || '').trim();
    // getInbox-style queries start with the grouped to_agent condition.
    const whereMatch = s.match(/^SELECT \* FROM messages WHERE \(to_agent = \$1 OR to_agent = \$2\)(.*) ORDER BY created_at ASC$/);
    // filterMessages dynamic WHERE builder: `WHERE 1=1` plus optional AND conditions
    // (topic, from_agent, to_agent, kind, status, parent_id, round, created_at > since).
    const filterMatch = s.match(/^SELECT \* FROM messages WHERE 1=1(.*) ORDER BY created_at ASC$/);
    let whereClause = null;
    if (whereMatch) whereClause = '(to_agent = $1 OR to_agent = $2)' + whereMatch[1];
    else if (filterMatch) whereClause = '1=1' + filterMatch[1];
    if (!whereClause) return { rows: rows.slice() };
    return {
      rows: rows
        .filter(r => evalCondition(whereClause, r, p))
        .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
    };
  }
  return { rows: [] };
}

class Pool {
  on() {}
  async query(q, p) { return runQuery(q, p); }
  // Minimal transactional client: BEGIN snapshots the in-memory rows, ROLLBACK restores them.
  async connect() {
    let snapshot = null;
    return {
      query: async (q, p) => {
        const stmt = String(q).trim().toUpperCase();
        if (stmt === 'BEGIN') {
          snapshot = {
            messages: rows.map(r => ({ ...r })),
            state: stateRows.map(cloneStateRow),
            log: stateLogRows.map(cloneLogRow)
          };
          return { rows: [] };
        }
        if (stmt === 'COMMIT') { snapshot = null; return { rows: [] }; }
        if (stmt === 'ROLLBACK') {
          if (snapshot) {
            rows.length = 0; for (const r of snapshot.messages) rows.push(r);
            stateRows.length = 0; for (const r of snapshot.state) stateRows.push(r);
            stateLogRows.length = 0; for (const r of snapshot.log) stateLogRows.push(r);
            snapshot = null;
          }
          return { rows: [] };
        }
        return runQuery(q, p);
      },
      release: () => {}
    };
  }
}
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'pg') return { Pool };
  return origLoad.call(this, request, ...rest);
};

module.exports = { reset, stateRows, stateLogRows };

function reset() {
  rows.length = 0;
  stateRows.length = 0;
  stateLogRows.length = 0;
}
