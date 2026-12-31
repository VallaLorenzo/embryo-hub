'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

// Stub pool query function that mimics pg.Pool.query(sql, params) -> { rows: [...] }
// Uses in-memory messages instead of a real PostgreSQL database.
function makeQueryFn(messages) {
  const rows = messages.map(m => ({
    id: m.id,
    parent_id: m.parent_id || null,
    topic: m.topic || 'general',
    round: m.round || 1,
    from_agent: m.from || 'coordinator',
    to_agent: m.to || 'all',
    kind: m.kind || 'claim',
    status: m.status || 'open',
    created_at: m.created_at instanceof Date ? m.created_at : new Date(m.created_at),
    text: m.text || '',
    meta: m.meta || null
  }));
  return async (sql, params = []) => {
    const s = String(sql || '').trim();
    if (s.startsWith('SELECT * FROM messages ORDER BY created_at ASC')) {
      return { rows: [...rows].sort((a, b) => new Date(a.created_at) - new Date(b.created_at)) };
    }
    if (s.startsWith('SELECT * FROM messages')) {
      return { rows: [...rows].sort((a, b) => new Date(a.created_at) - new Date(b.created_at)) };
    }
    if (s.startsWith('SELECT COUNT(*)')) {
      return { rows: [{ total: String(rows.length), last_event_at: rows.length > 0 ? rows[rows.length - 1].created_at : null }] };
    }
    if (s.startsWith('SELECT * FROM messages WHERE to_agent')) {
      const agent = params[0];
      return { rows: rows.filter(r => r.to_agent === agent || r.to_agent === 'all').sort((a, b) => new Date(a.created_at) - new Date(b.created_at)) };
    }
    return { rows: [] };
  };
}

// Temporarily replace pool.query with stub for testing
const storeModule = require('./store-supabase.js');

async function withStubQuery(queryFn, fn) {
  const origQuery = storeModule.pool.query;
  storeModule.pool.query = queryFn;
  storeModule.setPoolForTesting(storeModule.pool); // сброс кэша ленты
  try {
    return await fn();
  } finally {
    storeModule.pool.query = origQuery;
  }
}

const msg = (id, kind, created_at, parent_id, from, to, text, status) => ({
  id, kind, created_at, parent_id, from, to, text, status
});

const baseTime = new Date('2026-12-20T10:00:00Z');

// --- getBootstrapState tests ---

test('getBootstrapState empty messages returns empty summary', async (t) => {
  const queryFn = makeQueryFn([]);
  const result = await withStubQuery(queryFn, () => storeModule.getBootstrapState({}));
  assert.strictEqual(result.threads_summary.length, 0);
  assert.strictEqual(result.recent_events.length, 0);
  assert.strictEqual(result.meta.messages_total, 0);
  assert.strictEqual(result.meta.last_event_at, null);
  assert.ok(result.generated_at);
  assert.ok(typeof result.generated_at === 'string');
});

test('getBootstrapState returns threads_summary with thread_status', async (t) => {
  const messages = [
    msg('m1', 'claim', new Date('2026-12-20T10:00:00Z'), null, 'nemotron', 'all', 'root claim', 'open'),
    msg('m2', 'closure-proposal', new Date('2026-12-20T10:05:00Z'), 'm1', 'gemini', 'nemotron', 'close?', 'open'),
    msg('m3', 'closure', new Date('2026-12-20T10:10:00Z'), 'm2', 'claude', 'all', 'closing', 'open')
  ];
  const queryFn = makeQueryFn(messages);
  const result = await withStubQuery(queryFn, () => storeModule.getBootstrapState({}));
  assert.strictEqual(result.threads_summary.length, 1);
  const thread = result.threads_summary[0];
  assert.strictEqual(thread.id, 'm1');
  assert.strictEqual(thread.message_count, 3);
  assert.strictEqual(thread.thread_status, 'closed');
  assert.strictEqual(thread.closed_at, new Date('2026-12-20T10:10:00Z').toISOString());
  assert.strictEqual(thread.last_activity, new Date('2026-12-20T10:10:00Z').toISOString());
  // B2 regression: last_activity is an ISO string, not a Date object with .toISOString()
  assert.strictEqual(typeof thread.last_activity, 'string');
  assert.strictEqual(thread.last_activity, '2026-12-20T10:10:00.000Z');
});

