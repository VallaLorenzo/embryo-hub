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
  const storageSetup = (o.storage || [])
    .map(([k, v]) => 'window.localStorage.setItem(' + JSON.stringify(k) + ', ' + JSON.stringify(String(v)) + ');')
    .join('\n    ');
  const initial = JSON.stringify(o.messages || fixtureMessages());

  const setupScript = `
    window._messages = ${initial};
    window._seq = 0;
    window._fetchLog = [];
    window._failPost = ${o.failPost ? 'true' : 'false'};
    ${keySetup}
    ${seenSetup}
    ${storageSetup}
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
        const since = u.searchParams.get('since');
        let list = window._messages.slice();
        if (since) {
          const t = Date.parse(since);
          list = list.filter(x => Date.parse(x.created_at) > t);
        }
        return json(200, { messages: list });
      }
      return json(404, { error: 'Not found' });
    };
  `;
  html = html.replace('<body>', '<body><script>' + setupScript + '</script>');

  const dom = new JSDOM(html, { runScripts: 'dangerously', resources: 'usable', url: 'http://localhost/chat.html' + (o.search || '') });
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
function getsOf(window) {
  return Array.from(window._fetchLog).filter(e => e.method === 'GET' && e.url.startsWith('/messages'));
}
function feedIds(document) {
  return Array.from(document.querySelectorAll('#chatFeed .chat-msg')).map(el => el.dataset.id);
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

test('chat.html: отправка — to=all, kind=claim, mentions, published_via, parent_id=корень ветки чата', async () => {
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
    assert.strictEqual(body.parent_id, 'b-root', 'ответ в чате — с parent_id = корень ветки чата');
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
    // чужой текст не подставлен в поле, а показан цитатой рядом
    assert.strictEqual(document.getElementById('newChatText').value, '', 'поле первого сообщения пустое');
    const quote = document.getElementById('newChatQuote');
    assert.strictEqual(quote.style.display, 'block', 'цитата показана');
    assert.ok(quote.textContent.includes('Ответ glm'), 'в цитате текст исходного сообщения');
    assert.ok(quote.textContent.includes('glm'), 'в цитате автор исходного сообщения');
    // пустой текст не отправится
    document.getElementById('newChatSubmit').click();
    assert.strictEqual(postsOf(window).length, 0, 'пустое первое сообщение не уходит');
    assert.ok(document.getElementById('newChatError').textContent.length > 0, 'показана ошибка');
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
    const link = document.querySelector('#chatFeed .msg-note a.source-link');
    assert.ok(link, 'ссылка на исходный чат');
    assert.ok(link.getAttribute('href').includes('topic=chat-alpha'), 'ссылка открывает исходный чат: ' + link.getAttribute('href'));
    assert.ok(link.getAttribute('href').includes('msg=a-reply'), 'ссылка указывает на сообщение forked_from');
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
    const fetchesBefore = getsOf(window).length;
    // jsdom по умолчанию hidden=true (prerender) — эмулируем видимую вкладку
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new window.Event('visibilitychange'));
    assert.ok(await waitFor(() => getsOf(window).length > fetchesBefore), 'повторный GET /messages');
    assert.ok(getsOf(window)[getsOf(window).length - 1].url.includes('?since='), 'повторный запрос — с since');
    assert.ok(await waitFor(() => feedTexts(document).some(t => t.includes('Свежее сообщение'))), 'новое сообщение отрисовано');
    assert.strictEqual(document.getElementById('composeText').value, draft, 'черновик сохранён');
    assert.strictEqual(feed.scrollTop, 100, 'позиция прокрутки сохранена');
  } finally {
    dom.window.close();
  }
});

// ---- Замечания ревью review-hub-chat-1 ----

function openChat(document, topic) {
  const li = chatItems(document).find(x => x.dataset.topic === topic);
  assert.ok(li, 'чат в списке: ' + topic);
  li.click();
}

