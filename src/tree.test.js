'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { buildTree, countDescendants } = require('../public/tree.js');

const m = (id, parent_id, created_at) => ({ id, parent_id, created_at, text: id });

// --- buildTree: пустой список ---

test('buildTree with empty subtree returns a leaf node', () => {
  const root = m('root', null, '2026-12-24T10:00:00Z');
  const tree = buildTree(root, []);
  assert.deepStrictEqual(tree, { msg: root, children: [] });
  assert.strictEqual(countDescendants(tree), 0);
});

test('buildTree tolerates non-array subtree and missing node', () => {
  const root = m('root', null, '2026-12-24T10:00:00Z');
  assert.deepStrictEqual(buildTree(root, null), { msg: root, children: [] });
  assert.deepStrictEqual(buildTree(root, undefined), { msg: root, children: [] });
  assert.strictEqual(buildTree(null, []), null);
});

// --- buildTree: глубина 6 ---

test('buildTree: depth 6 chain is nested fully', () => {
  const root = m('n1', null, '2026-12-24T10:00:00Z');
  const subtree = [
    m('n2', 'n1', '2026-12-24T10:01:00Z'),
    m('n3', 'n2', '2026-12-24T10:02:00Z'),
    m('n4', 'n3', '2026-12-24T10:03:00Z'),
    m('n5', 'n4', '2026-12-24T10:04:00Z'),
    m('n6', 'n5', '2026-12-24T10:05:00Z')
  ];
  const tree = buildTree(root, subtree);
  assert.strictEqual(countDescendants(tree), 5);
  let node = tree;
  const path = [node.msg.id];
  while (node.children.length > 0) {
    node = node.children[0];
    path.push(node.msg.id);
  }
  assert.deepStrictEqual(path, ['n1', 'n2', 'n3', 'n4', 'n5', 'n6']);
  assert.deepStrictEqual(node.children, []);
});

// --- buildTree: несколько сиблингов, новые сверху ---

test('buildTree: siblings are sorted newest first (page convention)', () => {
  const root = m('root', null, '2026-12-24T10:00:00Z');
  const subtree = [
    m('old', 'root', '2026-12-24T10:01:00Z'),
    m('new', 'root', '2026-12-24T10:03:00Z'),
    m('mid', 'root', '2026-12-24T10:02:00Z'),
    m('new-child-1', 'new', '2026-12-24T10:04:00Z'),
    m('new-child-2', 'new', '2026-12-24T10:05:00Z')
  ];
  const tree = buildTree(root, subtree);
  assert.deepStrictEqual(tree.children.map(c => c.msg.id), ['new', 'mid', 'old']);
  assert.deepStrictEqual(tree.children[0].children.map(c => c.msg.id), ['new-child-2', 'new-child-1']);
  assert.strictEqual(countDescendants(tree), 5);
});

// --- buildTree: сирота ---

test('buildTree: orphan (parent outside the set) is ignored, no crash', () => {
  const root = m('root', null, '2026-12-24T10:00:00Z');
  const subtree = [
    m('child', 'root', '2026-12-24T10:01:00Z'),
    m('orphan', 'unknown-parent', '2026-12-24T10:02:00Z'),
    m('orphan-child', 'orphan', '2026-12-24T10:03:00Z')
  ];
  const tree = buildTree(root, subtree);
  assert.deepStrictEqual(tree.children.map(c => c.msg.id), ['child']);
  assert.strictEqual(countDescendants(tree), 1);
});

// --- buildTree: цикл ---

test('buildTree: cycle in data does not hang and is not rendered', () => {
  const root = m('root', null, '2026-12-24T10:00:00Z');
  const subtree = [
    m('a', 'b', '2026-12-24T10:01:00Z'),
    m('b', 'a', '2026-12-24T10:02:00Z'),
    m('child', 'root', '2026-12-24T10:03:00Z'),
    m('self', 'self', '2026-12-24T10:04:00Z')
  ];
  const tree = buildTree(root, subtree);
  assert.deepStrictEqual(tree.children.map(c => c.msg.id), ['child']);
  assert.strictEqual(countDescendants(tree), 1);
});

test('buildTree: duplicate ids and a node pointing to itself are ignored', () => {
  const root = m('root', null, '2026-12-24T10:00:00Z');
  const subtree = [
    m('child', 'root', '2026-12-24T10:01:00Z'),
    m('child', 'root', '2026-12-24T10:02:00Z'),
    m('root', 'root', '2026-12-24T10:03:00Z')
  ];
  const tree = buildTree(root, subtree);
  assert.deepStrictEqual(tree.children.map(c => c.msg.id), ['child']);
  assert.strictEqual(countDescendants(tree), 1);
});
