'use strict';
// ui-2, этап A: тесты чистых функций контекстного меню действий (public/ui-actions.js)
const { test } = require('node:test');
const assert = require('node:assert');

const EmbryoUiActions = require('../public/ui-actions.js');

const {
  STATUS_OPEN, STATUS_CLOSURE_PENDING, STATUS_CLOSED, STATUS_CLOSED_DISPUTED,
  threadStatusOf, getRootsByTopic, availableActionsForThread,
  availableActionsForTopic, closeStepsForStatus, defaultCloseText, defaultReopenText, FORBIDDEN_KINDS
} = EmbryoUiActions;

const base = '2026-12-26T00:00:00Z';
const t = (offsetMin) => new Date(Date.parse(base) + offsetMin * 60000).toISOString();

const msg = (id, kind, created_at, parent_id, topic) => ({
  id, kind, created_at, parent_id: parent_id || null, topic: topic || 'general', text: 'msg ' + id
});

// --- threadStatusOf ---

test('ui-actions: threadStatusOf returns open for single claim', () => {
  const msgs = [msg('r1', 'claim', t(0))];
  assert.strictEqual(threadStatusOf(msgs, 'r1'), STATUS_OPEN);
});

test('ui-actions: threadStatusOf open -> closure-pending via closure-proposal', () => {
  const msgs = [
    msg('r1', 'claim', t(0)),
    msg('c1', 'closure-proposal', t(5), 'r1')
  ];
  assert.strictEqual(threadStatusOf(msgs, 'r1'), STATUS_CLOSURE_PENDING);
});

test('ui-actions: threadStatusOf closure-pending -> closed via closure', () => {
  const msgs = [
    msg('r1', 'claim', t(0)),
    msg('c1', 'closure-proposal', t(5), 'r1'),
    msg('c2', 'closure', t(10), 'r1')
  ];
  assert.strictEqual(threadStatusOf(msgs, 'r1'), STATUS_CLOSED);
});

test('ui-actions: threadStatusOf closed -> closed-disputed via critique', () => {
  const msgs = [
    msg('r1', 'claim', t(0)),
    msg('c1', 'closure-proposal', t(5), 'r1'),
    msg('c2', 'closure', t(10), 'r1'),
    msg('c3', 'critique', t(15), 'r1')
  ];
  assert.strictEqual(threadStatusOf(msgs, 'r1'), STATUS_CLOSED_DISPUTED);
});

test('ui-actions: threadStatusOf closed-disputed -> open via reopen', () => {
  const msgs = [
    msg('r1', 'claim', t(0)),
    msg('c1', 'closure-proposal', t(5), 'r1'),
    msg('c2', 'closure', t(10), 'r1'),
    msg('c3', 'critique', t(15), 'r1'),
    msg('c4', 'reopen', t(20), 'r1')
  ];
  assert.strictEqual(threadStatusOf(msgs, 'r1'), STATUS_OPEN);
});

// --- availableActionsForThread ---

test('ui-actions: availableActionsForThread open -> closeThread only (hasWrite)', () => {
  const msgs = [msg('r1', 'claim', t(0))];
  const acts = availableActionsForThread(msgs, 'r1', true);
  assert.deepStrictEqual(acts, [{ id: 'closeThread', label: 'Закрыть ветку', status: STATUS_OPEN }]);
});

test('ui-actions: availableActionsForThread closure-pending -> closeThread only', () => {
  const msgs = [
    msg('r1', 'claim', t(0)),
    msg('c1', 'closure-proposal', t(5), 'r1')
  ];
  const acts = availableActionsForThread(msgs, 'r1', true);
  assert.strictEqual(acts.length, 1);
  assert.strictEqual(acts[0].id, 'closeThread');
  assert.strictEqual(acts[0].status, STATUS_CLOSURE_PENDING);
});

test('ui-actions: availableActionsForThread closed -> reopenThread only', () => {
  const msgs = [
    msg('r1', 'claim', t(0)),
    msg('c1', 'closure-proposal', t(5), 'r1'),
    msg('c2', 'closure', t(10), 'r1')
  ];
  const acts = availableActionsForThread(msgs, 'r1', true);
  assert.strictEqual(acts.length, 1);
  assert.strictEqual(acts[0].id, 'reopenThread');
  assert.strictEqual(acts[0].status, STATUS_CLOSED);
});

test('ui-actions: availableActionsForThread closed-disputed -> reopenThread only', () => {
  const msgs = [
    msg('r1', 'claim', t(0)),
    msg('c1', 'closure-proposal', t(5), 'r1'),
    msg('c2', 'closure', t(10), 'r1'),
    msg('c3', 'critique', t(15), 'r1')
  ];
  const acts = availableActionsForThread(msgs, 'r1', true);
  assert.strictEqual(acts.length, 1);
  assert.strictEqual(acts[0].id, 'reopenThread');
  assert.strictEqual(acts[0].status, STATUS_CLOSED_DISPUTED);
});

