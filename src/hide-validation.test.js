'use strict';
// ui-3: юнит-тесты серверной валидации hide/unhide (src/hide-validation.js)
const { test } = require('node:test');
const assert = require('node:assert');
const {
  PRIVILEGED_ROOT_KINDS,
  isHideKind,
  isPrivilegedRootKind,
  validateHideUnhidePayload
} = require('./hide-validation.js');

const root = (id, extra = {}) => ({
  id, parent_id: null, topic: 'topic-a', kind: 'claim', text: 'root', ...extra
});
const child = (id, parent_id, extra = {}) => ({
  id, parent_id, topic: 'topic-a', kind: 'claim', text: 'child', ...extra
});
const hidePayload = (kind, targetId, parentId) => ({
  kind,
  parent_id: parentId,
  meta: { target_id: targetId }
});

test('hide-validation: isHideKind and privileged set', () => {
  assert.strictEqual(isHideKind('hide'), true);
  assert.strictEqual(isHideKind('unhide'), true);
  assert.strictEqual(isHideKind(' HIDE '), true);
  assert.strictEqual(isHideKind('closure'), false);
  for (const k of ['canon-accepted', 'passport-register', 'handoff-accept', 'key-issued', 'key-revoked']) {
    assert.ok(PRIVILEGED_ROOT_KINDS.has(k), k + ' should be privileged');
    assert.strictEqual(isPrivilegedRootKind(k), true);
  }
  assert.strictEqual(isPrivilegedRootKind('claim'), false);
});

test('hide-validation: non-hide kinds are ignored', () => {
  assert.strictEqual(validateHideUnhidePayload({ kind: 'claim' }, []), null);
  assert.strictEqual(validateHideUnhidePayload({ kind: 'closure', meta: {} }, []), null);
});

test('hide-validation: missing/empty/non-string meta.target_id -> error', () => {
  const all = [root('r1')];
  for (const meta of [undefined, null, {}, { target_id: '' }, { target_id: '   ' }, { target_id: 42 }, []]) {
    assert.throws(() => validateHideUnhidePayload({ kind: 'hide', parent_id: 'r1', meta }, all),
      /meta\.target_id/, JSON.stringify(meta));
  }
});

test('hide-validation: non-existent target_id -> error', () => {
  const all = [root('r1')];
  assert.throws(() => validateHideUnhidePayload(hidePayload('hide', 'missing', 'missing'), all),
    /not found/);
});

test('hide-validation: target is not a root (has parent_id) -> error', () => {
  const all = [root('r1'), child('c1', 'r1')];
  assert.throws(() => validateHideUnhidePayload(hidePayload('hide', 'c1', 'c1'), all),
    /must be a root message/);
  assert.throws(() => validateHideUnhidePayload(hidePayload('unhide', 'c1', 'c1'), all),
    /must be a root message/);
});

test('hide-validation: payload.parent_id must equal meta.target_id -> error', () => {
  const all = [root('r1'), child('c1', 'r1')];
  assert.throws(() => validateHideUnhidePayload(hidePayload('hide', 'r1', 'c1'), all),
    /parent_id must equal meta\.target_id/);
  assert.throws(() => validateHideUnhidePayload(hidePayload('hide', 'r1', undefined), all),
    /parent_id must equal meta\.target_id/);
});

test('hide-validation: privileged root kinds cannot be hidden or unhidden -> error', () => {
  for (const kind of ['canon-accepted', 'passport-register', 'handoff-accept', 'key-issued', 'key-revoked']) {
    const all = [root('r1', { kind })];
    assert.throws(() => validateHideUnhidePayload(hidePayload('hide', 'r1', 'r1'), all),
      /privileged root kind/, kind);
    assert.throws(() => validateHideUnhidePayload(hidePayload('unhide', 'r1', 'r1'), all),
      /privileged root kind/, kind);
  }
});

test('hide-validation: valid hide and unhide return target root', () => {
  const all = [root('r1', { kind: 'claim' })];
  for (const kind of ['hide', 'unhide']) {
    const target = validateHideUnhidePayload(hidePayload(kind, 'r1', 'r1'), all);
    assert.strictEqual(target.id, 'r1');
  }
});
