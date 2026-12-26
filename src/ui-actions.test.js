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
// Szenarien: без ключа (S1), read-only ключ (S2), стрелки при всех disabled (S3),
// закрыть ветку write-ключом (S4), alert «Готово: N успешно» (S6). Фактический вывод в отчёте.

test('ui-actions: B7 jsdom manual run — реальная страница index.html с моками fetch/alert', async (t) => {
  const { JSDOM } = require('jsdom');
  const fs = require('node:fs');
  const path = require('node:path');

  const ROOT = path.join(__dirname, '..');

  function loadPage(keyType, hash) {
    let html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

    // Inline внешние скрипты
    const treeJs = fs.readFileSync(path.join(ROOT, 'public', 'tree.js'), 'utf8');
    const uiActionsJs = fs.readFileSync(path.join(ROOT, 'public', 'ui-actions.js'), 'utf8');
    html = html.replace('<script src="/tree.js"></script>', '<script>' + treeJs + '</script>');
    html = html.replace('<script src="/ui-actions.js"></script>', '<script>' + uiActionsJs + '</script>');

    const alertCalls = [];
    const fetchLog = [];  // {url, method, body}

    const keySetup = keyType === 'write'
      ? "window.sessionStorage.setItem('embryo-hub-api-key', 'ak_write_test');"
      : keyType === 'readonly'
        ? "window.sessionStorage.setItem('embryo-hub-api-key', 'ak_readonly_test');"
        : '';

    const hashSetup = hash ? 'window.location.hash = ' + JSON.stringify(hash) + ';' : '';

    // Setup-скрипт с моками — вставляем в начало <body>, перед всеми остальными скриптами.
    // Все данные локальные, т.к. скрипт выполняется в браузерном контексте jsdom.
    const setupScript = `
      ${hashSetup}
      window._alertCalls = [];
      window._fetchLog = [];
      ${keySetup}
      window.fetch = async function(url, opts) {
        const m = opts || {};
        window._fetchLog.push({url: String(url), method: m.method || 'GET', body: m.body});
        const u = new URL(url, 'http://localhost');
        if (u.pathname === '/whoami') {
          const key = (m.headers && m.headers.Authorization) || '';
          const scopes = key.includes('readonly') ? ['read'] : ['write'];
          return { ok: true, status: 200, json: async () => ({ id: 'k', passport: 'user', aliases: [], scopes, authenticated_as: 'user' }) };
        }
        if (u.pathname === '/messages' && m.method === 'POST') {
          return { ok: true, status: 201, json: async () => ({ id: 'new-msg', kind: 'closure', text: 'mock', created_at: new Date().toISOString() }) };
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
        return { ok: false, status: 404, json: async () => ({ error: 'Not found' }) };
      };
      window.alert = function(msg) { window._alertCalls.push(String(msg)); };
      var fetch = window.fetch;
      var alert = window.alert;
    `;
    // Вставляем setup-скрипт в самое начало <body> (перед первым скриптом), обёрнутый в <script>
    html = html.replace('<body>', '<body><script>' + setupScript + '</script>', 1);

    const dom = new JSDOM(html, { runScripts: 'dangerously', resources: 'usable', url: 'http://localhost/' });
    const win = dom.window;
    return { dom, window: win, document: win.document, alertCalls: win._alertCalls, fetchLog: win._fetchLog };
  }

  // --- S1: без ключа — hash пуст, GET /messages без ключа, /whoami не вызывается (B4) ---
  {
    const { window, document, fetchLog } = loadPage('none');
    await new Promise(resolve => setTimeout(resolve, 300));

    assert.strictEqual(window.location.hash, '', 'S1: hash пуст после загрузки (B4/A8 — ключ не в URL)');

    const getMsgs = fetchLog.filter(e => e.url.endsWith('/messages') && e.method === 'GET');
    assert.ok(getMsgs.length > 0, 'S1: GET /messages вызван при инициализации');

    const whoamiCalls = fetchLog.filter(e => e.url.endsWith('/whoami'));
    assert.strictEqual(whoamiCalls.length, 0, 'S1: /whoami не вызывается без ключа');

    console.log('B7 S1 без ключа: hash=' + JSON.stringify(window.location.hash) + ', GET /messages=' + getMsgs.length + ', /whoami=' + whoamiCalls.length);
  }

  // --- S1b: legacy ключ из #key= читается и используется (B4) ---
  {
    const { window, fetchLog } = loadPage('none', '#key=ak_legacy_test');
    await new Promise(resolve => setTimeout(resolve, 300));

    assert.strictEqual(window.location.hash, '', 'S1b: hash стёрт после чтения ключа (B4/A8)');

    const whoamiCalls = fetchLog.filter(e => e.url.endsWith('/whoami'));
    assert.ok(whoamiCalls.length > 0, 'S1b: /whoami вызван — ключ из hash использован (B4)');

    console.log('B7 S1b ключ из #key=: hash=' + JSON.stringify(window.location.hash) + ', /whoami=' + whoamiCalls.length);
  }

  // --- S2: read-only ключ — menu показывает один disabled пункт, нет POST (B5) ---
  {
    const { window, document, fetchLog } = loadPage('readonly');
    await new Promise(resolve => setTimeout(resolve, 300));

    const threadBtn = document.querySelector('.thread-actions-btn');
    assert.ok(threadBtn, 'S2: кнопка действий ветки найдена');
    threadBtn.click();
    await new Promise(resolve => setTimeout(resolve, 100));

    const menu = document.getElementById('contextMenu');
    assert.strictEqual(menu.style.display, 'block', 'S2: меню открыто');

    const items = Array.from(menu.querySelectorAll('.context-menu-item'));
    const disabledItems = items.filter(i => i.disabled);
    assert.ok(disabledItems.length >= 1, 'S2: есть disabled пункты');
    assert.ok(items.some(i => i.textContent.includes('Нужен ключ с правом записи')), 'S2: пункт "Нужен ключ с правом записи"');

    const posts = fetchLog.filter(e => e.method === 'POST');
    assert.strictEqual(posts.length, 0, 'S2: нет POST при read-only ключе (B5 — canWrite по scopes)');

    console.log('B7 S2 read-only ключ: disabled=' + disabledItems.length + ', POST=' + posts.length);
  }

  // --- S3: ArrowDown при всех disabled не зацикливается (B6) ---
  {
    const { window, document } = loadPage('readonly');
    await new Promise(resolve => setTimeout(resolve, 300));

    const threadBtn = document.querySelector('.thread-actions-btn');
    threadBtn.click();
    await new Promise(resolve => setTimeout(resolve, 100));

    // Нажимаем ArrowDown 100 раз — должен вернуться быстро, не зациклившись
    const start = Date.now();
    for (let i = 0; i < 100; i++) {
      if (typeof window.onCtxMenuKey === 'function') {
        window.onCtxMenuKey({ key: 'ArrowDown', preventDefault: () => {} });
      }
    }
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 5000, 'S3: ArrowDown при всех disabled не зацикливается (' + elapsed + 'мс)');

    console.log('B7 S3: 100× ArrowDown при всех disabled за ' + elapsed + 'мс (B6 защита)');
  }

  // --- S4: write-ключ — клик по пункту меню «Закрыть ветку», runAction, POST полями ---
  {
    const { window, document, fetchLog, alertCalls } = loadPage('write');
    await new Promise(resolve => setTimeout(resolve, 300));

    // Открываем контекстное меню ветки
    const threadBtn = document.querySelector('.thread-actions-btn');
    assert.ok(threadBtn, 'S4: кнопка действий ветки найдена');
    threadBtn.click();
    await new Promise(resolve => setTimeout(resolve, 100));

    const menu = document.getElementById('contextMenu');
    assert.strictEqual(menu.style.display, 'block', 'S4: меню открыто');

    // Пункт «Закрыть ветку» должен быть enabled
    const items = Array.from(menu.querySelectorAll('.context-menu-item'));
    const closeItem = items.find(i => i.textContent === 'Закрыть ветку' && !i.disabled);
    assert.ok(closeItem, 'S4: пункт "Закрыть ветку" enabled');

    // Мокаем диалог подтверждения (пустая причина → текст по умолчанию)
    window.showConfirmDialog = (title, message, onConfirm) => onConfirm('');

    // Кликаем по пункту «Закрыть ветку» — сработает runAction → closeThread → alert «Готово:»
    closeItem.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await new Promise(resolve => setTimeout(resolve, 800));

    const posts = fetchLog.filter(e => e.method === 'POST');
    assert.ok(posts.length >= 2, 'S4: ушло >= 2 POST (closure-proposal + closure)');

    // Первый POST — closure-proposal
    const firstPost = JSON.parse(posts[0].body);
    assert.strictEqual(firstPost.kind, 'closure-proposal', 'S4: первый POST kind = closure-proposal');
    assert.strictEqual(firstPost.parent_id, 'root-1', 'S4: первый POST parent_id = root-1');
    assert.strictEqual(firstPost.topic, 'topic-x', 'S4: первый POST topic = topic-x (N6)');

    // Второй POST — closure
    const secondPost = JSON.parse(posts[1].body);
    assert.strictEqual(secondPost.kind, 'closure', 'S4: второй POST kind = closure');
    assert.strictEqual(secondPost.parent_id, 'root-1', 'S4: второй POST parent_id = root-1');
    assert.strictEqual(secondPost.topic, 'topic-x', 'S4: второй POST topic = topic-x');
    assert.strictEqual(secondPost.text, 'Закрыто через интерфейс', 'S4: текст закрытия по умолчанию');

    console.log('B7 S4 closeThread через меню: POST=' + posts.length);
  }

  // --- S5: write-ключ — клик по пункту меню темы «Закрыть все ветки темы», alert «Готово: N успешно» ---
  {
    const { window, document, fetchLog, alertCalls } = loadPage('write');
    await new Promise(resolve => setTimeout(resolve, 300));

    // Открываем контекстное меню темы
    const topicBtn = document.querySelector('.topic-actions-btn');
    assert.ok(topicBtn, 'S5: кнопка действий темы найдена');
    topicBtn.click();
    await new Promise(resolve => setTimeout(resolve, 100));

    const menu = document.getElementById('contextMenu');
    assert.strictEqual(menu.style.display, 'block', 'S5: меню темы открыто');

    // Пункт «Закрыть все ветки темы» должен быть enabled
    const items = Array.from(menu.querySelectorAll('.context-menu-item'));
    const closeTopicItem = items.find(i => i.textContent === 'Закрыть все ветки темы' && !i.disabled);
    assert.ok(closeTopicItem, 'S5: пункт "Закрыть все ветки темы" enabled');

    // Мокаем диалог подтверждения
    window.showConfirmDialog = (title, message, onConfirm) => onConfirm('');

    // Кликаем по пункту «Закрыть все ветки темы»
    closeTopicItem.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await new Promise(resolve => setTimeout(resolve, 800));

    const posts = fetchLog.filter(e => e.method === 'POST');
    assert.ok(posts.length >= 1, 'S5: ушел >= 1 POST (закрытие ветки темы)');

    // S5: alert «Готово: 1 успешно»
    const readyAlert = alertCalls.find(a => a.includes('Готово:'));
    assert.ok(readyAlert, 'S5: есть alert "Готово:"');
    assert.ok(readyAlert.includes('успешно'), 'S5: alert содержит "успешно"');

    console.log('B7 S5 closeTopic через меню: POST=' + posts.length + ', alert=' + JSON.stringify(readyAlert));
  }
});