test('ui-actions: availableActionsForThread no actions without write key', () => {
  const msgs = [msg('r1', 'claim', t(0))];
  assert.deepStrictEqual(availableActionsForThread(msgs, 'r1', false), []);
});

test('ui-actions: availableActionsForThread empty for unknown root', () => {
  const msgs = [msg('r1', 'claim', t(0))];
  assert.deepStrictEqual(availableActionsForThread(msgs, 'nope', true), []);
});

// --- availableActionsForTopic ---

test('ui-actions: availableActionsForTopic closeTopic when open branch exists', () => {
  const msgs = [
    msg('r1', 'claim', t(0), null, 'topic-a'),
    msg('r2', 'claim', t(0), null, 'topic-a')
  ];
  const acts = availableActionsForTopic(msgs, 'topic-a', true);
  const ids = acts.map(a => a.id);
  assert.ok(ids.includes('closeTopic'), 'closeTopic should be available for topic with open branch');
});

test('ui-actions: availableActionsForTopic reopenTopic when closed branch exists', () => {
  const msgs = [
    msg('r1', 'claim', t(0), null, 'topic-a'),
    msg('c1', 'closure-proposal', t(5), 'r1'),
    msg('c2', 'closure', t(10), 'r1')
  ];
  const acts = availableActionsForTopic(msgs, 'topic-a', true);
  const ids = acts.map(a => a.id);
  assert.ok(ids.includes('reopenTopic'), 'reopenTopic should be available for topic with closed branch');
});

test('ui-actions: availableActionsForTopic no actions without write key', () => {
  const msgs = [msg('r1', 'claim', t(0), null, 'topic-a')];
  assert.deepStrictEqual(availableActionsForTopic(msgs, 'topic-a', false), []);
});

test('ui-actions: availableActionsForTopic empty for unknown topic', () => {
  const msgs = [msg('r1', 'claim', t(0), null, 'topic-a')];
  assert.deepStrictEqual(availableActionsForTopic(msgs, 'nope', true), []);
});

// --- closeStepsForStatus ---

test('ui-actions: closeStepsForStatus open -> [closure-proposal, closure]', () => {
  assert.deepStrictEqual(closeStepsForStatus(STATUS_OPEN), ['closure-proposal', 'closure']);
});

test('ui-actions: closeStepsForStatus closure-pending -> [closure]', () => {
  assert.deepStrictEqual(closeStepsForStatus(STATUS_CLOSURE_PENDING), ['closure']);
});

test('ui-actions: closeStepsForStatus closed -> []', () => {
  assert.deepStrictEqual(closeStepsForStatus(STATUS_CLOSED), []);
});

test('ui-actions: closeStepsForStatus closed-disputed -> []', () => {
  assert.deepStrictEqual(closeStepsForStatus(STATUS_CLOSED_DISPUTED), []);
});

// --- defaultCloseText ---

test('ui-actions: defaultCloseText uses reason when given', () => {
  assert.strictEqual(defaultCloseText('Причина закрытия'), 'Причина закрытия');
});

test('ui-actions: defaultCloseText default when reason empty', () => {
  assert.strictEqual(defaultCloseText(''), 'Закрыто через интерфейс');
  assert.strictEqual(defaultCloseText(null), 'Закрыто через интерфейс');
  assert.strictEqual(defaultCloseText(undefined), 'Закрыто через интерфейс');
});

// --- FORBIDDEN_KINDS ---

test('ui-actions: FORBIDDEN_KINDS contains privileged and server-only kinds', () => {
  for (const k of ['canon-accepted', 'passport-register', 'key-issued', 'invite-issued', 'onboarding-request']) {
    assert.ok(FORBIDDEN_KINDS.has(k), k + ' should be forbidden');
  }
});

// --- Мутационная проверка: сломанная логика доступности должна падать ---

test('ui-actions: mutation check — closeThread must NOT be available when thread is closed', () => {
  const msgs = [
    msg('r1', 'claim', t(0)),
    msg('c1', 'closure-proposal', t(5), 'r1'),
    msg('c2', 'closure', t(10), 'r1')
  ];
  const acts = availableActionsForThread(msgs, 'r1', true);
  const hasClose = acts.some(a => a.id === 'closeThread');
  assert.strictEqual(hasClose, false, 'closeThread must NOT be available when thread is closed');
});

// --- defaultReopenText ---

test('ui-actions: defaultReopenText uses reason when given', () => {
  assert.strictEqual(defaultReopenText('Причина открытия'), 'Причина открытия');
});

test('ui-actions: defaultReopenText default when reason empty', () => {
  assert.strictEqual(defaultReopenText(''), 'Открыто через интерфейс');
  assert.strictEqual(defaultReopenText(null), 'Открыто через интерфейс');
  assert.strictEqual(defaultReopenText(undefined), 'Открыто через интерфейс');
});
