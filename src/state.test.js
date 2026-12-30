'use strict';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert');

const stub = require('./test-support/stub-pg.js');
const store = require('./store-supabase.js');
const state = require('./state.js');

const admin = { passport: 'root', scopes: ['read', 'write', 'admin:coordinator'] };
const writer = { passport: 'writer', scopes: ['read', 'write', 'write:state'] };
const alice = { passport: 'alice', scopes: ['read', 'write'] };
const bob = { passport: 'bob', scopes: ['read', 'write'] };

beforeEach(() => {
  stub.reset();
});

async function withNow(ms, fn) {
  const original = Date.now;
  Date.now = () => ms;
  try {
    return await fn();
  } finally {
    Date.now = original;
  }
}

async function rejectsCode(fn, code) {
  let captured = null;
  await assert.rejects(async () => {
    try {
      await fn();
    } catch (err) {
      captured = err;
      throw err;
    }
  });
  assert.ok(captured, 'expected an error');
  assert.strictEqual(captured.code, code);
  return captured;
}

test('CAS create/update and conflict with current version', async () => {
  const first = await state.setState(store, alice, {
    scope: 'personal',
    namespace: 'vars',
    key: 'counter',
    value: { n: 1 },
    expected_version: 0
  });
  assert.strictEqual(first.version, 1);
  assert.deepStrictEqual(first.value, { n: 1 });

  const conflictCreate = await rejectsCode(() => state.setState(store, alice, {
    scope: 'personal',
    namespace: 'vars',
    key: 'counter',
    value: { n: 99 },
    expected_version: 0
  }), 'conflict');
  assert.strictEqual(conflictCreate.current_version, 1);

  const second = await state.setState(store, alice, {
    scope: 'personal',
    namespace: 'vars',
    key: 'counter',
    value: { n: 2 },
    expected_version: 1
  });
  assert.strictEqual(second.version, 2);

  const conflictUpdate = await rejectsCode(() => state.setState(store, alice, {
    scope: 'personal',
    namespace: 'vars',
    key: 'counter',
    value: { n: 3 },
    expected_version: 1
  }), 'conflict');
  assert.strictEqual(conflictUpdate.current_version, 2);
  assert.match(conflictUpdate.message, /2/);
});

test('personal state is isolated: foreign owner is forbidden, admin may override', async () => {
  await state.setState(store, alice, {
    scope: 'personal',
    namespace: 'vars',
    key: 'secretish',
    value: { text: 'alice only' },
    expected_version: 0
  });

  await rejectsCode(() => state.getState(store, bob, {
    scope: 'personal',
    namespace: 'vars',
    owner: 'alice'
  }), 'forbidden');

  await rejectsCode(() => state.setState(store, bob, {
    scope: 'personal',
    namespace: 'vars',
    key: 'injected',
    owner: 'alice',
    value: 1,
    expected_version: 0
  }), 'forbidden');

  await rejectsCode(() => state.deleteState(store, bob, {
    scope: 'personal',
    namespace: 'vars',
    key: 'secretish',
    owner: 'alice'
  }), 'forbidden');

  const bobList = await state.getState(store, bob, {});
  assert.ok(!bobList.items.some(i => i.key === 'secretish'));

  const adminView = await state.getState(store, admin, {
    scope: 'personal',
    namespace: 'vars',
    owner: 'alice',
    key: 'secretish'
  });
  assert.deepStrictEqual(adminView.missing, []);
  assert.strictEqual(adminView.items.length, 1);
  assert.strictEqual(adminView.items[0].value.text, 'alice only');

  const adminWrite = await state.setState(store, admin, {
    scope: 'personal',
    namespace: 'vars',
    key: 'admin-added',
    owner: 'alice',
    value: { ok: true },
    expected_version: 0
  });
  assert.strictEqual(adminWrite.version, 1);
});

