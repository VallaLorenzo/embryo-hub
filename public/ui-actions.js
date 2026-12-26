// Чистые функции для контекстного меню действий над ветками и темами (ui-2, этап A).
// Без зависимостей от DOM — можно тестировать из Node.js.
// Подключается в браузере как window.EmbryoUiActions (аналогично tree.js).
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.EmbryoUiActions = factory();
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Статусы веток
  const STATUS_OPEN = 'open';
  const STATUS_CLOSURE_PENDING = 'closure-pending';
  const STATUS_CLOSED = 'closed';
  const STATUS_CLOSED_DISPUTED = 'closed-disputed';

  // Кinds, запрещённые в меню (привилегированные + server-only события)
  const FORBIDDEN_KINDS = new Set([
    'canon-accepted', 'passport-register', 'handoff-accept', 'key-issued', 'key-revoked',
    'invite-issued', 'invite-redeemed', 'onboarding-request', 'onboarding-approved'
  ]);

  // Корень ветки для сообщения (устойчиво к циклам и сиротам)
  function rootIdOf(msg, byId) {
    let cur = msg;
    const seen = new Set();
    while (cur && cur.parent_id && !seen.has(cur.id)) {
      seen.add(cur.id);
      const parent = byId.get(cur.parent_id);
      if (!parent) break;
      cur = parent;
    }
    return cur ? cur.id : null;
  }

  // Вычисление статуса ветки по списку её сообщений
  function computeThreadStatus(messages) {
    const msgs = Array.isArray(messages) ? messages.slice() : [];
    msgs.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
    let status = STATUS_OPEN;
    let closedReached = false;
    for (const msg of msgs) {
      const kind = msg.kind;
      if (kind === 'closure-proposal' && status === STATUS_OPEN) {
        status = STATUS_CLOSURE_PENDING;
      } else if (kind === 'closure' && status === STATUS_CLOSURE_PENDING) {
        status = STATUS_CLOSED;
        closedReached = true;
      } else if (kind === 'critique' && status === STATUS_CLOSED) {
        status = STATUS_CLOSED_DISPUTED;
      } else if (kind === 'reopen' && (status === STATUS_CLOSED || status === STATUS_CLOSED_DISPUTED)) {
        status = STATUS_OPEN;
        closedReached = false;
      }
    }
    return { thread_status: status, closedAt: closedReached ? msgs[msgs.length - 1].created_at : null };
  }

// Статус ветки по её корневому id среди всех сообщений
function threadStatusOf(messages, rootId) {
  const ids = new Set(messages.map(m => m.id));
  if (!ids.has(rootId)) return null;
  const byId = new Map();
  for (const m of messages) byId.set(m.id, m);
  const branch = messages.filter(m => rootIdOf(m, byId) === rootId);
  return computeThreadStatus(branch).thread_status;
}

  // Корневые сообщения (ветки) по теме
  function getRootsByTopic(messages, topic) {
    return messages.filter(m => !m.parent_id && m.topic === topic);
  }

  // Доступные действия для ветки (чистая функция)
  function availableActionsForThread(messages, rootId, hasWrite) {
    const actions = [];
    const status = threadStatusOf(messages, rootId);
    if (hasWrite) {
      if (status === STATUS_OPEN || status === STATUS_CLOSURE_PENDING) {
        actions.push({ id: 'closeThread', label: 'Закрыть ветку', status });
      }
      if (status === STATUS_CLOSED || status === STATUS_CLOSED_DISPUTED) {
        actions.push({ id: 'reopenThread', label: 'Открыть ветку заново', status });
      }
    }
    return actions;
  }

  // Доступные действия для темы (чистая функция)
  function availableActionsForTopic(messages, topic, hasWrite) {
    const actions = [];
    const roots = getRootsByTopic(messages, topic);
    if (hasWrite) {
      const hasOpen = roots.some(r => threadStatusOf(messages, r.id) === STATUS_OPEN);
      if (hasOpen) actions.push({ id: 'closeTopic', label: 'Закрыть все открытые ветки темы' });
      const hasClosed = roots.some(r => {
        const s = threadStatusOf(messages, r.id);
        return s === STATUS_CLOSED || s === STATUS_CLOSED_DISPUTED;
      });
      if (hasClosed) actions.push({ id: 'reopenTopic', label: 'Открыть все закрытые ветки темы' });
    }
    return actions;
  }

  // Шаги для закрытия ветки в зависимости от текущего статуса
  function closeStepsForStatus(status) {
    if (status === STATUS_OPEN) return ['closure-proposal', 'closure'];
    if (status === STATUS_CLOSURE_PENDING) return ['closure'];
    return [];
  }

  // Текст сообщения по умолчанию для действия закрытия
  function defaultCloseText(reason) {
    return reason ? reason : 'Закрыто через интерфейс';
  }

  // Текст сообщения по умолчанию для действия открытия (reopen)
  function defaultReopenText(reason) {
    return reason ? reason : 'Открыто через интерфейс';
  }

  return {
    STATUS_OPEN,
    STATUS_CLOSURE_PENDING,
    STATUS_CLOSED,
    STATUS_CLOSED_DISPUTED,
    FORBIDDEN_KINDS,
    rootIdOf,
    computeThreadStatus,
    threadStatusOf,
    getRootsByTopic,
    availableActionsForThread,
    availableActionsForTopic,
    closeStepsForStatus,
    defaultCloseText,
    defaultReopenText
  };
}));
