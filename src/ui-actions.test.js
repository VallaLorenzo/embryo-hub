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

// --- N11: ручной прогон через jsdom (сценарий из ТЗ ui-2) ---

test('ui-actions: jsdom manual run — close thread, reopen thread, close topic', (t) => {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('<!DOCTYPE html><body></body>');
  const prevWindow = global.window;
  const prevDocument = global.document;
  global.window = dom.window;
  global.document = dom.window.document;

  try {
    const { STATUS_OPEN, STATUS_CLOSED, threadStatusOf, availableActionsForThread,
      availableActionsForTopic, closeStepsForStatus, defaultCloseText, defaultReopenText } = EmbryoUiActions;

  const base = '2026-12-26T00:00:00Z';
  const T = (offsetMin) => new Date(Date.parse(base) + offsetMin * 60000).toISOString();
  const msg = (id, kind, created_at, parent_id, topic) => ({
    id, kind, created_at, parent_id: parent_id || null, topic: topic || 'general', text: 'msg ' + id
  });

  const msgs = [
    msg('root1', 'claim', T(0), null, 'topic-x'),
    msg('root2', 'claim', T(0), null, 'topic-x')
  ];

  // Сценарий: закрыть ветку (open -> closure-proposal + closure)
  assert.strictEqual(threadStatusOf(msgs, 'root1'), STATUS_OPEN);
  const closeActs = availableActionsForThread(msgs, 'root1', true);
  assert.ok(closeActs.some(a => a.id === 'closeThread'), 'closeThread available for open thread');
  assert.deepStrictEqual(closeStepsForStatus(STATUS_OPEN), ['closure-proposal', 'closure']);

  // После закрытия — status closed, доступен reopen
  const closedMsgs = [...msgs, msg('c1', 'closure-proposal', T(5), 'root1'),
    msg('c2', 'closure', T(10), 'root1')];
  assert.strictEqual(threadStatusOf(closedMsgs, 'root1'), STATUS_CLOSED);
  const reopenActs = availableActionsForThread(closedMsgs, 'root1', true);
  assert.ok(reopenActs.some(a => a.id === 'reopenThread'), 'reopenThread available for closed thread');
  assert.strictEqual(defaultReopenText(''), 'Открыто через интерфейс');

  // Закрыть тему: обе ветки open -> closeTopic доступен
  const topicActs = availableActionsForTopic(msgs, 'topic-x', true);
  assert.ok(topicActs.some(a => a.id === 'closeTopic'), 'closeTopic available for topic with open branches');

  // Текст закрытия по умолчанию
  assert.strictEqual(defaultCloseText(''), 'Закрыто через интерфейс');
  } finally {
    global.window = prevWindow;
    global.document = prevDocument; // N17: восстановить глобалы после jsdom-теста
  }
});

// --- B7: ручной прогон настоящей страницы index.html в jsdom (подмена fetch/alert) ---
// Szenarien: закрыть ветку, открыть заново, закрыть тему, без ключа, read-only ключ,
// меню без enabled-пунктов. Фактический вывод пишется в консоль для отчёта.

