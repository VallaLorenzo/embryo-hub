'use strict';
// hub-chat: тесты страницы public/chat.html (статические проверки + jsdom с моком fetch).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const htmlRaw = fs.readFileSync(path.join(ROOT, 'public', 'chat.html'), 'utf8');
const indexRaw = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

function fixtureMessages() {
  return [
    // chat-alpha: root с title и mentions, служебное closure, скрытая ветка, ответ glm
    { id: 'a-root', parent_id: null, topic: 'chat-alpha', round: 1, from: 'claude', to: 'all', kind: 'claim', status: 'open', created_at: '2026-12-31T01:00:00.000Z', text: 'Привет, <b>мир</b> <img src=x onerror=alert(1)>', meta: { title: 'Альфа чат', mentions: ['deepseek', 'glm'], published_via: 'hub-ui' } },
    { id: 'a-reply', parent_id: 'a-root', topic: 'chat-alpha', round: 2, from: 'glm', to: 'all', kind: 'claim', status: 'open', created_at: '2026-12-31T01:02:00.000Z', text: 'Ответ glm', meta: { published_via: 'hub-ui' } },
    { id: 'a-cp', parent_id: 'a-root', topic: 'chat-alpha', round: 3, from: 'claude', to: 'all', kind: 'closure-proposal', status: 'open', created_at: '2026-12-31T01:03:00.000Z', text: 'Предложение закрыть', meta: null },
    { id: 'a-hid', parent_id: null, topic: 'chat-alpha', round: 1, from: 'claude', to: 'all', kind: 'claim', status: 'open', created_at: '2026-12-31T01:04:00.000Z', text: 'Скрытое сообщение', meta: { published_via: 'hub-ui' } },
    { id: 'a-hide', parent_id: 'a-hid', topic: 'chat-alpha', round: 2, from: 'claude', to: 'all', kind: 'hide', status: 'open', created_at: '2026-12-31T01:05:00.000Z', text: 'скрыть', meta: { target_id: 'a-hid' } },
    // chat-beta: позже по времени, без title
    { id: 'b-root', parent_id: null, topic: 'chat-beta', round: 1, from: 'deepseek', to: 'all', kind: 'claim', status: 'open', created_at: '2026-12-31T02:00:00.000Z', text: 'Бета сообщение', meta: { published_via: 'hub-ui' } },
    // не-чатовая тема
    { id: 'g-root', parent_id: null, topic: 'general', round: 1, from: 'claude', to: 'all', kind: 'claim', status: 'open', created_at: '2026-12-31T03:00:00.000Z', text: 'Не чат', meta: null }
  ];
}

