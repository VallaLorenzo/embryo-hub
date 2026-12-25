'use strict';
// Статические проверки страницы хаба (ui-1): подключение /tree.js, запрос ?tree=1,
// отсутствие innerHTML в блоке отрисовки дерева (весь текст — через textContent).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

test('index.html includes /tree.js and requests /thread/:id?tree=1', () => {
  assert.ok(/<script src="\/tree\.js"><\/script>/.test(html), 'tree.js script tag is required');
  assert.ok(html.includes('?tree=1'), 'page must request the full subtree');
  assert.ok(html.includes('EmbryoTree'), 'page must use window.EmbryoTree');
});

test('index.html: tree rendering block does not use innerHTML (textContent only)', () => {
  const start = html.indexOf('async function renderTree(');
  const end = html.indexOf('function formatTime(');
  assert.ok(start > 0 && end > start, 'tree rendering block must exist');
  const block = html.slice(start, end);
  assert.ok(!block.includes('innerHTML'), 'tree rendering must not touch innerHTML');
  assert.ok(block.includes('textContent'), 'tree rendering must use textContent');
});

test('public/tree.js exports for node and browser without dependencies', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public', 'tree.js'), 'utf8');
  assert.ok(src.includes('module.exports'));
  assert.ok(src.includes('EmbryoTree'));
  assert.ok(!/require\(/.test(src), 'tree.js must not require() anything');
});