test('global/status key is owned by passport; ttl is required and reads are public', async () => {
  await rejectsCode(() => state.setState(store, alice, {
    scope: 'global',
    namespace: 'status',
    key: 'alice',
    value: { level: 'green' }
  }), 'invalid');

  await rejectsCode(() => state.setState(store, bob, {
    scope: 'global',
    namespace: 'status',
    key: 'alice',
    value: { level: 'green' },
    ttl_seconds: 60
  }), 'forbidden');

  const own = await state.setState(store, alice, {
    scope: 'global',
    namespace: 'status',
    key: 'alice',
    value: { level: 'yellow', note: 'working' },
    ttl_seconds: 60
  });
  assert.strictEqual(own.version, 1);

  const byAdmin = await state.setState(store, admin, {
    scope: 'global',
    namespace: 'status',
    key: 'bob',
    value: { level: 'red' },
    ttl_seconds: 120
  });
  assert.strictEqual(byAdmin.version, 1);

  const seenByBob = await state.getState(store, bob, { scope: 'global', namespace: 'status' });
  assert.deepStrictEqual(seenByBob.items.map(i => [i.namespace, i.key, i.value.level]), [
    ['status', 'alice', 'yellow'],
    ['status', 'bob', 'red']
  ]);

  await rejectsCode(() => state.setState(store, alice, {
    scope: 'global',
    namespace: 'status',
    key: 'alice',
    value: { level: 'purple' },
    ttl_seconds: 60
  }), 'invalid');

  await rejectsCode(() => state.setState(store, alice, {
    scope: 'global',
    namespace: 'status',
    key: 'alice',
    value: { level: 'green', note: 'x'.repeat(201) },
    ttl_seconds: 60
  }), 'invalid');
});

test('global/settings and flags require write scope and expected_version', async () => {
  await rejectsCode(() => state.setState(store, alice, {
    scope: 'global',
    namespace: 'settings',
    key: 'mode',
    value: { a: 1 },
    expected_version: 0
  }), 'forbidden');

  await rejectsCode(() => state.setState(store, writer, {
    scope: 'global',
    namespace: 'settings',
    key: 'mode',
    value: { a: 1 }
  }), 'invalid');

  const created = await state.setState(store, writer, {
    scope: 'global',
    namespace: 'settings',
    key: 'mode',
    value: { a: 1 },
    expected_version: 0
  });
  assert.strictEqual(created.version, 1);

  await rejectsCode(() => state.setState(store, writer, {
    scope: 'global',
    namespace: 'settings',
    key: 'mode',
    value: { a: 2 },
    expected_version: 0
  }), 'conflict');

  await rejectsCode(() => state.setState(store, writer, {
    scope: 'global',
    namespace: 'flags',
    key: 'beta',
    value: 'yes',
    expected_version: 0
  }), 'invalid');

  const flag = await state.setState(store, admin, {
    scope: 'global',
    namespace: 'flags',
    key: 'beta',
    value: true,
    expected_version: 0
  });
  assert.strictEqual(flag.value, true);

  await rejectsCode(() => state.deleteState(store, writer, {
    scope: 'global',
    namespace: 'settings',
    key: 'mode'
  }), 'invalid');

  const log = await store.listStateLog({ owner: '', namespace: 'global/settings', key: 'mode' });
  assert.strictEqual(log.length, 1);
  assert.strictEqual(log[0].action, 'set');
  assert.strictEqual(log[0].actor, 'writer');
  assert.strictEqual(log[0].version, 1);
  assert.strictEqual(log[0].old_value, null);
  assert.deepStrictEqual(log[0].new_value, { a: 1 });
});

test('TTL boundary: alive before expiry, expired gets gray level without mutating storage', async () => {
  const t0 = Date.parse('2026-03-01T10:00:00.000Z');
  await withNow(t0, async () => {
    const created = await state.setState(store, alice, {
      scope: 'global',
      namespace: 'status',
      key: 'alice',
      value: { level: 'green', note: 'online' },
      ttl_seconds: 60
    });
    assert.strictEqual(created.expires_at, '2026-03-01T10:01:00.000Z');
    assert.strictEqual(created.expired, false);
  });

  await withNow(t0 + 59999, async () => {
    const result = await state.getState(store, alice, {
      scope: 'global',
      namespace: 'status',
      key: 'alice'
    });
    assert.strictEqual(result.items[0].expired, false);
    assert.strictEqual(result.items[0].value.level, 'green');
  });

  await withNow(t0 + 60000, async () => {
    const result = await state.getState(store, alice, {
      scope: 'global',
      namespace: 'status',
      key: 'alice'
    });
    assert.strictEqual(result.items[0].expired, true);
    assert.deepStrictEqual(result.items[0].value, { level: 'gray', note: 'online' });
  });

  const raw = await store.listState({ owner: '', namespaces: ['global/status'] });
  assert.strictEqual(raw[0].value.level, 'green');

  for (const bad of [59, 2592001, 60.5, '60']) {
    await rejectsCode(() => state.setState(store, alice, {
      scope: 'global',
      namespace: 'status',
      key: 'alice',
      value: { level: 'green' },
      ttl_seconds: bad
    }), 'invalid');
  }
});