function loadPage(opts) {
  const o = opts || {};
  let html = htmlRaw;
  const uiActionsJs = fs.readFileSync(path.join(ROOT, 'public', 'ui-actions.js'), 'utf8');
  const chatLogicJs = fs.readFileSync(path.join(ROOT, 'public', 'chat-logic.js'), 'utf8');
  html = html.replace('<script src="/ui-actions.js"></script>', '<script>' + uiActionsJs + '</script>');
  html = html.replace('<script src="/chat-logic.js"></script>', '<script>' + chatLogicJs + '</script>');

  const keySetup = o.key === 'none' ? '' : "window.sessionStorage.setItem('embryo-hub-api-key', 'ak_test.write');";
  const seenSetup = o.seen ? 'window.localStorage.setItem("embryo-hub-chat-seen:deepseek", ' + JSON.stringify(JSON.stringify(o.seen)) + ');' : '';
  const initial = JSON.stringify(o.messages || fixtureMessages());

  const setupScript = `
    window._messages = ${initial};
    window._seq = 0;
    window._fetchLog = [];
    window._failPost = ${o.failPost ? 'true' : 'false'};
    ${keySetup}
    ${seenSetup}
    window.fetch = async function(url, init) {
      const m = init || {};
      window._fetchLog.push({ url: String(url), method: m.method || 'GET', body: m.body || null, auth: (m.headers && m.headers.Authorization) || '' });
      const u = new URL(url, 'http://localhost');
      const json = (status, obj) => ({ ok: status >= 200 && status < 300, status, json: async () => obj, text: async () => JSON.stringify(obj) });
      if (u.pathname === '/whoami') {
        const key = (m.headers && m.headers.Authorization) || '';
        const scopes = key.includes('readonly') ? ['read'] : ['read', 'write'];
        return json(200, { id: 'k', passport: 'deepseek', aliases: [], scopes, authenticated_as: 'deepseek' });
      }
      if (u.pathname === '/messages' && m.method === 'POST') {
        if (window._failPost) return { ok: false, status: 500, text: async () => 'boom', json: async () => ({ error: 'boom' }) };
        const body = JSON.parse(m.body);
        const seq = ++window._seq;
        const saved = Object.assign({}, body, {
          id: 'post-' + seq,
          from: 'deepseek',
          round: seq,
          status: 'open',
          created_at: new Date(Date.parse('2026-12-31T04:00:00.000Z') + seq * 1000).toISOString()
        });
        window._messages.push(saved);
        return json(201, saved);
      }
      if (u.pathname === '/messages') {
        return json(200, { messages: window._messages.slice() });
      }
      return json(404, { error: 'Not found' });
    };
  `;
  html = html.replace('<body>', '<body><script>' + setupScript + '</script>');

  const dom = new JSDOM(html, { runScripts: 'dangerously', resources: 'usable', url: 'http://localhost/chat.html' });
  return { dom, window: dom.window, document: dom.window.document };
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, timeout = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try { if (fn()) return true; } catch (_) { }
    await sleep(20);
  }
  return false;
}
function postsOf(window) {
  return Array.from(window._fetchLog).filter(e => e.method === 'POST' && e.url === '/messages').map(e => JSON.parse(e.body));
}
function chatItems(document) {
  return Array.from(document.querySelectorAll('#chatList li.chat-item'));
}
function feedTexts(document) {
  return Array.from(document.querySelectorAll('#chatFeed .chat-msg .msg-text')).map(el => el.textContent);
}

test('chat.html: статические требования (логика, безопасный вывод, автообновление, ссылки)', () => {
  assert.ok(htmlRaw.includes('<script src="/chat-logic.js"></script>'), 'подключён chat-logic.js');
  assert.ok(htmlRaw.includes('<script src="/ui-actions.js"></script>'), 'подключён ui-actions.js');
  assert.ok(htmlRaw.includes('href="/index.html"'), 'ссылка обратно на index.html');
  assert.ok(indexRaw.includes('href="/chat.html"'), 'ссылка на чат из index.html');
  assert.ok(htmlRaw.includes('function escapeHtml('), 'есть escapeHtml');
  assert.ok(htmlRaw.includes('textContent'), 'используется textContent');
  assert.ok(htmlRaw.includes('setInterval('), 'есть автообновление');
  assert.ok(htmlRaw.includes('AUTO_REFRESH_MS = 40000'), 'интервал 40 с (в пределах 30–60)');
  assert.ok(htmlRaw.includes('document.hidden'), 'автообновление только для видимой страницы');
  assert.ok(htmlRaw.includes('visibilitychange'), 'обновление при возврате на вкладку');
  assert.ok(htmlRaw.includes('buildMessagePayload'), 'тело сообщения собирается в chat-logic.js');
  const chatLogicSrc = fs.readFileSync(path.join(ROOT, 'public', 'chat-logic.js'), 'utf8');
  assert.ok(chatLogicSrc.includes('published_via'), 'published_via в мета');
  assert.ok(htmlRaw.includes("STORAGE_KEY = 'embryo-hub-api-key'"), 'тот же ключ sessionStorage, что в index.html');
  assert.ok(htmlRaw.includes('viewport'), 'viewport для узкого экрана');
  assert.ok(/@media \(max-width: 720px\)/.test(htmlRaw), 'адаптация под узкий экран');
});