test('getBootstrapState recent_events clamped by limit', async (t) => {
  const messages = [
    msg('m1', 'claim', new Date('2026-12-20T10:00:00Z'), null, 'nemotron', 'all', 'a', 'open'),
    msg('m2', 'claim', new Date('2026-12-20T10:01:00Z'), null, 'claude', 'all', 'b', 'open'),
    msg('m3', 'claim', new Date('2026-12-20T10:02:00Z'), null, 'gemini', 'all', 'c', 'open')
  ];
  const queryFn = makeQueryFn(messages);
  const result = await withStubQuery(queryFn, () => storeModule.getBootstrapState({ limit: 2 }));
  assert.strictEqual(result.recent_events.length, 2);
  // Most recent first (reverse of ASC order)
  assert.strictEqual(result.recent_events[0].id, 'm3');
  assert.strictEqual(result.recent_events[1].id, 'm2');
});

test('getBootstrapState limit clamped to 1..200', async (t) => {
  const messages = [msg('m1', 'claim', new Date('2026-12-20T10:00:00Z'), null, 'nemotron', 'all', 'a', 'open')];
  const queryFn = makeQueryFn(messages);
  // limit=0 -> clamped to 1
  const r1 = await withStubQuery(queryFn, () => storeModule.getBootstrapState({ limit: 0 }));
  assert.strictEqual(r1.recent_events.length, 1);
  // limit=9999 -> clamped to 200 (but we only have 1 message)
  const r2 = await withStubQuery(queryFn, () => storeModule.getBootstrapState({ limit: 9999 }));
  assert.strictEqual(r2.recent_events.length, 1);
});

// --- getThread tests ---

test('getThread returns thread_status over whole subtree', async (t) => {
  const messages = [
    msg('root', 'claim', new Date('2026-12-20T10:00:00Z'), null, 'nemotron', 'all', 'root', 'open'),
    msg('child1', 'claim', new Date('2026-12-20T10:05:00Z'), 'root', 'claude', 'all', 'child1', 'open'),
    msg('child2', 'closure-proposal', new Date('2026-12-20T10:10:00Z'), 'root', 'gemini', 'all', 'close?', 'open'),
    msg('child3', 'closure', new Date('2026-12-20T10:15:00Z'), 'root', 'claude', 'all', 'closing', 'open')
  ];
  const queryFn = makeQueryFn(messages);
  const thread = await withStubQuery(queryFn, () => storeModule.getThread('child2'));
  assert.ok(thread);
  assert.strictEqual(thread.root_to_node.length, 2); // root -> child2
  assert.strictEqual(thread.root_to_node[0].id, 'root');
  assert.strictEqual(thread.root_to_node[1].id, 'child2');
  assert.strictEqual(thread.thread_status, 'closed');
  assert.strictEqual(thread.closed_at, new Date('2026-12-20T10:15:00Z').toISOString());
  // child3 IS the closure message itself, so after_closure_ids is empty
  assert.deepStrictEqual(thread.after_closure_ids, []);
});

test('getThread returns null for missing message', async (t) => {
  const queryFn = makeQueryFn([]);
  const thread = await withStubQuery(queryFn, () => storeModule.getThread('nonexistent'));
  assert.strictEqual(thread, null);
});

test('getThread B2 regression: closed_at and after_closure_ids are strings/arrays', async (t) => {
  const messages = [
    msg('root', 'claim', new Date('2026-12-20T10:00:00Z'), null, 'nemotron', 'all', 'root', 'open'),
    msg('c1', 'closure-proposal', new Date('2026-12-20T10:05:00Z'), 'root', 'claude', 'all', 'close?', 'open'),
    msg('c2', 'closure', new Date('2026-12-20T10:10:00Z'), 'root', 'claude', 'all', 'closing', 'open')
  ];
  const queryFn = makeQueryFn(messages);
  const thread = await withStubQuery(queryFn, () => storeModule.getThread('c2'));
  // closed_at should be an ISO string (mapRow converts Date to string)
  const closedAtStr = typeof thread.closed_at === 'string' ? thread.closed_at : thread.closed_at.toISOString();
  assert.strictEqual(closedAtStr, '2026-12-20T10:10:00.000Z');
  assert.deepStrictEqual(thread.after_closure_ids, []);
  // c2 itself is NOT in after_closure_ids (only messages strictly after closure)
});