test('limit: 100 live keys per (owner, namespace), updates allowed at limit', async () => {
  const owner = { passport: 'limiter', scopes: ['read', 'write'] };
  for (let i = 0; i < 100; i++) {
    const r = await state.setState(store, owner, {
      scope: 'personal',
      namespace: 'vars',
      key: `k${String(i).padStart(3, '0')}`,
      value: i,
      expected_version: 0
    });
    assert.strictEqual(r.version, 1);
  }

  const err = await rejectsCode(() => state.setState(store, owner, {
    scope: 'personal',
    namespace: 'vars',
    key: 'overflow',
    value: 101,
    expected_version: 0
  }), 'limit');
  assert.strictEqual(err.limit, 100);

  const updated = await state.setState(store, owner, {
    scope: 'personal',
    namespace: 'vars',
    key: 'k000',
    value: 999,
    expected_version: 1
  });
  assert.strictEqual(updated.version, 2);

  const otherNamespace = await state.setState(store, owner, {
    scope: 'personal',
    namespace: 'signals',
    key: 'overflow',
    value: 'other namespace',
    expected_version: 0
  });
  assert.strictEqual(otherNamespace.version, 1);

  await state.deleteState(store, owner, {
    scope: 'personal',
    namespace: 'vars',
    key: 'k001',
    expected_version: 1
  });
  const afterDelete = await state.setState(store, owner, {
    scope: 'personal',
    namespace: 'vars',
    key: 'overflow',
    value: 101,
    expected_version: 0
  });
  assert.strictEqual(afterDelete.version, 1);
});

test('secret-like strings at any depth are rejected without leaking into errors', async () => {
  const samples = [
    { nested: { deep: ['ok', 'ak_abc123.abcdef0123456789'] } },
    { nested: { token: 'ghp_abcdefghijklmnopqrstuvwxyz' } },
    { nested: { token: 'github_pat_abcdefghijklmnop' } },
    { nested: ['sk-abcdef123456'] },
    { nested: { url: 'postgres://user:pass@db.example.com:5432/postgres' } },
    { nested: { pem: '-----BEGIN RSA PRIVATE KEY-----' } }
  ];

  for (const value of samples) {
    const err = await rejectsCode(() => state.setState(store, writer, {
      scope: 'global',
      namespace: 'settings',
      key: 'leak',
      value,
      expected_version: 0
    }), 'invalid');
    const serialized = JSON.stringify(value);
    assert.ok(!err.message.includes(serialized));
    assert.ok(!err.message.includes('ghp_'));
    assert.ok(!err.message.includes('sk-'));
    assert.ok(!err.message.includes('PRIVATE KEY'));
  }

  const safe = await state.setState(store, writer, {
    scope: 'global',
    namespace: 'settings',
    key: 'safe',
    value: { task: 'task-list is fine' },
    expected_version: 0
  });
  assert.strictEqual(safe.version, 1);
});

test('delete tombstones record; recreate with expected_version=0 continues version and logs all actions (global/settings)', async () => {
  const created = await state.setState(store, writer, {
    scope: 'global',
    namespace: 'settings',
    key: 'lifecycle',
    value: { n: 1 },
    expected_version: 0
  });
  assert.strictEqual(created.version, 1);

  const updated = await state.setState(store, writer, {
    scope: 'global',
    namespace: 'settings',
    key: 'lifecycle',
    value: { n: 2 },
    expected_version: 1
  });
  assert.strictEqual(updated.version, 2);

  const deleted = await state.deleteState(store, writer, {
    scope: 'global',
    namespace: 'settings',
    key: 'lifecycle',
    expected_version: 2
  });
  assert.strictEqual(deleted.version, 3);
  assert.strictEqual(deleted.deleted, true);

  const afterDelete = await state.getState(store, writer, {
    scope: 'global',
    namespace: 'settings',
    key: 'lifecycle'
  });
  assert.deepStrictEqual(afterDelete.items, []);
  assert.deepStrictEqual(afterDelete.missing, ['lifecycle']);

  const recreated = await state.setState(store, writer, {
    scope: 'global',
    namespace: 'settings',
    key: 'lifecycle',
    value: { n: 3 },
    expected_version: 0
  });
  assert.strictEqual(recreated.version, 4);

  const log = await store.listStateLog({
    owner: '',
    namespace: 'global/settings',
    key: 'lifecycle'
  });
  assert.deepStrictEqual(log.map(e => [e.version, e.action, e.actor]), [
    [1, 'set', 'writer'],
    [2, 'set', 'writer'],
    [3, 'delete', 'writer'],
    [4, 'set', 'writer']
  ]);
  assert.strictEqual(log[0].old_value, null);
  assert.deepStrictEqual(log[0].new_value, { n: 1 });
  assert.strictEqual(log[2].new_value, null);
  assert.deepStrictEqual(log[2].old_value, { n: 2 });
  assert.deepStrictEqual(log[3].old_value, { n: 2 });
  assert.deepStrictEqual(log[3].new_value, { n: 3 });
});

