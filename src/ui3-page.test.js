'use strict';
// ui-3: тесты РЕАЛЬНОЙ страницы public/index.html в jsdom (скрытие/возврат веток и тем).
// Моки fetch подменяют бэкенд в памяти: POST /messages дописывает сообщение в ленту,
// GET /messages возвращает её же. Проверяются POST-запросы, список, счётчики, меню и диалог.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const HIDE_HINT = 'скрыто только на этой странице, в API и у агентов ветка видна';

function fixtureMessages() {
  return [
    // topic-a: root-a1 open, root-a2 closed, root-a3 open
    { id: 'root-a1', kind: 'claim', created_at: '2026-12-26T10:00:00Z', parent_id: null, topic: 'topic-a', from: 'nemotron', to: 'all', text: 'Root A1', round: 1, status: 'open' },
    { id: 'root-a2', kind: 'claim', created_at: '2026-12-26T10:01:00Z', parent_id: null, topic: 'topic-a', from: 'nemotron', to: 'all', text: 'Root A2', round: 1, status: 'open' },
    { id: 'cp-a2', kind: 'closure-proposal', created_at: '2026-12-26T10:02:00Z', parent_id: 'root-a2', topic: 'topic-a', from: 'nemotron', to: 'all', text: 'Предложение закрыть', round: 2, status: 'open' },
    { id: 'cl-a2', kind: 'closure', created_at: '2026-12-26T10:03:00Z', parent_id: 'root-a2', topic: 'topic-a', from: 'nemotron', to: 'all', text: 'Закрыто', round: 3, status: 'open' },
    { id: 'root-a3', kind: 'claim', created_at: '2026-12-26T10:04:00Z', parent_id: null, topic: 'topic-a', from: 'nemotron', to: 'all', text: 'Root A3', round: 1, status: 'open' },
    // topic-b: две закрытые ветки
    { id: 'root-b1', kind: 'claim', created_at: '2026-12-26T11:00:00Z', parent_id: null, topic: 'topic-b', from: 'nemotron', to: 'all', text: 'Root B1', round: 1, status: 'open' },
    { id: 'cp-b1', kind: 'closure-proposal', created_at: '2026-12-26T11:01:00Z', parent_id: 'root-b1', topic: 'topic-b', from: 'nemotron', to: 'all', text: 'Предложение закрыть', round: 2, status: 'open' },
    { id: 'cl-b1', kind: 'closure', created_at: '2026-12-26T11:02:00Z', parent_id: 'root-b1', topic: 'topic-b', from: 'nemotron', to: 'all', text: 'Закрыто', round: 3, status: 'open' },
    { id: 'root-b2', kind: 'claim', created_at: '2026-12-26T11:03:00Z', parent_id: null, topic: 'topic-b', from: 'nemotron', to: 'all', text: 'Root B2', round: 1, status: 'open' },
    { id: 'cp-b2', kind: 'closure-proposal', created_at: '2026-12-26T11:04:00Z', parent_id: 'root-b2', topic: 'topic-b', from: 'nemotron', to: 'all', text: 'Предложение закрыть', round: 2, status: 'open' },
    { id: 'cl-b2', kind: 'closure', created_at: '2026-12-26T11:05:00Z', parent_id: 'root-b2', topic: 'topic-b', from: 'nemotron', to: 'all', text: 'Закрыто', round: 3, status: 'open' },
    // topic-p: привилегированный корень — скрывать нельзя
    { id: 'root-p', kind: 'canon-accepted', created_at: '2026-12-26T12:00:00Z', parent_id: null, topic: 'topic-p', from: 'coordinator', to: 'all', text: 'Canon root', round: 1, status: 'open' }
  ];
}