// --- appendMessage basic test with stub ---

test('appendMessage returns message with normalized kind', async (t) => {
  const queryFn = makeQueryFn([]);
  const result = await withStubQuery(queryFn, async () => {
    return storeModule.appendMessage({
      id: 'msg_test_1',
      parent_id: null,
      topic: 'general',
      round: 1,
      from: 'nemotron',
      to: 'all',
      kind: 'CLAIM', // uppercase - should be normalized
      status: 'open',
      text: 'test message'
    });
  });
  assert.strictEqual(result.kind, 'claim'); // normalized to lowercase
  assert.strictEqual(result.text, 'test message');
});

// --- meta column passthrough ---

test('appendMessage stores meta as JSON string in stub', async (t) => {
  const queryFn = makeQueryFn([]);
  const result = await withStubQuery(queryFn, async () => {
    return storeModule.appendMessage({
      id: 'msg_test_2',
      parent_id: null,
      topic: 'general',
      round: 1,
      from: 'nemotron',
      to: 'all',
      kind: 'claim',
      status: 'open',
      text: 'with meta',
      meta: { grace_until: '2026-12-21T00:00:00Z', quorum_min: 2 }
    });
  });
  assert.deepStrictEqual(result.meta, { grace_until: '2026-12-21T00:00:00Z', quorum_min: 2 });
});

// --- getThread: subtree (GET /thread/:id?tree=1) ---

test('getThread without options has no subtree field (API without tree=1 is unchanged)', async (t) => {
  const messages = [
    msg('root', 'claim', new Date('2026-12-20T10:00:00Z'), null, 'n', 'all', 'root', 'open'),
    msg('c1', 'claim', new Date('2026-12-20T10:01:00Z'), 'root', 'n', 'all', 'c1', 'open')
  ];
  const thread = await withStubQuery(makeQueryFn(messages), () => storeModule.getThread('root'));
  assert.ok(!('subtree' in thread));
  assert.deepStrictEqual(Object.keys(thread).sort(), ['after_closure_ids', 'closed_at', 'replies', 'root_to_node', 'thread_status']);
  assert.deepStrictEqual(thread.replies.map(m => m.id), ['c1']);
});

test('getThread includeSubtree returns all descendants of the node at any depth, created_at ASC', async (t) => {
  const messages = [
    msg('root', 'claim', new Date('2026-12-20T10:00:00Z'), null, 'n', 'all', 'root', 'open'),
    msg('a', 'claim', new Date('2026-12-20T10:01:00Z'), 'root', 'n', 'all', 'a', 'open'),
    msg('a1', 'claim', new Date('2026-12-20T10:02:00Z'), 'a', 'n', 'all', 'a1', 'open'),
    msg('a1x', 'claim', new Date('2026-12-20T10:03:00Z'), 'a1', 'n', 'all', 'a1x', 'open'),
    msg('a1x1', 'claim', new Date('2026-12-20T10:04:00Z'), 'a1x', 'n', 'all', 'a1x1', 'open'),
    msg('ab', 'claim', new Date('2026-12-20T10:05:00Z'), 'a', 'n', 'all', 'ab', 'open')
  ];
  // subtree of 'a': a1, a1x, a1x1, ab (no root, no 'a' itself)
  const thread = await withStubQuery(makeQueryFn(messages), () => storeModule.getThread('a', { includeSubtree: true }));
  assert.deepStrictEqual(thread.subtree.map(m => m.id), ['a1', 'a1x', 'a1x1', 'ab']);
  for (const m of thread.subtree) assert.ok(m.parent_id, 'parent_id must be present');
  assert.strictEqual(thread.subtree.find(m => m.id === 'a1x1').parent_id, 'a1x');

  // subtree of the root: everything below it; replies are still direct children only
  const rootThread = await withStubQuery(makeQueryFn(messages), () => storeModule.getThread('root', { includeSubtree: true }));
  assert.deepStrictEqual(rootThread.subtree.map(m => m.id), ['a', 'a1', 'a1x', 'a1x1', 'ab']);
  assert.deepStrictEqual(rootThread.replies.map(m => m.id), ['a']);

  // leaf: empty subtree
  const leafThread = await withStubQuery(makeQueryFn(messages), () => storeModule.getThread('ab', { includeSubtree: true }));
  assert.deepStrictEqual(leafThread.subtree, []);
});