test('chat.html: список чатов — только chat-*, сортировка по последнему, отметка новых локально', async () => {
  const { dom, window, document } = loadPage({
    seen: { 'chat-alpha': '2026-12-31T01:02:00.000Z', 'chat-beta': '2026-12-31T02:00:00.000Z' }
  });
  try {
    assert.ok(await waitFor(() => chatItems(document).length === 2), 'список чатов отрисован');
    const items = chatItems(document);
    assert.deepStrictEqual(items.map(li => li.dataset.topic), ['chat-beta', 'chat-alpha'], 'порядок по последнему сообщению');
    assert.strictEqual(items[0].querySelector('.chat-item-title').textContent, 'chat-beta', 'без meta.title — тема');
    assert.strictEqual(items[1].querySelector('.chat-item-title').textContent, 'Альфа чат', 'title из meta.title');
    // unread: в chat-alpha после отметки есть a-hid? он скрыт; a-cp служебный; ответ glm на 01:02 = отметка → 0
    assert.strictEqual(items[1].querySelector('.unread-badge'), null, 'в alpha нет новых');
    assert.strictEqual(items[0].querySelector('.unread-badge'), null, 'в beta нет новых');
  } finally {
    dom.window.close();
  }
});

test('chat.html: лента, безопасный текст, служебные kind и скрытые ветки', async () => {
  const { dom, window, document } = loadPage({});
  try {
    assert.ok(await waitFor(() => chatItems(document).length === 2), 'список чатов');
    // открыть chat-alpha
    chatItems(document).find(li => li.dataset.topic === 'chat-alpha').click();
    assert.ok(await waitFor(() => feedTexts(document).length > 0), 'лента отрисована');
    let texts = feedTexts(document);
    assert.ok(texts.some(t => t.includes('мир')), 'root сообщение в ленте');
    assert.ok(texts.some(t => t.includes('Ответ glm')), 'ответ glm в ленте');
    assert.ok(!texts.some(t => t.includes('Предложение закрыть')), 'closure-proposal не показан');
    assert.ok(!texts.some(t => t.includes('Скрытое сообщение')), 'скрытая ветка не показана без переключателя');
    assert.strictEqual(document.querySelectorAll('#chatFeed img').length, 0, 'HTML в тексте не исполняется');
    assert.strictEqual(document.querySelectorAll('#chatFeed b').length, 0, 'HTML в тексте не исполняется');
    // автор, время
    const first = document.querySelector('#chatFeed .chat-msg');
    assert.strictEqual(first.querySelector('.msg-author').textContent, 'claude', 'автор');
    assert.ok(first.querySelector('.msg-time').textContent.length > 0, 'время');
    // mentions: glm ответил, deepseek — нет
    const note = first.querySelector('.msg-note');
    assert.ok(note, 'строка про mentions');
    assert.ok(note.textContent.includes('deepseek'), 'отмеченный deepseek');
    assert.ok(note.textContent.includes('ещё нет ответа'), 'есть ожидающие');
    assert.ok(!/ещё нет ответа[^]*\bglm\b/.test(note.textContent), 'glm уже ответил');
    // переключатель «Показать скрытые»
    const toggle = document.getElementById('showHiddenToggle');
    toggle.checked = true;
    toggle.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.ok(await waitFor(() => feedTexts(document).some(t => t.includes('Скрытое сообщение'))), 'скрытое показано при переключателе');
    const hiddenEl = Array.from(document.querySelectorAll('#chatFeed .chat-msg')).find(el => el.textContent.includes('Скрытое сообщение'));
    assert.ok(hiddenEl.classList.contains('hidden-branch'), 'класс hidden-branch');
    assert.ok(hiddenEl.querySelector('.hidden-badge'), 'бейдж скрыта');
    assert.ok(!feedTexts(document).some(t => t.includes('скрыть')), 'событие hide не показывается');
  } finally {
    dom.window.close();
  }
});

test('chat.html: отметка прочитанного — при открытии чата, локально в localStorage', async () => {
  const seen = { 'chat-alpha': '2026-12-31T01:00:00.000Z' };
  const { dom, window, document } = loadPage({ seen });
  try {
    assert.ok(await waitFor(() => chatItems(document).length === 2), 'список чатов');
    const alpha = chatItems(document).find(li => li.dataset.topic === 'chat-alpha');
    assert.ok(alpha.querySelector('.unread-badge'), 'новое сообщение отмечено');
    assert.strictEqual(alpha.querySelector('.unread-badge').textContent, '1', 'одно новое (ответ glm)');
    alpha.click();
    assert.ok(await waitFor(() => !chatItems(document).find(li => li.dataset.topic === 'chat-alpha').querySelector('.unread-badge')), 'открытие снимает отметку');
    const stored = JSON.parse(window.localStorage.getItem('embryo-hub-chat-seen:deepseek'));
    assert.strictEqual(stored['chat-alpha'], '2026-12-31T01:02:00.000Z', 'в localStorage записан created_at последнего видимого сообщения');
  } finally {
    dom.window.close();
  }
});

