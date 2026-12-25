// Чистые функции построения дерева ветки. Без зависимостей (никого не подключают).
// Используется и в браузере (window.EmbryoTree), и в node как обычный модуль.
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.EmbryoTree = factory();
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Сиблинги: новые сверху (соглашение страницы из коммита 9710918).
  function sortSiblings(list) {
    return list.slice().sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  }

  // buildTree(nodeMessage, subtreeMessages) -> { msg, children: [] }
  // subtreeMessages — плоский список потомков любой глубины (с parent_id).
  // Сироты (родителя нет в наборе) и циклы не роняют функцию: в дерево попадают
  // только сообщения, достижимые от nodeMessage; visited защищает от повторов.
  function buildTree(nodeMessage, subtreeMessages) {
    if (!nodeMessage || typeof nodeMessage !== 'object') return null;
    const list = Array.isArray(subtreeMessages) ? subtreeMessages : [];

    const byParent = new Map();
    for (const m of list) {
      if (!m || typeof m !== 'object' || typeof m.id !== 'string' || !m.id) continue;
      if (m.id === nodeMessage.id) continue;
      if (!m.parent_id) continue;
      if (!byParent.has(m.parent_id)) byParent.set(m.parent_id, []);
      byParent.get(m.parent_id).push(m);
    }

    const visited = new Set([nodeMessage.id]);
    function make(msg) {
      const node = { msg, children: [] };
      const kids = sortSiblings(byParent.get(msg.id) || []);
      for (const kid of kids) {
        if (visited.has(kid.id)) continue; // повтор id или цикл
        visited.add(kid.id);
        node.children.push(make(kid));
      }
      return node;
    }
    return make(nodeMessage);
  }

  // Число всех потомков узла (без самого узла).
  function countDescendants(node) {
    if (!node || !Array.isArray(node.children)) return 0;
    let total = 0;
    for (const child of node.children) {
      total += 1 + countDescendants(child);
    }
    return total;
  }

  return { buildTree, countDescendants, sortSiblings };
}));