test('personal lifecycle and global/status: tombstone and recreate work without hub_state_log entries', async () => {
  await state.setState(store, alice, {
    scope: 'personal',
    namespace: 'vars',
    key: 'lifecycle',
    value: { n: 1 },
    expected_version: 0
  });
  await state.setState(store, alice, {
    scope: 'personal',
    namespace: 'vars',
    key: 'lifecycle',
    value: { n: 2 },
    expected_version: 1
  });
  const deleted = await state.deleteState(store, alice, {
    scope: 'personal',
    namespace: 'vars',
    key: 'lifecycle',
    expected_version: 2
  });
  assert.strictEqual(deleted.version, 3);
  assert.strictEqual(deleted.deleted, true);

  const recreated = await state.setState(store, alice, {
    scope: 'personal',
    namespace: 'vars',
    key: 'lifecycle',
    value: { n: 3 },
    expected_version: 0
  });
  assert.strictEqual(recreated.version, 4);

  await state.deleteState(store, alice, {
    scope: 'personal',
    namespace: 'vars',
    key: 'lifecycle',
    expected_version: 4
  });

  await state.setState(store, alice, {
    scope: 'personal',
    namespace: 'signals',
    key: 'ping',
    value: 'pong',
    expected_version: 0
  });
  await state.deleteState(store, alice, {
    scope: 'personal',
    namespace: 'signals',
    key: 'ping',
    expected_version: 1
  });

  await state.setState(store, alice, {
    scope: 'global',
    namespace: 'status',
    key: 'alice',
    value: { level: 'green' },
    ttl_seconds: 60
  });
  await state.deleteState(store, alice, {
    scope: 'global',
    namespace: 'status',
    key: 'alice'
  });

  assert.deepStrictEqual(await store.listStateLog({ owner: 'alice', namespace: 'personal/vars', key: 'lifecycle' }), []);
  assert.deepStrictEqual(await store.listStateLog({ owner: 'alice', namespace: 'personal/signals', key: 'ping' }), []);
  assert.deepStrictEqual(await store.listStateLog({ owner: '', namespace: 'global/status', key: 'alice' }), []);
  assert.strictEqual(stub.stateLogRows.length, 0);
});

test('global/flags set and delete are written to hub_state_log', async () => {
  await state.setState(store, admin, {
    scope: 'global',
    namespace: 'flags',
    key: 'beta',
    value: true,
    expected_version: 0
  });
  await state.setState(store, admin, {
    scope: 'global',
    namespace: 'flags',
    key: 'beta',
    value: false,
    expected_version: 1
  });
  await state.deleteState(store, admin, {
    scope: 'global',
    namespace: 'flags',
    key: 'beta',
    expected_version: 2
  });

  const log = await store.listStateLog({ owner: '', namespace: 'global/flags', key: 'beta' });
  assert.deepStrictEqual(log.map(e => [e.version, e.action, e.actor]), [
    [1, 'set', 'root'],
    [2, 'set', 'root'],
    [3, 'delete', 'root']
  ]);
  assert.strictEqual(log[0].old_value, null);
  assert.strictEqual(log[0].new_value, true);
  assert.strictEqual(log[1].old_value, true);
  assert.strictEqual(log[1].new_value, false);
  assert.strictEqual(log[2].old_value, false);
  assert.strictEqual(log[2].new_value, null);
});

test('U+0000 in value strings or field names at any depth is rejected as invalid', async () => {
  const samples = [
    'plain\u0000string',
    { note: 'a\u0000b' },
    { nested: { deep: ['ok', 'x\u0000y'] } },
    { ['bad\u0000key']: 1 },
    { nested: [{ ['bad\u0000key']: { b: 'ok' } }] }
  ];

  for (const value of samples) {
    const err = await rejectsCode(() => state.setState(store, writer, {
      scope: 'global',
      namespace: 'settings',
      key: 'nul',
      value,
      expected_version: 0
    }), 'invalid');
    assert.ok(!err.message.includes('\u0000'));
  }

  await rejectsCode(() => state.setState(store, alice, {
    scope: 'global',
    namespace: 'status',
    key: 'alice',
    value: { level: 'green', note: 'bad\u0000' },
    ttl_seconds: 60
  }), 'invalid');

  await rejectsCode(() => state.setState(store, alice, {
    scope: 'personal',
    namespace: 'vars',
    key: 'nul',
    value: { text: '\u0000' },
    expected_version: 0
  }), 'invalid');

  await rejectsCode(() => state.setState(store, alice, {
    scope: 'personal',
    namespace: 'signals',
    key: 'nul',
    value: ['ok', { ['x\u0000']: 1 }],
    expected_version: 0
  }), 'invalid');

  assert.deepStrictEqual(stub.stateRows, []);
  assert.deepStrictEqual(stub.stateLogRows, []);
});

