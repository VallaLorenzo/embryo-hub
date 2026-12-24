'use strict';
// Preload for server.test.js: replaces the `pg` module with an in-memory Pool,
// so the real server.js can run without PostgreSQL. Test-only.
const Module = require('module');
const rows = [];

function runQuery(q, p) {
  if (/INSERT INTO messages/.test(q)) {
    rows.push({ id: p[0], parent_id: p[1], topic: p[2], round: p[3], from_agent: p[4], to_agent: p[5],
      kind: p[6], status: p[7], text: p[8], meta: p[9] ? JSON.parse(p[9]) : null, created_at: new Date() });
    return { rows: [] };
  }
  if (/WHERE id = \$1/.test(q)) return { rows: rows.filter(r => r.id === p[0]) };
  if (/FROM messages/.test(q)) return { rows: rows.slice() };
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