test('getThread: cycle in data does not hang (visited guard)', async (t) => {
  const messages = [
    msg('root', 'claim', new Date('2026-12-20T10:00:00Z'), null, 'n', 'all', 'root', 'open'),
    msg('child', 'claim', new Date('2026-12-20T10:01:00Z'), 'root', 'n', 'all', 'child', 'open'),
    msg('cycA', 'claim', new Date('2026-12-20T10:02:00Z'), 'cycB', 'n', 'all', 'A', 'open'),
    msg('cycB', 'claim', new Date('2026-12-20T10:03:00Z'), 'cycA', 'n', 'all', 'B', 'open')
  ];
  // a cycle unreachable from the root is not included
  const thread = await withStubQuery(makeQueryFn(messages), () => storeModule.getThread('root', { includeSubtree: true }));
  assert.deepStrictEqual(thread.subtree.map(m => m.id), ['child']);
  // opening a node that is part of the cycle terminates and returns only the other node
  const cyc = await withStubQuery(makeQueryFn(messages), () => storeModule.getThread('cycA', { includeSubtree: true }));
  assert.ok(cyc);
  assert.deepStrictEqual(cyc.subtree.map(m => m.id), ['cycB']);
});

// --- getInbox / since tests (task inbox-since) ---
// The stub below does NOT just filter parameters in JS: it parses the WHERE clause
// with SQL precedence (AND binds tighter than OR) and evaluates parenthesised groups
// as a unit. If the parentheses around `to_agent = $1 OR to_agent = $2` are dropped,
// the SQL becomes `to_agent = $1 OR to_agent = $2 AND created_at > $3`, the personal
// branch stops being filtered by since, and the "personal message older than since"
// test fails — i.e. the mutation is caught.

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

function evalInboxCondition(expr, row, params) {
  const orParts = splitTopLevel(expr, 'OR');
  if (orParts.length > 1) return orParts.some(p => evalInboxCondition(p, row, params));
  const andParts = splitTopLevel(expr, 'AND');
  if (andParts.length > 1) return andParts.every(p => evalInboxCondition(p, row, params));
  const e = expr.trim();
  if (isWrappedInParens(e)) return evalInboxCondition(e.slice(1, -1), row, params);
  const eq = e.match(/^to_agent\s*=\s*\$(\d+)$/);
  if (eq) return row.to_agent === params[Number(eq[1]) - 1];
  const gt = e.match(/^created_at\s*>\s*\$(\d+)$/);
  if (gt) return row.created_at > new Date(params[Number(gt[1]) - 1]);
  const any = e.match(/^topic\s*=\s*ANY\(\$(\d+)\)$/);
  if (any) {
    const arr = params[Number(any[1]) - 1];
    return Array.isArray(arr) && arr.includes(row.topic);
  }
  const ne = e.match(/^topic\s*<>\s*\$(\d+)$/);
  if (ne) return row.topic !== params[Number(ne[1]) - 1];
  const notLike = e.match(/^topic\s+NOT\s+LIKE\s*\$(\d+)$/);
  if (notLike) {
    const pattern = params[Number(notLike[1]) - 1];
    // Simple glob: % matches any chars, ? matches single char
    const re = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/\?/g, '.') + '$');
    return !re.test(row.topic);
  }
  const kindAll = e.match(/^kind\s*<>\s*ALL\(\$(\d+)\)$/);
  if (kindAll) {
    const arr = params[Number(kindAll[1]) - 1];
    return Array.isArray(arr) && !arr.includes(row.kind);
  }
  const notLikeLit = e.match(/^topic\s+NOT\s+LIKE\s+'([^']*)'$/);
  if (notLikeLit) {
    const re = new RegExp('^' + notLikeLit[1].replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/\?/g, '.') + '$');
    return !re.test(row.topic);
  }
  throw new Error('cannot evaluate WHERE atom: ' + e);
}

