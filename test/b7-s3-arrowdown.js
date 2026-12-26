// Child process for B7 S3: ArrowDown при всех disabled не зацикливается (B6)
// Запускается под spawnSync с таймаутом 8 с — при зацикливании процесс убьётся.
const { JSDOM } = require('jsdom');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

let html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const treeJs = fs.readFileSync(path.join(ROOT, 'public', 'tree.js'), 'utf8');
const uiActionsJs = fs.readFileSync(path.join(ROOT, 'public', 'ui-actions.js'), 'utf8');
html = html.replace('<script src="/tree.js"></script>', '<script>' + treeJs + '</script>');
html = html.replace('<script src="/ui-actions.js"></script>', '<script>' + uiActionsJs + '</script>');

const setupScript = `
  window.sessionStorage.setItem('embryo-hub-api-key', 'ak_readonly_test');
  window._fetchLog = [];
  window.fetch = async function(url, opts) {
    window._fetchLog.push({url: String(url), method: (opts || {}).method || 'GET'});
    const u = new URL(url, 'http://localhost');
    if (u.pathname === '/whoami') {
      const key = ((opts || {}).headers && (opts || {}).headers.Authorization) || '';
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
    return { ok: false, status: 404, json: async () => ({ error: 'Not found' }) };
  };
  window.alert = function(msg) {};
  var fetch = window.fetch;
  var alert = window.alert;
`;

html = html.replace('<body>', '<body><script>' + setupScript + '</script>', 1);

const dom = new JSDOM(html, { runScripts: 'dangerously', resources: 'usable', url: 'http://localhost/' });
const window = dom.window;
const document = window.document;

(async () => {
  // Ждём инициализации (событиями, а не busy-wait, чтобы microtasks выполнялись)
  await new Promise(resolve => setTimeout(resolve, 500));

  if (typeof window.onCtxMenuKey !== 'function') {
    console.error('FAIL: onCtxMenuKey не найден на странице');
    process.exit(1);
  }

  // Открываем контекстное меню ветки
  let threadBtn = document.querySelector('.thread-actions-btn');
  if (!threadBtn) {
    console.error('FAIL: кнопка действий ветки не найдена');
    process.exit(1);
  }
  threadBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));

  // Ждём открытия меню
  await new Promise(resolve => setTimeout(resolve, 200));

  // Нажимаем ArrowDown 100 раз — должен вернуться быстро, не зациклившись
  const start = Date.now();
  for (let i = 0; i < 100; i++) {
    window.onCtxMenuKey({ key: 'ArrowDown', preventDefault: () => {} });
  }
  const elapsed = Date.now() - start;
  console.log('S3: 100× ArrowDown при всех disabled за ' + elapsed + 'мс');

  if (elapsed >= 5000) {
    console.error('FAIL: ArrowDown зациклился (' + elapsed + 'мс)');
    process.exit(1);
  }

  process.exit(0);
})();