function loadPage(keyType) {
  let html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const treeJs = fs.readFileSync(path.join(ROOT, 'public', 'tree.js'), 'utf8');
  const uiActionsJs = fs.readFileSync(path.join(ROOT, 'public', 'ui-actions.js'), 'utf8');
  html = html.replace('<script src="/tree.js"></script>', '<script>' + treeJs + '</script>');
  html = html.replace('<script src="/ui-actions.js"></script>', '<script>' + uiActionsJs + '</script>');

  const keySetup = keyType === 'write'
    ? "window.sessionStorage.setItem('embryo-hub-api-key', 'ak_write_test');"
    : keyType === 'readonly'
      ? "window.sessionStorage.setItem('embryo-hub-api-key', 'ak_readonly_test');"
      : '';
  const initial = JSON.stringify(fixtureMessages());

  const setupScript = `
    window._messages = ${initial};
    window._seq = 0;
    window._failTargets = [];
    window._alertCalls = [];
    window._fetchLog = [];
    ${keySetup}
    window.fetch = async function(url, opts) {
      const m = opts || {};
      window._fetchLog.push({ url: String(url), method: m.method || 'GET', body: m.body, auth: (m.headers && m.headers.Authorization) || '' });
      const u = new URL(url, 'http://localhost');
      if (u.pathname === '/whoami') {
        const key = (m.headers && m.headers.Authorization) || '';
        const scopes = key.includes('readonly') ? ['read'] : ['write'];
        return { ok: true, status: 200, json: async () => ({ id: 'k', passport: 'user', aliases: [], scopes, authenticated_as: 'user' }) };
      }
      if (u.pathname === '/messages' && m.method === 'POST') {
        const body = JSON.parse(m.body);
        const target = body.meta && body.meta.target_id;
        if (window._failTargets.indexOf(target) !== -1) {
          return { ok: false, status: 500, text: async () => 'server error' };
        }
        const seq = ++window._seq;
        const saved = Object.assign({}, body, {
          id: 'post-' + seq,
          from: 'user',
          round: seq,
          status: 'open',
          created_at: new Date(Date.parse('2026-12-27T00:00:00Z') + seq * 1000).toISOString()
        });
        window._messages.push(saved);
        return { ok: true, status: 201, json: async () => saved };
      }
      if (u.pathname === '/messages') {
        return { ok: true, status: 200, json: async () => ({ messages: window._messages.slice() }) };
      }
      if (u.pathname.startsWith('/thread/')) {
        const id = u.pathname.replace('/thread/', '').split('?')[0];
        const root = window._messages.find(x => x.id === id && !x.parent_id);
        if (root) {
          const subtree = window._messages.filter(x => x.id !== id);
          return { ok: true, status: 200, json: async () => ({ root_to_node: [root], subtree, thread_status: 'open', closed_at: null, after_closure_ids: [] }) };
        }
      }
      return { ok: false, status: 404, json: async () => ({ error: 'Not found' }) };
    };
    window.alert = function(msg) { window._alertCalls.push(String(msg)); };
    var fetch = window.fetch;
    var alert = window.alert;
  `;
  html = html.replace('<body>', '<body><script>' + setupScript + '</script>', 1);

  const dom = new JSDOM(html, { runScripts: 'dangerously', resources: 'usable', url: 'http://localhost/' });
  return { dom, window: dom.window, document: dom.window.document };
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function waitFor(fn, timeout = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try { if (fn()) return true; } catch (_) {}
    await sleep(20);
  }
  return false;
}

function openMenu(document, selector) {
  const btn = document.querySelector(selector);
  assert.ok(btn, 'menu button found: ' + selector);
  btn.click();
  const menu = document.getElementById('contextMenu');
  assert.strictEqual(menu.style.display, 'block', 'context menu opened for ' + selector);
  return menu;
}

function menuItem(menu, text) {
  return Array.from(menu.querySelectorAll('.context-menu-item')).find(i => i.textContent === text) || null;
}

async function clickAction(document, menu, text, reason) {
  const item = menuItem(menu, text);
  const itemsDesc = Array.from(menu.querySelectorAll('.context-menu-item'))
    .map(i => i.textContent + (i.disabled ? '(disabled)' : '')).join(', ');
  assert.ok(item, 'menu item "' + text + '" exists; items=' + itemsDesc);
  assert.strictEqual(item.disabled, false, 'menu item "' + text + '" is enabled; items=' + itemsDesc);
  item.click();
  const overlay = document.getElementById('confirmOverlay');
  assert.strictEqual(overlay.style.display, 'flex', 'confirm dialog open for "' + text + '"');
  if (reason !== undefined) document.getElementById('confirmReason').value = reason;
  document.getElementById('confirmOk').click();
  await sleep(20);
}