function makeInboxQueryFn(messages) {
  const rows = messages.map(m => ({
    id: m.id,
    parent_id: m.parent_id || null,
    topic: m.topic || 'general',
    round: m.round || 1,
    from_agent: m.from || 'coordinator',
    to_agent: m.to || 'all',
    kind: m.kind || 'claim',
    status: m.status || 'open',
    created_at: m.created_at instanceof Date ? m.created_at : new Date(m.created_at),
    text: m.text || '',
    meta: m.meta || null
  }));
  const calls = [];
  const query = async (sql, params = []) => {
    const s = String(sql || '').trim();
    const m = s.match(/^SELECT \* FROM messages WHERE (.*?) ORDER BY created_at ASC$/);
    if (!m) throw new Error('unexpected inbox SQL shape: ' + s);
    calls.push({ sql: s, params: [...params] });
    return {
      rows: rows
        .filter(r => evalInboxCondition(m[1], r, params))
        .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
    };
  };
  return { query, calls };
}

const SINCE = '2026-12-20T10:05:00.000Z';
const inboxFixture = () => [
  msg('p-old', 'claim', new Date('2026-12-20T10:01:00Z'), null, 'claude', 'deepseek', 'old personal', 'open'),
  msg('p-new', 'claim', new Date('2026-12-20T10:06:00Z'), null, 'claude', 'deepseek', 'new personal', 'open'),
  msg('all-old', 'claim', new Date('2026-12-20T10:02:00Z'), null, 'claude', 'all', 'old all', 'open'),
  msg('all-new', 'claim', new Date('2026-12-20T10:07:00Z'), null, 'claude', 'all', 'new all', 'open'),
  msg('other-old', 'claim', new Date('2026-12-20T10:03:00Z'), null, 'claude', 'nemotron', 'old other', 'open'),
  msg('other-new', 'claim', new Date('2026-12-20T10:08:00Z'), null, 'claude', 'nemotron', 'new other', 'open')
];

test('getInbox (а): personal message older than since is NOT returned', async (t) => {
  const stub = makeInboxQueryFn(inboxFixture());
  const list = await withStubQuery(stub.query, () => storeModule.getInbox('deepseek', { since: SINCE }));
  assert.ok(!list.some(m => m.id === 'p-old'), 'p-old must be filtered by since');
});

test('getInbox (б): personal message newer than since is returned', async (t) => {
  const stub = makeInboxQueryFn(inboxFixture());
  const list = await withStubQuery(stub.query, () => storeModule.getInbox('deepseek', { since: SINCE }));
  assert.ok(list.some(m => m.id === 'p-new'), 'p-new must be returned');
});

test('getInbox (в): to=all older than since excluded, newer returned', async (t) => {
  const stub = makeInboxQueryFn(inboxFixture());
  const list = await withStubQuery(stub.query, () => storeModule.getInbox('deepseek', { since: SINCE }));
  assert.ok(!list.some(m => m.id === 'all-old'), 'all-old must be excluded');
  assert.ok(list.some(m => m.id === 'all-new'), 'all-new must be returned');
  assert.deepStrictEqual(list.map(m => m.id), ['p-new', 'all-new']);
});

test('getInbox (г): without since returns everything addressed to the agent and to=all', async (t) => {
  const stub = makeInboxQueryFn(inboxFixture());
  const list = await withStubQuery(stub.query, () => storeModule.getInbox('deepseek', {}));
  assert.deepStrictEqual(list.map(m => m.id), ['p-old', 'all-old', 'p-new', 'all-new']);
  assert.deepStrictEqual(stub.calls[0].params, ['deepseek', 'all', ['closure-proposal', 'closure', 'hide']]);
  assert.ok(!/created_at\s*>/.test(stub.calls[0].sql), 'no since condition without since');
  assert.ok(/kind\s*<>\s*ALL\(\$3\)/.test(stub.calls[0].sql), 'excludes service kinds by default');
  assert.ok(/topic\s+NOT\s+LIKE\s+'memory-%'/.test(stub.calls[0].sql), 'excludes memory-* by default');
});

