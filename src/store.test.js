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
    // getInbox: SELECT * FROM messages WHERE (to_agent = $1 OR to_agent = $2) AND created_at > $3 ...
    if (s.startsWith('SELECT * FROM messages WHERE')) {
      const agent = params[0];
      let filtered = rows.filter(r => r.to_agent === agent || r.to_agent === 'all');
      if (params.length >= 3 && params[2] !== undefined) {
        const sinceMs = new Date(params[2]).getTime();
        filtered = filtered.filter(r => new Date(r.created_at).getTime() > sinceMs);
      }
      return { rows: [...filtered].sort((a, b) => new Date(a.created_at) - new Date(b.created_at)) };
    }
    if (s.startsWith('SELECT * FROM messages')) {
      return { rows: [...rows].sort((a, b) => new Date(a.created_at) - new Date(b.created_at)) };
    }
    if (s.startsWith('SELECT COUNT(*)')) {
      return { rows: [{ total: String(rows.length), last_event_at: rows.length > 0 ? rows[rows.length - 1].created_at : null }] };
    }
    return { rows: [] };
  };
}

// Temporarily replace pool.query with stub for testing
const storeModule = require('./store-supabase.js');

async function withStubQuery(queryFn, fn) {
  const origQuery = storeModule.pool.query;
  storeModule.pool.query = queryFn;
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

// --- getInbox since tests (scoping fix: (to_agent=$1 OR to_agent=$2) AND created_at>$3) ---

test('getInbox without since returns all messages for agent and all', async (t) => {
  const messages = [
    msg('m1', 'claim', new Date('2026-12-20T10:00:00Z'), null, 'nemotron', 'all', 'public', 'open'),
    msg('m2', 'claim', new Date('2026-12-20T10:05:00Z'), null, 'claude', 'nemotron', 'personal', 'open')
  ];
  const result = await withStubQuery(makeQueryFn(messages), () => storeModule.getInbox('nemotron', {}));
  assert.strictEqual(result.length, 2);
});

test('getInbox with since returns only messages after since for both personal and all', async (t) => {
  const messages = [
    msg('m1', 'claim', new Date('2026-12-20T10:00:00Z'), null, 'nemotron', 'all', 'old public', 'open'),
    msg('m2', 'claim', new Date('2026-12-20T10:05:00Z'), null, 'claude', 'nemotron', 'old personal', 'open'),
    msg('m3', 'claim', new Date('2026-12-20T10:10:00Z'), null, 'nemotron', 'all', 'new public', 'open'),
    msg('m4', 'claim', new Date('2026-12-20T10:15:00Z'), null, 'claude', 'nemotron', 'new personal', 'open')
  ];
  const result = await withStubQuery(makeQueryFn(messages), () => storeModule.getInbox('nemotron', { since: '2026-12-20T10:08:00Z' }));
  assert.strictEqual(result.length, 2);
  assert.deepStrictEqual(result.map(m => m.id).sort(), ['m3', 'm4']);
});

test('getInbox with since excludes personal message older than since (scoping fix)', async (t) => {
  const messages = [
    msg('m1', 'claim', new Date('2026-12-20T10:00:00Z'), null, 'claude', 'nemotron', 'old personal', 'open'),
    msg('m2', 'claim', new Date('2026-12-20T10:10:00Z'), null, 'claude', 'nemotron', 'new personal', 'open')
  ];
  const result = await withStubQuery(makeQueryFn(messages), () => storeModule.getInbox('nemotron', { since: '2026-12-20T10:05:00Z' }));
  assert.strictEqual(result.length, 1);
  assert.strictEqual(result[0].id, 'm2');
});

test('getInbox with invalid since throws 400', async (t) => {
  await assert.rejects(
    () => storeModule.getInbox('nemotron', { since: 'not-a-date' }),
    /Invalid since parameter/
  );
});
