#!/usr/bin/env node
'use strict';
// UI-1: демо-ветка глубины 6 для ручной проверки страницы хаба без реальной БД.
// Запускает src/server.js с in-memory заглушкой pg (src/test-support/stub-pg.js),
// засевает ветку через HTTP API и печатает ссылку для браузера.
//
//   node scripts/demo-tree.js           # поднимает сервер и ждёт (Ctrl+C — стоп)
//   node scripts/demo-tree.js --once    # засеять, напечатать и выйти (для проверки)
//
// Ожидаемо в браузере: в сайдбаре ветка «demo-tree» с пометкой «8 сообщ.»;
// после клика видно всё дерево глубины 6:
//   demo-root → demo-a → (demo-b2, demo-b) → demo-c → (demo-d2, demo-d) → demo-e.

const { spawn } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DEMO_KEY = 'ak_demo.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ONCE = process.argv.includes('--once');

function portIsFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}

async function pickPort(start) {
  for (let p = start; p < start + 20; p++) {
    if (await portIsFree(p)) return p;
  }
  throw new Error('no free port found');
}

const LONG_TEXT = 'demo-c: длинный текст для проверки обрезки (по умолчанию видно ~400 символов и кнопку «Показать полностью»). ' +
  'Слово '.repeat(90) + 'КОНЕЦ-ДЛИННОГО-ТЕКСТА.';

// Порядок вставки = порядок created_at: сиблинги, вставленные позже, показываются выше (новые сверху).
const DEMO_MESSAGES = [
  { id: 'demo-root', parent_id: null, round: 1, kind: 'prompt', text: 'demo-root: корень демо-ветки (глубина 6). Выберите её в сайдбаре слева.' },
  { id: 'demo-a', parent_id: 'demo-root', round: 2, kind: 'claim', text: 'demo-a: второй уровень.' },
  { id: 'demo-b', parent_id: 'demo-a', round: 2, kind: 'critique', text: 'demo-b: третий уровень; у этого узла есть meta — в карточке она свёрнута по умолчанию.',
    meta: { role: 'demo', note: 'нажмите «meta (2)», чтобы раскрыть', nested: { level: 3 } } },
  { id: 'demo-b2', parent_id: 'demo-a', round: 2, kind: 'claim', text: 'demo-b2: сиблинг demo-b (вставлен позже, поэтому должен быть выше него).' },
  { id: 'demo-c', parent_id: 'demo-b', round: 3, kind: 'claim', text: LONG_TEXT },
  { id: 'demo-d', parent_id: 'demo-c', round: 3, kind: 'claim', text: 'demo-d: пятый уровень.' },
  { id: 'demo-d2', parent_id: 'demo-c', round: 3, kind: 'claim', text: 'demo-d2: сиблинг demo-d (вставлен позже, поэтому выше него).' },
  { id: 'demo-e', parent_id: 'demo-d', round: 4, kind: 'synthesis', text: 'demo-e: шестой уровень, лист (потомков нет).' }
];

async function main() {
  const port = await pickPort(Number(process.env.DEMO_PORT) || 3100);
  const child = spawn(process.execPath, [
    '--require', path.join(ROOT, 'src/test-support/stub-pg.js'),
    path.join(ROOT, 'src/server.js')
  ], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, PORT: String(port), AUTH_KEYS: JSON.stringify([{ id: 'demo', passport: 'demo', aliases: [], key: DEMO_KEY, scopes: ['read', 'write'], expires_at: null }]), NODE_ENV: 'development', DOTENV_CONFIG_QUIET: 'true' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += d; if (ONCE) process.stderr.write(d); });
  const deadline = Date.now() + 8000;
  while (!/listening/.test(out) && Date.now() < deadline && child.exitCode === null) {
    await new Promise(r => setTimeout(r, 50));
  }
  if (!/listening/.test(out)) {
    console.error('Сервер не стартовал:\n' + out);
    child.kill();
    process.exit(1);
  }

  const api = async (method, url, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + DEMO_KEY },
      body: body ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${url} -> ${res.status} ${text}`);
    return text ? JSON.parse(text) : null;
  };

  for (const m of DEMO_MESSAGES) {
    await api('POST', '/messages', {
      id: m.id, parent_id: m.parent_id, topic: 'demo-tree', round: m.round, kind: m.kind,
      from: 'coordinator', to: 'all', text: m.text, ...(m.meta ? { meta: m.meta } : {})
    });
  }

  // самопроверка API: без ?tree=1 видно только прямых потомков, с ?tree=1 — всё поддерево
  const plain = await api('GET', '/thread/demo-root');
  const tree = await api('GET', '/thread/demo-root?tree=1');
  const subIds = (tree.subtree || []).map(m => m.id);

  console.log('Демо-ветка засеяна (in-memory stub-pg, реальная БД не используется).');
  console.log(`  сервер:   http://127.0.0.1:${port}`);
  console.log(`  страница: http://127.0.0.1:${port}/#key=${DEMO_KEY}`);
  console.log(`  API:      GET /thread/demo-root?tree=1 (заголовок Authorization: Bearer ${DEMO_KEY})`);
  console.log('');
  console.log(`Проверка API: replies без ?tree=1 = ${JSON.stringify(plain.replies.map(m => m.id))}; subtree с ?tree=1 = ${JSON.stringify(subIds)}`);
  console.log('');
  console.log('Что должно быть видно в браузере:');
  console.log('  - в сайдбаре ветка «demo-tree» с пометкой «8 сообщ.»;');
  console.log('  - после клика — всё дерево глубины 6: demo-root → demo-a → (demo-b2, demo-b) → demo-c → (demo-d2, demo-d) → demo-e;');
  console.log('  - у demo-c текст обрезан (~400 символов) и есть кнопка «Показать полностью»;');
  console.log('  - у demo-b в карточке свёрнутый блок «meta (2)»;');
  console.log('  - у узлов с потомками — кнопка ▾/▸ и счётчик потомков;');
  console.log('  - над деревом кнопки «Свернуть всё» / «Развернуть всё»;');
  console.log('  - выбранный узел подсвечен синей рамкой.');

  if (ONCE) {
    child.kill();
    return;
  }
  console.log('');
  console.log('Ctrl+C — остановить сервер.');
  const stop = () => { try { child.kill(); } catch {} process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  child.on('exit', () => process.exit(0));
}

main().catch(err => { console.error(err); process.exit(1); });