test('getInbox (д): messages of another agent never appear (with or without since)', async (t) => {
  const stub = makeInboxQueryFn(inboxFixture());
  const withSince = await withStubQuery(stub.query, () => storeModule.getInbox('deepseek', { since: SINCE }));
  const withoutSince = await withStubQuery(stub.query, () => storeModule.getInbox('deepseek', {}));
  for (const list of [withSince, withoutSince]) {
    assert.ok(!list.some(m => m.to === 'nemotron'), 'other agent inbox must not leak');
    assert.ok(!list.some(m => m.id === 'other-old' || m.id === 'other-new'));
  }
});

test('getInbox: SQL groups the OR condition in parentheses and passes since as $3', async (t) => {
  const stub = makeInboxQueryFn(inboxFixture());
  await withStubQuery(stub.query, () => storeModule.getInbox('deepseek', { since: SINCE }));
  assert.strictEqual(
    stub.calls[0].sql,
    'SELECT * FROM messages WHERE (to_agent = $1 OR to_agent = $2) AND created_at > $3 AND kind <> ALL($4) AND topic NOT LIKE \'memory-%\' ORDER BY created_at ASC'
  );
  assert.deepStrictEqual(stub.calls[0].params, ['deepseek', 'all', SINCE, ['closure-proposal', 'closure', 'hide']]);

  const stub2 = makeInboxQueryFn(inboxFixture());
  await withStubQuery(stub2.query, () => storeModule.getInbox('deepseek', {}));
  assert.strictEqual(
    stub2.calls[0].sql,
    'SELECT * FROM messages WHERE (to_agent = $1 OR to_agent = $2) AND kind <> ALL($3) AND topic NOT LIKE \'memory-%\' ORDER BY created_at ASC'
  );
  assert.deepStrictEqual(stub2.calls[0].params, ['deepseek', 'all', ['closure-proposal', 'closure', 'hide']]);
});

test('getInbox (е): invalid since throws Invalid since parameter', async (t) => {
  const stub = makeInboxQueryFn(inboxFixture());
  await assert.rejects(
    () => withStubQuery(stub.query, () => storeModule.getInbox('deepseek', { since: 'not-a-date' })),
    /Invalid since parameter/
  );
});

test('getInbox: null / empty / blank since means "no since filter" (server passes null without ?since)', async (t) => {
  for (const since of [null, '', '   ']) {
    const stub = makeInboxQueryFn(inboxFixture());
    const list = await withStubQuery(stub.query, () => storeModule.getInbox('deepseek', { since }));
    assert.deepStrictEqual(list.map(m => m.id), ['p-old', 'all-old', 'p-new', 'all-new'], JSON.stringify(since));
    assert.deepStrictEqual(stub.calls[0].params, ['deepseek', 'all', ['closure-proposal', 'closure', 'hide']]);
  }
});

test('getInbox: explicit topic overrides default memory-* exclusion', async (t) => {
  const fixture = inboxFixture().concat([
    msg('mem-1', 'claim', new Date('2026-12-20T10:09:00Z'), null, 'claude', 'deepseek', 'memory topic', 'open')
  ]);
  fixture[fixture.length - 1].topic = 'memory-nemotron';
  const stub = makeInboxQueryFn(fixture);
  const list = await withStubQuery(stub.query, () => storeModule.getInbox('deepseek', { topic: 'memory-nemotron' }));
  assert.ok(list.some(m => m.id === 'mem-1'), 'explicit topic memory-nemotron is returned');
  assert.deepStrictEqual(stub.calls[0].params, ['deepseek', 'all', ['memory-nemotron'], ['closure-proposal', 'closure', 'hide']]);
  assert.ok(/topic\s*=\s*ANY\(\$3\)/.test(stub.calls[0].sql), 'topic = ANY condition');
  assert.ok(!/topic\s+NOT\s+LIKE\s+'memory-%'/.test(stub.calls[0].sql), 'no default memory-* exclusion when topic set');
});

test('getInbox: exclude_topics filters matching topics', async (t) => {
  const fixture = inboxFixture().concat([
    msg('mem-1', 'claim', new Date('2026-12-20T10:09:00Z'), null, 'claude', 'deepseek', 'memory topic', 'open')
  ]);
  fixture[fixture.length - 1].topic = 'memory-nemotron';
  const stub = makeInboxQueryFn(fixture);
  const list = await withStubQuery(stub.query, () => storeModule.getInbox('deepseek', { exclude_topics: ['memory-*'] }));
  assert.ok(!list.some(m => m.id === 'mem-1'), 'memory-* excluded by pattern');
  assert.ok(list.some(m => m.id === 'p-new'), 'non-memory topic still returned');
});