function postsOf(window) {
  return Array.from(window._fetchLog)
    .filter(e => e.method === 'POST' && e.url === '/messages')
    .map(e => JSON.parse(e.body));
}

function topicCountText(document, topic) {
  const li = document.querySelector('#topicList li[data-topic="' + topic + '"]');
  if (!li) return null;
  return li.querySelector('.topic-count').textContent;
}

test('ui-3 page: hide thread -> POST, скрытая пропадает из списка/счётчиков, переключатель возвращает, unhide -> POST', async () => {
  const { dom, window, document } = loadPage('write');
  try {
    assert.ok(await waitFor(() => document.querySelectorAll('#messageList li[data-id]').length >= 6), 'initial list rendered');
    assert.strictEqual(document.getElementById('showHiddenToggle').checked, false, 'toggle off by default');
    assert.strictEqual(document.getElementById('hiddenHint').textContent, HIDE_HINT, 'panel hint text');
    assert.ok(document.querySelector('#messageList li[data-id="root-a1"]'), 'root-a1 initially visible');
    assert.ok(topicCountText(document, 'topic-a').includes('(2 открыто, 0 на закрытие, 1 закрыто)'), 'initial topic-a counters: ' + topicCountText(document, 'topic-a'));

    // меню ветки: подсказка + «Скрыть ветку»
    let menu = openMenu(document, '.thread-actions-btn[data-id="root-a1"]');
    const menuHint = menu.querySelector('.ctx-hint');
    assert.ok(menuHint, 'menu hint present');
    assert.strictEqual(menuHint.textContent, HIDE_HINT, 'menu hint text');
    assert.ok(menuItem(menu, 'Скрыть ветку'), 'menu has "Скрыть ветку"');
    assert.ok(menuItem(menu, 'Вернуть из скрытых') === null || menuItem(menu, 'Вернуть из скрытых').disabled, 'no enabled unhide for visible branch');

    await clickAction(document, menu, 'Скрыть ветку', 'дубль');
    assert.ok(await waitFor(() => postsOf(window).length === 1 && !document.querySelector('#messageList li[data-id="root-a1"]')), 'hidden branch disappeared from list after POST');

    const hidePost = postsOf(window)[0];
    assert.strictEqual(hidePost.kind, 'hide', 'POST kind=hide');
    assert.strictEqual(hidePost.parent_id, 'root-a1', 'POST parent_id=root');
    assert.strictEqual(hidePost.topic, 'topic-a', 'POST topic=topic of root');
    assert.strictEqual(hidePost.meta.target_id, 'root-a1', 'POST meta.target_id=root');
    assert.strictEqual(hidePost.meta.published_via, 'hub-ui', 'POST meta.published_via=hub-ui');
    assert.strictEqual(hidePost.text, 'дубль', 'POST text = reason from dialog');

    assert.ok(topicCountText(document, 'topic-a').includes('(1 открыто, 0 на закрытие, 1 закрыто)'), 'hidden branch not counted: ' + topicCountText(document, 'topic-a'));

    // переключатель «Показать скрытые» возвращает ветку с бейджем
    const toggle = document.getElementById('showHiddenToggle');
    toggle.checked = true;
    toggle.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.ok(await waitFor(() => document.querySelector('#messageList li[data-id="root-a1"]')), 'toggle returned hidden branch');
    const hiddenLi = document.querySelector('#messageList li[data-id="root-a1"]');
    assert.ok(hiddenLi.querySelector('.hidden-badge'), 'hidden badge present');
    assert.strictEqual(hiddenLi.querySelector('.hidden-badge').textContent, 'скрыта', 'badge text');
    assert.ok(hiddenLi.classList.contains('hidden-branch'), 'hidden-branch class');
    assert.ok(topicCountText(document, 'topic-a').includes('(2 открыто, 0 на закрытие, 1 закрыто)'), 'with toggle on hidden branch counted: ' + topicCountText(document, 'topic-a'));

    // дерево ветки: сообщение hide рендерится короткой системной строкой
    hiddenLi.click();
    assert.ok(await waitFor(() => document.querySelector('#treeContainer .node-system-line')), 'hide message rendered as system line in tree');
    const sysLine = document.querySelector('#treeContainer .node-system-line');
    assert.ok(sysLine.textContent.includes('Скрытие') && sysLine.textContent.includes('дубль'), 'system line text: ' + sysLine.textContent);

    // возврат из скрытых шлёт unhide
    menu = openMenu(document, '.thread-actions-btn[data-id="root-a1"]');
    assert.ok(menuItem(menu, 'Вернуть из скрытых'), 'menu has "Вернуть из скрытых" for hidden branch');
    await clickAction(document, menu, 'Вернуть из скрытых');
    assert.ok(await waitFor(() => postsOf(window).length === 2), 'unhide POST sent');
    const unhidePost = postsOf(window)[1];
    assert.strictEqual(unhidePost.kind, 'unhide', 'POST kind=unhide');
    assert.strictEqual(unhidePost.parent_id, 'root-a1', 'POST parent_id=root');
    assert.strictEqual(unhidePost.topic, 'topic-a', 'POST topic=topic of root');
    assert.strictEqual(unhidePost.meta.target_id, 'root-a1', 'POST meta.target_id=root');
    assert.strictEqual(unhidePost.meta.published_via, 'hub-ui', 'POST meta.published_via=hub-ui');
    assert.strictEqual(unhidePost.text, 'Возвращено из скрытых через интерфейс', 'POST text default unhide');

    assert.ok(await waitFor(() => {
      const li = document.querySelector('#messageList li[data-id="root-a1"]');
      return li && !li.querySelector('.hidden-badge');
    }), 'unhidden branch has no hidden badge');
    console.log('ui-3 page S1 ok: hide + toggle + unhide, posts=' + postsOf(window).length);
  } finally { dom.window.close(); }
});

