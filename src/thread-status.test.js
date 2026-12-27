'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { computeThreadStatus } = require('./thread-status.js');

const msg = (id, kind, created_at) => ({ id, kind, created_at });

test('empty messages returns open', async (t) => {
  const result = computeThreadStatus([]);
  assert.strictEqual(result.thread_status, 'open');
  assert.strictEqual(result.closed_at, null);
  assert.deepStrictEqual(result.after_closure_ids, []);
});

test('open -> closure-pending via closure-proposal', async (t) => {
  const result = computeThreadStatus([
    msg('m1', 'claim', '2026-12-20T10:00:00Z'),
    msg('m2', 'closure-proposal', '2026-12-20T10:05:00Z')
  ]);
  assert.strictEqual(result.thread_status, 'closure-pending');
  assert.strictEqual(result.closed_at, null);
  assert.deepStrictEqual(result.after_closure_ids, []);
});

test('closure-pending -> closed via closure', async (t) => {
  const result = computeThreadStatus([
    msg('m1', 'claim', '2026-12-20T10:00:00Z'),
    msg('m2', 'closure-proposal', '2026-12-20T10:05:00Z'),
    msg('m3', 'closure', '2026-12-20T10:10:00Z')
  ]);
  assert.strictEqual(result.thread_status, 'closed');
  assert.strictEqual(result.closed_at, '2026-12-20T10:10:00Z');
  assert.deepStrictEqual(result.after_closure_ids, []);
});

test('closed -> closed-disputed via critique after closure', async (t) => {
  const result = computeThreadStatus([
    msg('m1', 'claim', '2026-12-20T10:00:00Z'),
    msg('m2', 'closure-proposal', '2026-12-20T10:05:00Z'),
    msg('m3', 'closure', '2026-12-20T10:10:00Z'),
    msg('m4', 'critique', '2026-12-20T10:15:00Z')
  ]);
  assert.strictEqual(result.thread_status, 'closed-disputed');
  assert.strictEqual(result.closed_at, '2026-12-20T10:10:00Z');
  assert.deepStrictEqual(result.after_closure_ids, ['m4']);
});

test('immediately after closure after_closure_ids is empty', async (t) => {
  const result = computeThreadStatus([
    msg('m1', 'claim', '2026-12-20T10:00:00Z'),
    msg('m2', 'closure-proposal', '2026-12-20T10:05:00Z'),
    msg('m3', 'closure', '2026-12-20T10:10:00Z')
  ]);
  assert.strictEqual(result.after_closure_ids.length, 0);
});

test('messages strictly after closure are tracked', async (t) => {
  const result = computeThreadStatus([
    msg('m1', 'claim', '2026-12-20T10:00:00Z'),
    msg('m2', 'closure-proposal', '2026-12-20T10:05:00Z'),
    msg('m3', 'closure', '2026-12-20T10:10:00Z'),
    msg('m4', 'critique', '2026-12-20T10:15:00Z'),
    msg('m5', 'claim', '2026-12-20T10:20:00Z')
  ]);
  assert.strictEqual(result.thread_status, 'closed-disputed');
  assert.deepStrictEqual(result.after_closure_ids, ['m4', 'm5']);
});

test('closed-disputed -> open via reopen', async (t) => {
  const result = computeThreadStatus([
    msg('m1', 'claim', '2026-12-20T10:00:00Z'),
    msg('m2', 'closure-proposal', '2026-12-20T10:05:00Z'),
    msg('m3', 'closure', '2026-12-20T10:10:00Z'),
    msg('m4', 'critique', '2026-12-20T10:15:00Z'),
    msg('m5', 'reopen', '2026-12-20T10:20:00Z')
  ]);
  assert.strictEqual(result.thread_status, 'open');
  assert.strictEqual(result.closed_at, null);
  assert.deepStrictEqual(result.after_closure_ids, []);
});

test('closed -> open via reopen (without dispute)', async (t) => {
  const result = computeThreadStatus([
    msg('m1', 'claim', '2026-12-20T10:00:00Z'),
    msg('m2', 'closure-proposal', '2026-12-20T10:05:00Z'),
    msg('m3', 'closure', '2026-12-20T10:10:00Z'),
    msg('m4', 'reopen', '2026-12-20T10:20:00Z')
  ]);
  assert.strictEqual(result.thread_status, 'open');
  assert.strictEqual(result.closed_at, null);
  assert.deepStrictEqual(result.after_closure_ids, []);
});