test('personal state still accepts null, empty string and nested null/empty values', async () => {
  const nullValue = await state.setState(store, alice, {
    scope: 'personal',
    namespace: 'vars',
    key: 'null-val',
    value: null,
    expected_version: 0
  });
  assert.strictEqual(nullValue.version, 1);
  assert.strictEqual(nullValue.value, null);

  const emptyValue = await state.setState(store, alice, {
    scope: 'personal',
    namespace: 'vars',
    key: 'empty-val',
    value: '',
    expected_version: 0
  });
  assert.strictEqual(emptyValue.version, 1);
  assert.strictEqual(emptyValue.value, '');

  const mixed = await state.setState(store, alice, {
    scope: 'personal',
    namespace: 'signals',
    key: 'mixed',
    value: { n: null, s: '', list: [null, ''] },
    expected_version: 0
  });
  assert.deepStrictEqual(mixed.value, { n: null, s: '', list: [null, ''] });

  const read = await state.getState(store, alice, { scope: 'personal', namespace: 'vars' });
  assert.deepStrictEqual(read.items.map(i => [i.key, i.value]), [
    ['empty-val', ''],
    ['null-val', null]
  ]);
});

test('getState missing, stable order and default visibility (global + own personal)', async () => {
  await state.setState(store, writer, {
    scope: 'global',
    namespace: 'settings',
    key: 'b-setting',
    value: { b: 1 },
    expected_version: 0
  });
  await state.setState(store, admin, {
    scope: 'global',
    namespace: 'flags',
    key: 'a-flag',
    value: true,
    expected_version: 0
  });
  await state.setState(store, alice, {
    scope: 'personal',
    namespace: 'vars',
    key: 'z-var',
    value: 1,
    expected_version: 0
  });
  await state.setState(store, bob, {
    scope: 'personal',
    namespace: 'vars',
    key: 'bob-var',
    value: 2,
    expected_version: 0
  });

  const missing = await state.getState(store, alice, {
    scope: 'personal',
    namespace: 'vars',
    key: 'absent'
  });
  assert.deepStrictEqual(missing.items, []);
  assert.deepStrictEqual(missing.missing, ['absent']);

  const all = await state.getState(store, alice, {});
  assert.deepStrictEqual(all.items.map(i => [i.scope, i.namespace, i.key]), [
    ['global', 'flags', 'a-flag'],
    ['global', 'settings', 'b-setting'],
    ['personal', 'vars', 'z-var']
  ]);
  assert.ok(!all.items.some(i => i.key === 'bob-var'));

  const prefix = await state.getState(store, alice, {
    scope: 'global',
    prefix: 'b-'
  });
  assert.deepStrictEqual(prefix.items.map(i => i.key), ['b-setting']);
});

test('response stays within 32768 bytes and has_more/next cursor pages through all records', async () => {
  const total = 12;
  for (let i = 0; i < total; i++) {
    await state.setState(store, alice, {
      scope: 'personal',
      namespace: 'vars',
      key: `big-${String(i).padStart(2, '0')}`,
      value: 'x'.repeat(3800),
      expected_version: 0
    });
  }

  const seen = [];
  let after = null;
  let pages = 0;
  while (true) {
    const args = { scope: 'personal', namespace: 'vars' };
    if (after) args.after = after;
    const page = await state.getState(store, alice, args);
    assert.ok(Buffer.byteLength(JSON.stringify(page), 'utf8') <= 32768);
    assert.ok(page.items.length > 0);
    for (const item of page.items) {
      seen.push(item.key);
      assert.ok(Buffer.byteLength(JSON.stringify(item), 'utf8') <= 32768);
    }
    pages++;
    if (!page.has_more) {
      assert.strictEqual(page.next, null);
      break;
    }
    assert.strictEqual(typeof page.next, 'string');
    after = page.next;
    assert.ok(pages < 20, 'pagination must terminate');
  }

  assert.ok(pages > 1);
  assert.strictEqual(seen.length, total);
  assert.strictEqual(new Set(seen).size, total);
  assert.deepStrictEqual(seen, [...seen].sort());

  await rejectsCode(() => state.getState(store, alice, {
    scope: 'personal',
    namespace: 'vars',
    after: 'not-a-valid-cursor'
  }), 'invalid');
});