test('ui-3 page: тема — массовое скрытие закрытых веток (N успешно) и возврат скрытых веток темы', async () => {
  const { dom, window, document } = loadPage('write');
  try {
    assert.ok(await waitFor(() => document.querySelectorAll('#messageList li[data-id]').length >= 6), 'initial list rendered');
    assert.ok(topicCountText(document, 'topic-b').includes('(0 открыто, 0 на закрытие, 2 закрыто)'), 'initial topic-b counters: ' + topicCountText(document, 'topic-b'));

    // массовое скрытие: диалог показывает число и id
    let menu = openMenu(document, '.topic-actions-btn[data-topic="topic-b"]');
    let item = menuItem(menu, 'Скрыть все закрытые ветки темы');
    assert.ok(item && !item.disabled, 'topic menu offers "Скрыть все закрытые ветки темы"');
    item.click();
    assert.strictEqual(document.getElementById('confirmOverlay').style.display, 'flex', 'confirm dialog open');
    const confirmText = document.getElementById('confirmMessage').textContent;
    assert.ok(confirmText.includes('2'), 'dialog shows count 2: ' + confirmText);
    assert.ok(confirmText.includes('root-b1') && confirmText.includes('root-b2'), 'dialog shows ids: ' + confirmText);
    // без подтверждения ничего не отправлено
    assert.strictEqual(postsOf(window).length, 0, 'nothing sent before confirm');
    document.getElementById('confirmOk').click();

    assert.ok(await waitFor(() => postsOf(window).length === 2 && window._alertCalls.some(a => a.includes('Готово: 2 успешно'))), '2 hide POSTs and alert "Готово: 2 успешно"');
    const hidePosts = postsOf(window);
    const targets = hidePosts.map(p => p.meta.target_id).sort();
    assert.deepStrictEqual(targets, ['root-b1', 'root-b2'], 'hide target ids');
    for (const p of hidePosts) {
      assert.strictEqual(p.kind, 'hide');
      assert.strictEqual(p.parent_id, p.meta.target_id, 'parent_id = target root');
      assert.strictEqual(p.topic, 'topic-b');
      assert.strictEqual(p.meta.published_via, 'hub-ui');
    }
    assert.ok(await waitFor(() => !document.querySelector('#topicList li[data-topic="topic-b"]') && !document.querySelector('#messageList li[data-id="root-b1"]') && !document.querySelector('#messageList li[data-id="root-b2"]')), 'topic with all branches hidden disappears, hidden branches gone from list');
    const bulkAlert = window._alertCalls.find(a => a.includes('Готово:'));
    assert.strictEqual(bulkAlert, 'Готово: 2 успешно', 'bulk result alert');
    assert.ok(document.querySelector('#topicList li[data-topic="topic-a"]'), 'other topic still shown');

    // включаем «Показать скрытые» — тема и ветки с бейджами возвращаются
    const toggle = document.getElementById('showHiddenToggle');
    toggle.checked = true;
    toggle.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.ok(await waitFor(() => document.querySelector('#topicList li[data-topic="topic-b"]')), 'topic returns with toggle on');
    for (const id of ['root-b1', 'root-b2']) {
      const li = document.querySelector('#messageList li[data-id="' + id + '"]');
      assert.ok(li, id + ' returns with toggle on');
      assert.ok(li.querySelector('.hidden-badge'), id + ' has hidden badge');
    }
    assert.ok(topicCountText(document, 'topic-b').includes('(0 открыто, 0 на закрытие, 2 закрыто)'), 'topic-b counters with toggle on: ' + topicCountText(document, 'topic-b'));

    // массовый возврат из скрытых
    menu = openMenu(document, '.topic-actions-btn[data-topic="topic-b"]');
    item = menuItem(menu, 'Вернуть все скрытые ветки темы');
    assert.ok(item && !item.disabled, 'topic menu offers "Вернуть все скрытые ветки темы"');
    item.click();
    assert.strictEqual(document.getElementById('confirmOverlay').style.display, 'flex', 'confirm dialog open for unhide topic');
    const unhideConfirm = document.getElementById('confirmMessage').textContent;
    assert.ok(unhideConfirm.includes('2') && unhideConfirm.includes('root-b1') && unhideConfirm.includes('root-b2'), 'unhide dialog shows count and ids: ' + unhideConfirm);
    assert.strictEqual(postsOf(window).length, 2, 'nothing sent before unhide confirm');
    document.getElementById('confirmOk').click();

    assert.ok(await waitFor(() => postsOf(window).length === 4 && window._alertCalls.filter(a => a === 'Готово: 2 успешно').length === 2), '2 unhide POSTs and second alert "Готово: 2 успешно"');
    const unhidePosts = postsOf(window).slice(2);
    assert.deepStrictEqual(unhidePosts.map(p => p.kind), ['unhide', 'unhide']);
    assert.deepStrictEqual(unhidePosts.map(p => p.meta.target_id).sort(), ['root-b1', 'root-b2']);
    for (const p of unhidePosts) {
      assert.strictEqual(p.parent_id, p.meta.target_id);
      assert.strictEqual(p.topic, 'topic-b');
      assert.strictEqual(p.meta.published_via, 'hub-ui');
      assert.strictEqual(p.text, 'Возвращено из скрытых через интерфейс');
    }
    assert.ok(await waitFor(() => ['root-b1', 'root-b2'].every(id => {
      const li = document.querySelector('#messageList li[data-id="' + id + '"]');
      return li && !li.querySelector('.hidden-badge');
    })), 'branches have no hidden badge after bulk unhide');
    console.log('ui-3 page S2 ok: bulk hide/unhide, alerts=' + JSON.stringify(window._alertCalls));
  } finally { dom.window.close(); }
});

