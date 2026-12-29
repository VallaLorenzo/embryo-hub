'use strict';
// Preload for server.test.js: replaces the `pg` module with an in-memory Pool,
// so the real server.js can run without PostgreSQL. Test-only.
const Module = require('module');
const rows = [];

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
  if (/INSERT INTO messages/.test(q)) {
    rows.push({ id: p[0], parent_id: p[1], topic: p[2], round: p[3], from_agent: p[4], to_agent: p[5],
      kind: p[6], status: p[7], text: p[8], meta: p[9] ? JSON.parse(p[9]) : null, created_at: new Date() });
    return { rows: [] };
  }
  if (/WHERE id = \$1/.test(q)) return { rows: rows.filter(r => r.id === p[0]) };
  if (/FROM messages/.test(q)) {
    const s = String(q || '').trim();
    // Only evaluate WHERE for getInbox-style queries (start with grouped to_agent condition).
    // All other message queries (filterMessages, etc.) return all rows as before.
    const whereMatch = s.match(/^SELECT \* FROM messages WHERE \(to_agent = \$1 OR to_agent = \$2\)(.*) ORDER BY created_at ASC$/);
    if (!whereMatch) return { rows: rows.slice() };
    const whereClause = '(to_agent = $1 OR to_agent = $2)' + whereMatch[1];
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
        if (stmt === 'BEGIN') { snapshot = rows.map(r => ({ ...r })); return { rows: [] }; }
        if (stmt === 'COMMIT') { snapshot = null; return { rows: [] }; }
        if (stmt === 'ROLLBACK') {
          if (snapshot) { rows.length = 0; for (const r of snapshot) rows.push(r); snapshot = null; }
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