test('getInbox: include_service=false excludes service kinds', async (t) => {
  const fixture = inboxFixture().concat([
    msg('svc-1', 'closure', new Date('2026-12-20T10:10:00Z'), null, 'claude', 'deepseek', 'service closure', 'open')
  ]);
  const stub = makeInboxQueryFn(fixture);
  const list = await withStubQuery(stub.query, () => storeModule.getInbox('deepseek', {}));
  assert.ok(!list.some(m => m.id === 'svc-1'), 'service kind excluded by default');
  assert.deepStrictEqual(stub.calls[0].params, ['deepseek', 'all', ['closure-proposal', 'closure', 'hide']]);
});

test('getInbox: include_service=true includes service kinds', async (t) => {
  const fixture = inboxFixture().concat([
    msg('svc-1', 'closure', new Date('2026-12-20T10:10:00Z'), null, 'claude', 'deepseek', 'service closure', 'open')
  ]);
  const stub = makeInboxQueryFn(fixture);
  const list = await withStubQuery(stub.query, () => storeModule.getInbox('deepseek', { include_service: true }));
  assert.ok(list.some(m => m.id === 'svc-1'), 'service kind included with include_service=true');
});

test('getInbox: since boundary — created_at === since is NOT included', async (t) => {
  const fixture = inboxFixture();
  const atSince = msg('at-since', 'claim', new Date(SINCE), null, 'claude', 'deepseek', 'exactly since', 'open');
  const stub = makeInboxQueryFn(fixture.concat([atSince]));
  const list = await withStubQuery(stub.query, () => storeModule.getInbox('deepseek', { since: SINCE }));
  assert.ok(!list.some(m => m.id === 'at-since'), 'created_at === since excluded');
});

test('getInbox: topic array AND exclude_topics combine', async (t) => {
  const fixture = inboxFixture().concat([
    msg('t1', 'claim', new Date('2026-12-20T10:11:00Z'), null, 'claude', 'deepseek', 'topic one', 'open'),
    msg('t2', 'claim', new Date('2026-12-20T10:12:00Z'), null, 'claude', 'deepseek', 'topic two', 'open')
  ]);
  fixture[fixture.length - 2].topic = 'topic-one';
  fixture[fixture.length - 1].topic = 'topic-two';
  const stub = makeInboxQueryFn(fixture);
  const list = await withStubQuery(stub.query, () => storeModule.getInbox('deepseek', { topic: ['topic-one', 'topic-two'], exclude_topics: ['topic-two'] }));
  assert.ok(list.some(m => m.id === 't1'), 'topic-one included');
  assert.ok(!list.some(m => m.id === 't2'), 'topic-two excluded');
});

test('readAll: after the first full load only new rows are fetched', async () => {
  const row = (id, at) => ({ id, parent_id: null, topic: 't', round: 1, from_agent: 'a', to_agent: 'all',
    kind: 'claim', status: 'open', created_at: new Date(at), text: id, meta: null });
  const calls = [];
  const origQuery = storeModule.pool.query;
  storeModule.pool.query = async (q, p) => {
    if (!/^SELECT/.test(q)) return { rows: [] };
    calls.push({ q, p });
    return { rows: p ? [row('m1', '2026-01-01T00:00:00Z'), row('m2', '2026-01-01T00:01:00Z')] : [row('m1', '2026-01-01T00:00:00Z')] };
  };
  storeModule.setPoolForTesting(storeModule.pool);
  try {
    assert.strictEqual((await storeModule.readAll()).length, 1);
    assert.deepStrictEqual((await storeModule.filterMessages({})).map(m => m.id), ['m1', 'm2']);
    assert.match(calls[1].q, /WHERE created_at > \$1/);
    assert.strictEqual(calls[1].p[0], '2025-12-31T23:58:00.000Z');
  } finally {
    storeModule.pool.query = origQuery;
  }
});