test('ui-3 page: read-only ключ — пункты скрытия недоступны; привилегированный корень — пункта скрытия нет', async () => {
  // read-only: в меню ветки и темы только disabled-подсказка, POST не уходит
  {
    const { dom, window, document } = loadPage('readonly');
    try {
      assert.ok(await waitFor(() => document.querySelectorAll('#messageList li[data-id]').length >= 6), 'initial list rendered');
      await sleep(50);

      let menu = openMenu(document, '.thread-actions-btn[data-id="root-a1"]');
      let items = Array.from(menu.querySelectorAll('.context-menu-item'));
      assert.strictEqual(items.length, 1, 'read-only thread menu: one item');
      assert.strictEqual(items[0].disabled, true, 'read-only thread menu item disabled');
      assert.ok(items[0].textContent.includes('Нужен ключ с правом записи'), 'read-only hint text');
      assert.strictEqual(menuItem(menu, 'Скрыть ветку'), null, 'no hide item for read-only key');

      menu = openMenu(document, '.topic-actions-btn[data-topic="topic-a"]');
      items = Array.from(menu.querySelectorAll('.context-menu-item'));
      assert.strictEqual(items.length, 1, 'read-only topic menu: one item');
      assert.strictEqual(items[0].disabled, true, 'read-only topic menu item disabled');
      assert.ok(items[0].textContent.includes('Нужен ключ с правом записи'), 'read-only topic hint text');
      assert.strictEqual(menuItem(menu, 'Скрыть все закрытые ветки темы'), null, 'no bulk hide item for read-only key');

      assert.strictEqual(postsOf(window).length, 0, 'no POST with read-only key');
      console.log('ui-3 page S3a ok: read-only keys, items=1 disabled');
    } finally { dom.window.close(); }
  }

  // write-ключ: для привилегированного корня пункт скрытия не показывается вовсе
  {
    const { dom, document } = loadPage('write');
    try {
      assert.ok(await waitFor(() => document.querySelectorAll('#messageList li[data-id]').length >= 6), 'initial list rendered');
      const menu = openMenu(document, '.thread-actions-btn[data-id="root-p"]');
      assert.strictEqual(menuItem(menu, 'Скрыть ветку'), null, 'privileged root: no "Скрыть ветку" item at all');
      assert.strictEqual(menuItem(menu, 'Вернуть из скрытых'), null, 'privileged root: no "Вернуть из скрытых" item at all');
      assert.ok(menuItem(menu, 'Закрыть ветку'), 'privileged root: other actions still present');
      console.log('ui-3 page S3b ok: privileged root hides no hide item');
    } finally { dom.window.close(); }
  }
});