test('ревью п.1: черновик и адресаты отдельно для каждого чата', async () => {
  const { dom, window, document } = loadPage({});
  try {
    assert.ok(await waitFor(() => chatItems(document).length === 2), 'список чатов');
    openChat(document, 'chat-alpha');
    assert.ok(await waitFor(() => document.getElementById('composeForm').style.display === 'block'));
    const textEl = document.getElementById('composeText');
    textEl.value = 'Черновик альфы';
    textEl.dispatchEvent(new window.Event('input', { bubbles: true }));
    const alphaClaude = Array.from(document.querySelectorAll('#composeMentions input[type="checkbox"]')).find(c => c.dataset.passport === 'claude');
    alphaClaude.checked = true;
    alphaClaude.dispatchEvent(new window.Event('change', { bubbles: true }));

    openChat(document, 'chat-beta');
    assert.ok(await waitFor(() => document.getElementById('chatTopic').textContent === 'chat-beta'), 'открыт beta');
    assert.strictEqual(document.getElementById('composeText').value, '', 'черновик alpha не переносится в beta');
    const betaBoxes = Array.from(document.querySelectorAll('#composeMentions input[type="checkbox"]'));
    assert.strictEqual(betaBoxes.find(c => c.dataset.passport === 'claude').checked, false, 'адресаты alpha не переносятся в beta');
    textEl.value = 'Черновик беты';
    textEl.dispatchEvent(new window.Event('input', { bubbles: true }));
    const betaGlm = betaBoxes.find(c => c.dataset.passport === 'glm');
    betaGlm.checked = true;
    betaGlm.dispatchEvent(new window.Event('change', { bubbles: true }));

    openChat(document, 'chat-alpha');
    assert.ok(await waitFor(() => document.getElementById('chatTopic').textContent === 'chat-alpha'));
    assert.strictEqual(document.getElementById('composeText').value, 'Черновик альфы', 'черновик alpha восстановлен');
    const alphaBoxes = Array.from(document.querySelectorAll('#composeMentions input[type="checkbox"]'));
    assert.strictEqual(alphaBoxes.find(c => c.dataset.passport === 'claude').checked, true, 'адресат alpha восстановлен');
    assert.strictEqual(alphaBoxes.find(c => c.dataset.passport === 'glm').checked, false, 'адресат beta не попал в alpha');

    // отправка из beta берёт только черновик и адресатов beta
    openChat(document, 'chat-beta');
    assert.ok(await waitFor(() => document.getElementById('composeText').value === 'Черновик беты'));
    document.getElementById('composeForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    assert.ok(await waitFor(() => postsOf(window).length === 1), 'POST из beta');
    const body = postsOf(window)[0];
    assert.strictEqual(body.text, 'Черновик беты', 'текст beta');
    assert.strictEqual(body.topic, 'chat-beta', 'тема beta');
    assert.deepStrictEqual(body.meta.mentions, ['glm'], 'только адресаты beta');
    assert.strictEqual(body.parent_id, 'b-root', 'parent_id = корень chat-beta');
    // после отправки черновик alpha не тронут
    openChat(document, 'chat-alpha');
    assert.ok(await waitFor(() => document.getElementById('composeText').value === 'Черновик альфы'), 'черновик alpha цел');
  } finally {
    dom.window.close();
  }
});

test('ревью п.2: базовая отметка первого посещения — новый чат без отметки считается новым', async () => {
  const messages = fixtureMessages().concat([
    { id: 'g1', parent_id: null, topic: 'chat-gamma', round: 1, from: 'claude', to: 'all', kind: 'claim', status: 'open', created_at: '2026-12-31T02:30:00.000Z', text: 'Новый чат после первого визита', meta: { title: 'Гамма', published_via: 'hub-ui' } }
  ]);
  const { dom, window, document } = loadPage({
    messages,
    storage: [['embryo-hub-chat-seen-baseline:deepseek', '2026-12-31T02:00:00.000Z']]
  });
  try {
    assert.ok(await waitFor(() => chatItems(document).length === 3), 'список чатов');
    assert.ok(await waitFor(() => {
      const g = chatItems(document).find(li => li.dataset.topic === 'chat-gamma');
      return g && g.querySelector('.unread-badge');
    }), 'новый чат без личной отметки помечен как новый');
    const gamma = chatItems(document).find(li => li.dataset.topic === 'chat-gamma');
    assert.ok(gamma.querySelector('.unread-badge'), 'новый чат без личной отметки помечен как новый');
    assert.strictEqual(gamma.querySelector('.unread-badge').textContent, '1', 'одно новое сообщение новее базовой отметки');
    const alpha = chatItems(document).find(li => li.dataset.topic === 'chat-alpha');
    assert.strictEqual(alpha.querySelector('.unread-badge'), null, 'сообщения старше базовой отметки — не новые');
    openChat(document, 'chat-gamma');
    assert.ok(await waitFor(() => !chatItems(document).find(li => li.dataset.topic === 'chat-gamma').querySelector('.unread-badge')), 'открытие снимает новое');
    const seen = JSON.parse(window.localStorage.getItem('embryo-hub-chat-seen:deepseek'));
    assert.strictEqual(seen['chat-gamma'], '2026-12-31T02:30:00.000Z', 'личная отметка записана');
  } finally {
    dom.window.close();
  }
});

test('ревью п.2: без базовой отметки страница создаёт её при первом посещении', async () => {
  const { dom, window, document } = loadPage({});
  try {
    assert.ok(await waitFor(() => chatItems(document).length === 2), 'список чатов');
    assert.ok(await waitFor(() => {
      const v = window.localStorage.getItem('embryo-hub-chat-seen-baseline:deepseek');
      return v && Number.isFinite(new Date(v).getTime());
    }), 'базовая отметка создана');
    for (const li of chatItems(document)) {
      assert.strictEqual(li.querySelector('.unread-badge'), null, 'старые сообщения не считаются новыми: ' + li.dataset.topic);
    }
  } finally {
    dom.window.close();
  }
});

test('ревью п.3: автообновление видимой страницы двигает отметку открытого чата', async () => {
  const { dom, window, document } = loadPage({});
  try {
    assert.ok(await waitFor(() => chatItems(document).length === 2), 'список чатов');
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    openChat(document, 'chat-beta');
    assert.ok(await waitFor(() => document.getElementById('chatTopic').textContent === 'chat-beta'));
    let seen = JSON.parse(window.localStorage.getItem('embryo-hub-chat-seen:deepseek'));
    assert.strictEqual(seen['chat-beta'], '2026-12-31T02:00:00.000Z', 'отметка при открытии');
    window._messages.push({ id: 'b-live', parent_id: 'b-root', topic: 'chat-beta', round: 2, from: 'claude', to: 'all', kind: 'claim', status: 'open', created_at: '2026-12-31T05:00:00.000Z', text: 'Свежее в открытом чате', meta: { published_via: 'hub-ui' } });
    document.dispatchEvent(new window.Event('visibilitychange'));
    assert.ok(await waitFor(() => feedTexts(document).some(t => t.includes('Свежее в открытом чате'))), 'новое сообщение отрисовано');
    assert.ok(await waitFor(() => {
      const s = JSON.parse(window.localStorage.getItem('embryo-hub-chat-seen:deepseek'));
      return s['chat-beta'] === '2026-12-31T05:00:00.000Z';
    }), 'отметка открытого чата сдвинута после fetchMessages');
    seen = JSON.parse(window.localStorage.getItem('embryo-hub-chat-seen:deepseek'));
    assert.strictEqual(seen['chat-beta'], '2026-12-31T05:00:00.000Z', 'увиденное не числится новым');
  } finally {
    dom.window.close();
  }
});

test('ревью п.3: при скрытой вкладке (document.hidden) автообновление отметку не двигает', async () => {
  const { dom, window, document } = loadPage({});
  try {
    assert.ok(await waitFor(() => chatItems(document).length === 2), 'список чатов');
    // jsdom по умолчанию hidden=true
    assert.strictEqual(document.hidden, true, 'вкладка скрыта');
    openChat(document, 'chat-beta');
    assert.ok(await waitFor(() => document.getElementById('chatTopic').textContent === 'chat-beta'));
    window._messages.push({ id: 'b-hidden-tab', parent_id: 'b-root', topic: 'chat-beta', round: 2, from: 'claude', to: 'all', kind: 'claim', status: 'open', created_at: '2026-12-31T06:00:00.000Z', text: 'Пока вкладка скрыта', meta: { published_via: 'hub-ui' } });
    // ручное обновление при скрытой вкладке: лента обновляется, отметка не двигается
    document.getElementById('refreshBtn').click();
    assert.ok(await waitFor(() => feedTexts(document).some(t => t.includes('Пока вкладка скрыта'))), 'лента обновилась');
    const seen = JSON.parse(window.localStorage.getItem('embryo-hub-chat-seen:deepseek'));
    assert.notStrictEqual(seen['chat-beta'], '2026-12-31T06:00:00.000Z', 'скрытая вкладка отметку не двигает');
  } finally {
    dom.window.close();
  }
});

test('ревью п.5: ссылка на источник открывает исходный чат и подсвечивает сообщение', async () => {
  const { dom, window, document } = loadPage({ search: '?topic=chat-alpha&msg=a-reply' });
  try {
    assert.ok(await waitFor(() => document.querySelector('#chatFeed .chat-msg[data-id="a-reply"]')), 'лента исходного чата открыта');
    assert.strictEqual(document.getElementById('chatTopic').textContent, 'chat-alpha', 'открыт чат из ссылки');
    const el = document.querySelector('#chatFeed .chat-msg[data-id="a-reply"]');
    assert.ok(el.classList.contains('highlight'), 'сообщение forked_from подсвечено');
    const selected = chatItems(document).find(li => li.dataset.topic === 'chat-alpha');
    assert.ok(selected.classList.contains('selected'), 'чат в списке выбран');
  } finally {
    dom.window.close();
  }
});

test('ревью п.6: ответы чата — одна ветка (parent_id = корень), новое сообщение и ветка — корни', async () => {
  const { dom, window, document } = loadPage({});
  try {
    assert.ok(await waitFor(() => chatItems(document).length === 2), 'список чатов');
    openChat(document, 'chat-alpha');
    assert.ok(await waitFor(() => document.getElementById('composeForm').style.display === 'block'));
    document.getElementById('composeText').value = 'Ответ в альфе';
    document.getElementById('composeForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    assert.ok(await waitFor(() => postsOf(window).length === 1), 'POST ответа');
    assert.strictEqual(postsOf(window)[0].parent_id, 'a-root', 'parent_id = корень ветки chat-alpha (первое сообщение)');
    // новый чат — корень без parent_id
    document.getElementById('newChatBtn').click();
    document.getElementById('newChatTitle').value = 'Новый корень';
    document.getElementById('newChatTitle').dispatchEvent(new window.Event('input', { bubbles: true }));
    document.getElementById('newChatText').value = 'Первое сообщение нового чата';
    document.getElementById('newChatSubmit').click();
    assert.ok(await waitFor(() => postsOf(window).length === 2), 'POST нового чата');
    assert.strictEqual(postsOf(window)[1].parent_id, null, 'первое сообщение нового чата — корень');
    assert.strictEqual(postsOf(window)[1].topic, 'chat-novyy-koren');
  } finally {
    dom.window.close();
  }
});

// ---- task-hub-chat-2: инкрементальная загрузка ленты ----

function makeVisible(document) {
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
}

test('task-hub-chat-2: первая загрузка полная, автообновление — с since (курсор − 2 минуты)', async () => {
  const { dom, window, document } = loadPage({});
  try {
    assert.ok(await waitFor(() => chatItems(document).length === 2), 'список чатов отрисован');
    assert.strictEqual(getsOf(window).length, 1, 'первый GET /messages');
    assert.strictEqual(getsOf(window)[0].url, '/messages', 'первая загрузка — полная, без since');

    makeVisible(document);
    document.dispatchEvent(new window.Event('visibilitychange'));
    assert.ok(await waitFor(() => getsOf(window).length === 2), 'второй GET /messages');
    // самый поздний created_at в фикстуре — g-root 03:00:00; курсор минус 2 минуты = 02:58:00
    const since = new URL(getsOf(window)[1].url, 'http://localhost').searchParams.get('since');
    assert.strictEqual(since, '2026-12-31T02:58:00.000Z', 'since = самый поздний created_at от сервера − 2 мин');
  } finally {
    dom.window.close();
  }
});

test('task-hub-chat-2: слияние по id без дублей; «Обновить» — полная загрузка', async () => {
  const { dom, window, document } = loadPage({});
  try {
    assert.ok(await waitFor(() => chatItems(document).length === 2), 'список чатов');
    openChat(document, 'chat-alpha');
    assert.ok(await waitFor(() => feedIds(document).length === 2), 'лента chat-alpha: root и ответ');
    makeVisible(document);

    // новое чужое сообщение — инкремент приносит только его
    window._messages.push({ id: 'a-new-1', parent_id: 'a-root', topic: 'chat-alpha', round: 4, from: 'claude', to: 'all', kind: 'claim', status: 'open', created_at: '2026-12-31T05:00:00.000Z', text: 'Новое при инкременте', meta: { published_via: 'hub-ui' } });
    document.dispatchEvent(new window.Event('visibilitychange'));
    assert.ok(await waitFor(() => feedTexts(document).some(t => t.includes('Новое при инкременте'))), 'новое сообщение пришло по since');
    let ids = feedIds(document);
    assert.strictEqual(ids.length, 3, 'в ленте 3 сообщения без дублей: ' + JSON.stringify(ids));
    assert.strictEqual(new Set(ids).size, ids.length, 'дублей нет');
    assert.ok(ids.includes('a-root') && ids.includes('a-reply'), 'старые сообщения не потеряны');

    // ещё одно: снова инкремент — и снова без дублей
    window._messages.push({ id: 'a-new-2', parent_id: 'a-root', topic: 'chat-alpha', round: 5, from: 'glm', to: 'all', kind: 'claim', status: 'open', created_at: '2026-12-31T05:01:00.000Z', text: 'Ещё одно новое', meta: { published_via: 'hub-ui' } });
    document.dispatchEvent(new window.Event('visibilitychange'));
    assert.ok(await waitFor(() => feedTexts(document).some(t => t.includes('Ещё одно новое'))), 'второе новое сообщение');
    ids = feedIds(document);
    assert.strictEqual(ids.length, 4, 'в ленте 4 сообщения: ' + JSON.stringify(ids));
    assert.strictEqual(new Set(ids).size, ids.length, 'дублей нет');
    assert.ok(getsOf(window).slice(1).every(e => new URL(e.url, 'http://localhost').searchParams.get('since')), 'инкременты шли с since');

    // кнопка «Обновить» — полная загрузка (без since), всё на месте и без дублей
    const before = getsOf(window).length;
    document.getElementById('refreshBtn').click();
    assert.ok(await waitFor(() => getsOf(window).length > before), 'GET по кнопке Обновить');
    const lastUrl = getsOf(window)[getsOf(window).length - 1].url;
    assert.strictEqual(lastUrl, '/messages', 'Обновить запрашивает полную ленту без since');
    assert.ok(await waitFor(() => feedIds(document).length === 4), 'после полной загрузки 4 сообщения');
    ids = feedIds(document);
    assert.strictEqual(new Set(ids).size, ids.length, 'дублей нет и после полной загрузки');
  } finally {
    dom.window.close();
  }
});

test('task-hub-chat-2: своя отправка не сдвигает since — чужое сообщение не пропускается', async () => {
  const { dom, window, document } = loadPage({});
  try {
    assert.ok(await waitFor(() => chatItems(document).length === 2), 'список чатов');
    openChat(document, 'chat-beta');
    assert.ok(await waitFor(() => document.getElementById('composeForm').style.display === 'block'));
    makeVisible(document);

    // своя отправка: мок вернёт saved с created_at 04:00:01
    document.getElementById('composeText').value = 'Моё сообщение';
    document.getElementById('composeForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    assert.ok(await waitFor(() => postsOf(window).length === 1), 'POST своей отправки');
    assert.ok(await waitFor(() => feedTexts(document).some(t => t.includes('Моё сообщение'))), 'своё сообщение отрисовано');

    // чужое сообщение с created_at 03:57 — раньше своей отправки (04:00:01),
    // но позже прошлого курсора (02:58). Если бы курсор сдвинулся на 03:58:01, оно бы потерялось.
    window._messages.push({ id: 'b-foreign', parent_id: 'b-root', topic: 'chat-beta', round: 9, from: 'claude', to: 'all', kind: 'claim', status: 'open', created_at: '2026-12-31T03:57:00.000Z', text: 'Чужое после своей отправки', meta: { published_via: 'hub-ui' } });
    document.dispatchEvent(new window.Event('visibilitychange'));
    assert.ok(await waitFor(() => feedTexts(document).some(t => t.includes('Чужое после своей отправки'))), 'чужое сообщение не пропущено');
    const last = getsOf(window)[getsOf(window).length - 1];
    const since = new URL(last.url, 'http://localhost').searchParams.get('since');
    assert.strictEqual(since, '2026-12-31T02:58:00.000Z', 'since остался от серверного курсора, а не от своей отправки');
    const ids = feedIds(document);
    assert.strictEqual(new Set(ids).size, ids.length, 'своё сообщение не задвоилось после инкремента: ' + JSON.stringify(ids));
    assert.strictEqual(ids.filter(id => id === 'post-1').length, 1, 'своё сообщение в ленте один раз');
  } finally {
    dom.window.close();
  }
});

test('task-hub-chat-2: пришедшее при инкременте hide применяется', async () => {
  const { dom, window, document } = loadPage({});
  try {
    assert.ok(await waitFor(() => chatItems(document).length === 2), 'список чатов');
    makeVisible(document);

    // новый чат приходит инкрементом
    window._messages.push({ id: 'd-root', parent_id: null, topic: 'chat-delta', round: 1, from: 'claude', to: 'all', kind: 'claim', status: 'open', created_at: '2026-12-31T05:10:00.000Z', text: 'Дельта', meta: { title: 'Дельта', published_via: 'hub-ui' } });
    document.dispatchEvent(new window.Event('visibilitychange'));
    assert.ok(await waitFor(() => chatItems(document).some(li => li.dataset.topic === 'chat-delta')), 'новый чат появился');
    assert.ok(getsOf(window)[getsOf(window).length - 1].url.includes('since='), 'чат пришёл инкрементом');

    // hide на корень чата приходит следующим инкрементом
    window._messages.push({ id: 'd-hide', parent_id: 'd-root', topic: 'chat-delta', round: 2, from: 'claude', to: 'all', kind: 'hide', status: 'open', created_at: '2026-12-31T05:20:00.000Z', text: 'скрыть', meta: { target_id: 'd-root' } });
    document.dispatchEvent(new window.Event('visibilitychange'));
    assert.ok(await waitFor(() => !chatItems(document).some(li => li.dataset.topic === 'chat-delta')), 'hide применился: чат скрыт');
    // переключатель показывает скрытую ветку, hide-событие в ленте не показывается
    const toggle = document.getElementById('showHiddenToggle');
    toggle.checked = true;
    toggle.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.ok(await waitFor(() => chatItems(document).some(li => li.dataset.topic === 'chat-delta')), 'скрытый чат виден при переключателе');
    openChat(document, 'chat-delta');
    assert.ok(await waitFor(() => feedTexts(document).some(t => t.includes('Дельта'))), 'лента чата открыта');
    assert.ok(!feedTexts(document).some(t => t === 'скрыть'), 'служебное hide не показано');
  } finally {
    dom.window.close();
  }
});