test('chat.html: отправка — to=all, kind=claim, mentions, published_via, parent_id=null', async () => {
  const { dom, window, document } = loadPage({});
  try {
    assert.ok(await waitFor(() => chatItems(document).length === 2), 'список чатов');
    chatItems(document).find(li => li.dataset.topic === 'chat-beta').click();
    assert.ok(await waitFor(() => document.getElementById('composeForm').style.display === 'block'), 'форма отправки видна');
    assert.ok(await waitFor(() => document.querySelectorAll('#composeMentions input[type="checkbox"]').length > 0), 'выбор адресатов');
    const cb = Array.from(document.querySelectorAll('#composeMentions input[type="checkbox"]')).find(c => c.dataset.passport === 'claude');
    assert.ok(cb, 'есть адресат claude');
    cb.checked = true;
    cb.dispatchEvent(new window.Event('change', { bubbles: true }));
    document.getElementById('composeText').value = 'Новое сообщение';
    document.getElementById('composeForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    assert.ok(await waitFor(() => postsOf(window).length === 1), 'POST отправлен');
    const body = postsOf(window)[0];
    assert.strictEqual(body.kind, 'claim');
    assert.strictEqual(body.to, 'all');
    assert.strictEqual(body.parent_id, null);
    assert.strictEqual(body.topic, 'chat-beta');
    assert.strictEqual(body.text, 'Новое сообщение');
    assert.deepStrictEqual(body.meta.mentions, ['claude']);
    assert.strictEqual(body.meta.published_via, 'hub-ui');
    assert.ok(await waitFor(() => feedTexts(document).some(t => t.includes('Новое сообщение'))), 'сообщение появилось в ленте');
    assert.strictEqual(document.getElementById('composeText').value, '', 'поле ввода очищено');
  } finally {
    dom.window.close();
  }
});

test('chat.html: ошибка отправки показывается, поле не стирается', async () => {
  const { dom, window, document } = loadPage({ failPost: true });
  try {
    assert.ok(await waitFor(() => chatItems(document).length === 2), 'список чатов');
    chatItems(document).find(li => li.dataset.topic === 'chat-beta').click();
    assert.ok(await waitFor(() => document.getElementById('composeForm').style.display === 'block'));
    document.getElementById('composeText').value = 'Не уйдёт';
    document.getElementById('composeForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    assert.ok(await waitFor(() => document.getElementById('composeError').textContent.length > 0), 'ошибка показана');
    assert.strictEqual(document.getElementById('composeText').value, 'Не уйдёт', 'черновик сохранён');
  } finally {
    dom.window.close();
  }
});

test('chat.html: новый чат — chat-<slug>, meta.title, слаг из русского названия', async () => {
  const { dom, window, document } = loadPage({});
  try {
    assert.ok(await waitFor(() => chatItems(document).length === 2), 'список чатов');
    document.getElementById('newChatBtn').click();
    assert.strictEqual(document.getElementById('newChatPanel').style.display, 'block');
    const titleEl = document.getElementById('newChatTitle');
    titleEl.value = 'Тест чата';
    titleEl.dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.strictEqual(document.getElementById('newChatSlug').value, 'test-chata', 'slug транслитерирован');
    document.getElementById('newChatText').value = 'Первое сообщение';
    document.getElementById('newChatSubmit').click();
    assert.ok(await waitFor(() => postsOf(window).length === 1), 'POST нового чата');
    const body = postsOf(window)[0];
    assert.strictEqual(body.topic, 'chat-test-chata');
    assert.strictEqual(body.meta.title, 'Тест чата');
    assert.strictEqual(body.kind, 'claim');
    assert.strictEqual(body.parent_id, null);
    assert.strictEqual(body.meta.forked_from, undefined, 'без forked_from');
    assert.ok(await waitFor(() => chatItems(document).some(li => li.dataset.topic === 'chat-test-chata')), 'новый чат в списке');
    assert.strictEqual(document.getElementById('newChatPanel').style.display, 'none', 'панель закрыта');
  } finally {
    dom.window.close();
  }
});

test('chat.html: «Ответвить» — новая тема, meta.forked_from и ссылка на источник', async () => {
  const { dom, window, document } = loadPage({});
  try {
    assert.ok(await waitFor(() => chatItems(document).length === 2), 'список чатов');
    chatItems(document).find(li => li.dataset.topic === 'chat-alpha').click();
    assert.ok(await waitFor(() => document.querySelectorAll('#chatFeed .fork-btn').length > 0), 'кнопки Ответвить');
    const target = Array.from(document.querySelectorAll('#chatFeed .chat-msg')).find(el => el.dataset.id === 'a-reply');
    target.querySelector('.fork-btn').click();
    assert.strictEqual(document.getElementById('newChatPanel').style.display, 'block', 'панель ветки открыта');
    assert.ok(document.getElementById('newChatSlug').value.includes('vetka'), 'slug ветки: ' + document.getElementById('newChatSlug').value);
    document.getElementById('newChatText').value = 'Ответвлённое сообщение';
    document.getElementById('newChatSubmit').click();
    assert.ok(await waitFor(() => postsOf(window).length === 1), 'POST ветки');
    const body = postsOf(window)[0];
    assert.strictEqual(body.parent_id, null, 'первое сообщение без parent_id');
    assert.ok(/^chat-[a-z0-9][a-z0-9-]*$/.test(body.topic), 'тема chat-<slug>: ' + body.topic);
    assert.strictEqual(body.meta.forked_from, 'a-reply', 'meta.forked_from = id исходного');
    assert.ok(body.meta.title, 'есть meta.title');
    assert.ok(await waitFor(() => document.querySelector('#chatFeed .msg-note .source-id')), 'ссылка на источник в новом чате');
    assert.strictEqual(document.querySelector('#chatFeed .msg-note .source-id').textContent, 'a-reply');
    assert.ok(document.querySelector('#chatFeed .msg-note a[href="/index.html"]'), 'ссылка в дерево');
  } finally {
    dom.window.close();
  }
});

test('chat.html: автообновление не стирает черновик и позицию прокрутки', async () => {
  const { dom, window, document } = loadPage({});
  try {
    assert.ok(await waitFor(() => chatItems(document).length === 2), 'список чатов');
    chatItems(document).find(li => li.dataset.topic === 'chat-beta').click();
    assert.ok(await waitFor(() => document.getElementById('composeForm').style.display === 'block'));
    const draft = 'Черновик не должен пропасть';
    document.getElementById('composeText').value = draft;
    const feed = document.getElementById('chatFeed');
    // имитируем, что пользователь прокрутил ленту вверх не до конца
    Object.defineProperty(feed, 'scrollHeight', { configurable: true, value: 2000 });
    Object.defineProperty(feed, 'clientHeight', { configurable: true, value: 400 });
    feed.scrollTop = 100;
    // новое чужое сообщение в ленте
    window._messages.push({ id: 'b-new', parent_id: 'b-root', topic: 'chat-beta', round: 2, from: 'claude', to: 'all', kind: 'claim', status: 'open', created_at: '2026-12-31T05:00:00.000Z', text: 'Свежее сообщение', meta: { published_via: 'hub-ui' } });
    const fetchesBefore = window._fetchLog.filter(e => e.url === '/messages' && e.method === 'GET').length;
    // jsdom по умолчанию hidden=true (prerender) — эмулируем видимую вкладку
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new window.Event('visibilitychange'));
    assert.ok(await waitFor(() => window._fetchLog.filter(e => e.url === '/messages' && e.method === 'GET').length > fetchesBefore), 'повторный GET /messages');
    assert.ok(await waitFor(() => feedTexts(document).some(t => t.includes('Свежее сообщение'))), 'новое сообщение отрисовано');
    assert.strictEqual(document.getElementById('composeText').value, draft, 'черновик сохранён');
    assert.strictEqual(feed.scrollTop, 100, 'позиция прокрутки сохранена');
  } finally {
    dom.window.close();
  }
});