test('ui-3 page: массовое скрытие темы с ошибкой — итог "N успешно, M с ошибкой" и список ошибок', async () => {
  const { dom, window, document } = loadPage('write');
  try {
    assert.ok(await waitFor(() => document.querySelectorAll('#messageList li[data-id]').length >= 6), 'initial list rendered');
    window._failTargets.push('root-b2');

    const menu = openMenu(document, '.topic-actions-btn[data-topic="topic-b"]');
    await clickAction(document, menu, 'Скрыть все закрытые ветки темы');
    assert.ok(await waitFor(() => window._alertCalls.some(a => a.startsWith('Готово:'))), 'bulk result alert shown');
    const bulkAlert = window._alertCalls.find(a => a.startsWith('Готово:'));
    assert.ok(bulkAlert.startsWith('Готово: 1 успешно, 1 с ошибкой'), 'bulk alert says 1 success, 1 error: ' + JSON.stringify(bulkAlert));
    assert.ok(bulkAlert.includes('root-b2'), 'bulk alert lists failed root-b2: ' + JSON.stringify(bulkAlert));
    assert.ok(bulkAlert.includes('server error'), 'bulk alert includes server error text: ' + JSON.stringify(bulkAlert));
    assert.ok(await waitFor(() => !document.querySelector('#messageList li[data-id="root-b1"]')), 'successfully hidden branch gone');
    assert.ok(document.querySelector('#messageList li[data-id="root-b2"]'), 'failed branch stays visible');
    assert.ok(topicCountText(document, 'topic-b').includes('(0 открыто, 0 на закрытие, 1 закрыто)'), 'topic-b counters after partial hide: ' + topicCountText(document, 'topic-b'));
    console.log('ui-3 page S4 ok: partial bulk alert=' + JSON.stringify(bulkAlert));
  } finally { dom.window.close(); }
});