test('closure-proposal ignored when not open', async (t) => {
  const result = computeThreadStatus([
    msg('m1', 'claim', '2026-12-20T10:00:00Z'),
    msg('m2', 'closure-proposal', '2026-12-20T10:05:00Z'),
    msg('m3', 'closure-proposal', '2026-12-20T10:10:00Z')
  ]);
  assert.strictEqual(result.thread_status, 'closure-pending');
});

test('closure ignored when not closure-pending', async (t) => {
  const result = computeThreadStatus([
    msg('m1', 'claim', '2026-12-20T10:00:00Z'),
    msg('m2', 'closure', '2026-12-20T10:05:00Z')
  ]);
  assert.strictEqual(result.thread_status, 'open');
});

test('critique ignored when not closed', async (t) => {
  const result = computeThreadStatus([
    msg('m1', 'claim', '2026-12-20T10:00:00Z'),
    msg('m2', 'critique', '2026-12-20T10:05:00Z')
  ]);
  assert.strictEqual(result.thread_status, 'open');
});

test('reopen ignored when not closed', async (t) => {
  const result = computeThreadStatus([
    msg('m1', 'claim', '2026-12-20T10:00:00Z'),
    msg('m2', 'reopen', '2026-12-20T10:05:00Z')
  ]);
  assert.strictEqual(result.thread_status, 'open');
});

test('messages are sorted by created_at regardless of input order', async (t) => {
  const result = computeThreadStatus([
    msg('m3', 'closure', '2026-12-20T10:10:00Z'),
    msg('m1', 'claim', '2026-12-20T10:00:00Z'),
    msg('m2', 'closure-proposal', '2026-12-20T10:05:00Z')
  ]);
  assert.strictEqual(result.thread_status, 'closed');
  assert.strictEqual(result.closed_at, '2026-12-20T10:10:00Z');
});

test('hide/unhide do not change thread_status and do not enter after_closure_ids', async (t) => {
  const result = computeThreadStatus([
    msg('m1', 'claim', '2026-12-20T10:00:00Z'),
    msg('m2', 'closure-proposal', '2026-12-20T10:05:00Z'),
    msg('m3', 'closure', '2026-12-20T10:10:00Z'),
    msg('m4', 'hide', '2026-12-20T10:15:00Z'),
    msg('m5', 'unhide', '2026-12-20T10:20:00Z'),
    msg('m6', 'hide', '2026-12-20T10:25:00Z')
  ]);
  assert.strictEqual(result.thread_status, 'closed');
  assert.strictEqual(result.closed_at, '2026-12-20T10:10:00Z');
  assert.deepStrictEqual(result.after_closure_ids, []);
});

test('hide between closure-proposal and closure keeps closure-pending; unhide keeps open', async (t) => {
  const pending = computeThreadStatus([
    msg('m1', 'claim', '2026-12-20T10:00:00Z'),
    msg('m2', 'closure-proposal', '2026-12-20T10:05:00Z'),
    msg('m3', 'hide', '2026-12-20T10:07:00Z')
  ]);
  assert.strictEqual(pending.thread_status, 'closure-pending');
  assert.deepStrictEqual(pending.after_closure_ids, []);

  const open = computeThreadStatus([
    msg('m1', 'claim', '2026-12-20T10:00:00Z'),
    msg('m2', 'hide', '2026-12-20T10:05:00Z'),
    msg('m3', 'unhide', '2026-12-20T10:10:00Z')
  ]);
  assert.strictEqual(open.thread_status, 'open');
  assert.deepStrictEqual(open.after_closure_ids, []);
});

test('full closure cycle: open -> closed-disputed -> reopen -> closed again', async (t) => {
  const result = computeThreadStatus([
    msg('m1', 'claim', '2026-12-20T10:00:00Z'),
    msg('m2', 'closure-proposal', '2026-12-20T10:05:00Z'),
    msg('m3', 'closure', '2026-12-20T10:10:00Z'),
    msg('m4', 'critique', '2026-12-20T10:15:00Z'),
    msg('m5', 'reopen', '2026-12-20T10:20:00Z'),
    msg('m6', 'claim', '2026-12-20T10:25:00Z'),
    msg('m7', 'closure-proposal', '2026-12-20T10:30:00Z'),
    msg('m8', 'closure', '2026-12-20T10:35:00Z')
  ]);
  assert.strictEqual(result.thread_status, 'closed');
  assert.strictEqual(result.closed_at, '2026-12-20T10:35:00Z');
  assert.deepStrictEqual(result.after_closure_ids, []);
});