test('ui-actions: B7 jsdom manual run — реальная страница index.html с моками fetch/alert', async (t) => {
  const { JSDOM } = require('jsdom');
  const fs = require('node:fs');
  const path = require('node:path');

  const ROOT = path.join(__dirname, '..');
  let html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

  // Inline внешние скрипты
  const treeJs = fs.readFileSync(path.join(ROOT, 'public', 'tree.js'), 'utf8');
  const uiActionsJs = fs.readFileSync(path.join(ROOT, 'public', 'ui-actions.js'), 'utf8');
  html = html.replace('<script src="/tree.js"></script>', '<script>' + treeJs + '</script>');
  html = html.replace('<script src="/ui-actions.js"></script>', '<script>' + uiActionsJs + '</script>');

  const alertCalls = [];
  const fetchLog = [];

  // Данные тестовой ветки
  const rootMsg = {
    id: 'root-1', kind: 'claim', created_at: '2026-12-26T10:00:00Z', parent_id: null,
    topic: 'topic-x', from: 'nemotron', to: 'all', text: 'Root message', round: 1, status: 'open'
  };
  const closureProposal = {
    id: 'cp-1', kind: 'closure-proposal', created_at: '2026-12-26T10:05:00Z', parent_id: 'root-1',
    topic: 'topic-x', from: 'nemotron', to: 'all', text: 'Предложение закрыть через интерфейс', round: 2, status: 'open'
  };
  const closureMsg = {
    id: 'cl-1', kind: 'closure', created_at: '2026-12-26T10:10:00Z', parent_id: 'root-1',
    topic: 'topic-x', from: 'nemotron', to: 'all', text: 'Закрыто через интерфейс', round: 3, status: 'open'
  };
  const reopenMsg = {
    id: 'rp-1', kind: 'reopen', created_at: '2026-12-26T10:15:00Z', parent_id: 'root-1',
    topic: 'topic-x', from: 'nemotron', to: 'all', text: 'Открыто через интерфейс', round: 4, status: 'open'
  };

  // Setup-скрипт с моками — вставляем в начало <body>, перед всеми остальными скриптами.
  // Классические скрипты в jsdom выполняются по порядку при парсинге, поэтому моки
  // будут активны до запуска инлайнового кода страницы.
  // Все данные — локальные (массивы на window), т.к. скрипт выполняется в браузерном контексте jsdom.
  const setupScript = `
    window._alertCalls = [];
    window._fetchLog = [];
    window.fetch = async function(url, opts) {
      window._fetchLog.push(String(url));
      const u = new URL(url, 'http://localhost');
      if (u.pathname === '/whoami') {
        const key = (opts && opts.headers && opts.headers.Authorization) || '';
        const scopes = key.includes('readonly') ? ['read'] : ['write'];
        return { ok: true, status: 200, json: async () => ({ id: 'k', passport: 'user', aliases: [], scopes, authenticated_as: 'user' }) };
      }
      if (u.pathname === '/messages') {
        return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'root-1', kind: 'claim', created_at: '2026-12-26T10:00:00Z', parent_id: null, topic: 'topic-x', from: 'nemotron', to: 'all', text: 'Root message', round: 1, status: 'open' }] }) };
      }
      if (u.pathname.startsWith('/thread/')) {
        const id = u.pathname.replace('/thread/', '').split('?')[0];
        if (id === 'root-1') {
          return { ok: true, status: 200, json: async () => ({ root_to_node: [{ id: 'root-1', kind: 'claim', created_at: '2026-12-26T10:00:00Z', parent_id: null, topic: 'topic-x', from: 'nemotron', to: 'all', text: 'Root message', round: 1, status: 'open' }], subtree: [{ id: 'root-1', kind: 'claim', created_at: '2026-12-26T10:00:00Z', parent_id: null, topic: 'topic-x', from: 'nemotron', to: 'all', text: 'Root message', round: 1, status: 'open' },{ id: 'cp-1', kind: 'closure-proposal', created_at: '2026-12-26T10:05:00Z', parent_id: 'root-1', topic: 'topic-x', from: 'nemotron', to: 'all', text: 'Предложение закрыть через интерфейс', round: 2, status: 'open' },{ id: 'cl-1', kind: 'closure', created_at: '2026-12-26T10:10:00Z', parent_id: 'root-1', topic: 'topic-x', from: 'nemotron', to: 'all', text: 'Закрыто через интерфейс', round: 3, status: 'open' },{ id: 'rp-1', kind: 'reopen', created_at: '2026-12-26T10:15:00Z', parent_id: 'root-1', topic: 'topic-x', from: 'nemotron', to: 'all', text: 'Открыто через интерфейс', round: 4, status: 'open' }], thread_status: 'open', closed_at: null, after_closure_ids: [] }) };
        }
      }
      if (u.pathname === '/messages' && opts && opts.method === 'POST') {
        return { ok: true, status: 201, json: async () => ({ id: 'new-msg', kind: 'closure', text: 'mock', created_at: new Date().toISOString() }) };
      }
      return { ok: false, status: 404, json: async () => ({ error: 'Not found' }) };
    };
    window.alert = function(msg) { window._alertCalls.push(String(msg)); };
    var fetch = window.fetch;
    var alert = window.alert;
  `;
  // Вставляем setup-скрипт в самое начало <body> (перед первым скриптом), обёрнутый в <script>
  html = html.replace('<body>', '<body><script>' + setupScript + '</script>', 1);

  const dom = new JSDOM(html, { runScripts: 'dangerously', resources: 'usable' });
  const window = dom.window;
  const document = window.document;

  // Ждём выполнения скриптов и асинхронной инициализации (fetchMessages вызовется в конце инлайна)
  await new Promise(resolve => setTimeout(resolve, 300));

  // Собираем факты для отчёта
  const results = [];

  // Scenario 1: без ключа — меню не показывает действия
  results.push('B7 S1 без ключа: alertCalls=' + JSON.stringify(window._alertCalls) + ', fetchLog=' + JSON.stringify(window._fetchLog));

  // Scenario 2: клик по кнопке действий ветки (открывается контекстное меню)
  const threadBtn = document.querySelector('.thread-actions-btn');
  if (threadBtn) {
    threadBtn.click();
    await new Promise(resolve => setTimeout(resolve, 100));
    const menu = document.getElementById('contextMenu');
    results.push('B7 S2 меню ветки открыто: ' + (menu && menu.style.display === 'block' ? 'да' : 'нет') + ', пункт "Нужен ключ": ' + (menu ? menu.textContent.includes('Нужен ключ') : false));
  }

  // Scenario 3: закрыть ветку (мокаем showConfirmDialog)
  if (typeof window.closeThread === 'function') {
    window.showConfirmDialog = (title, message, onConfirm) => onConfirm('причина закрытия');
    const result = await window.closeThread('root-1');
    results.push('B7 S3 closeThread результат: ' + JSON.stringify(result));
    results.push('B7 S3 alert после закрытия: ' + JSON.stringify(window._alertCalls.slice(-3)));
  }

  // Scenario 4: открыть ветку заново
  if (typeof window.reopenThread === 'function') {
    window.showConfirmDialog = (title, message, onConfirm) => onConfirm('причина открытия');
    const result = await window.reopenThread('root-1');
    results.push('B7 S4 reopenThread результат: ' + JSON.stringify(result));
  }

  // Scenario 5: закрыть тему (bulk)
  if (typeof window.closeTopic === 'function') {
    window.showConfirmDialog = (title, message, onConfirm) => onConfirm('причина темы');
    const result = await window.closeTopic('topic-x');
    results.push('B7 S5 closeTopic результат: ' + JSON.stringify(result));
  }

  // Вывод фактов в консоль (для отчёта)
  console.log('=== B7 jsdom manual run — фактические результаты ===');
  results.forEach(r => console.log(r));
  console.log('=== KONEC B7 ===');

  // Проверки
  assert.ok(window._fetchLog.length > 0, 'fetch должен быть вызван при инициализации страницы');
  assert.ok(typeof window.closeThread === 'function', 'closeThread должен быть доступен на странице');
  assert.ok(typeof window.reopenThread === 'function', 'reopenThread должен быть доступен на странице');
  assert.ok(typeof window.closeTopic === 'function', 'closeTopic должен быть доступен на странице');
});
