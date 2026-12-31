// Чистые функции общего чата (hub-chat, этап 1). Без зависимостей.
// Используется и в браузере (window.EmbryoChat), и в node как обычный модуль.
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.EmbryoChat = factory();
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const CHAT_PREFIX = 'chat-';
  // slug по ограничению моста Copilot: ^[a-z0-9][a-z0-9-]*$
  const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
  // Служебные kind, которые в чате не показываются
  const SERVICE_KINDS = Object.freeze(['closure-proposal', 'closure', 'hide', 'unhide', 'reopen']);
  const SERVICE_SET = new Set(SERVICE_KINDS);

  // Транслитерация для slug из русского названия
  const TRANSLIT = {
    'а': 'a', 'б': 'b', 'в': 'v', 'г': 'g', 'д': 'd', 'е': 'e', 'ё': 'e', 'ж': 'zh', 'з': 'z',
    'и': 'i', 'й': 'y', 'к': 'k', 'л': 'l', 'м': 'm', 'н': 'n', 'о': 'o', 'п': 'p', 'р': 'r',
    'с': 's', 'т': 't', 'у': 'u', 'ф': 'f', 'х': 'h', 'ц': 'ts', 'ч': 'ch', 'ш': 'sh',
    'щ': 'sch', 'ъ': '', 'ы': 'y', 'ь': '', 'э': 'e', 'ю': 'yu', 'я': 'ya'
  };

  function isValidSlug(slug) {
    return typeof slug === 'string' && SLUG_RE.test(slug);
  }

  function chatTopicForSlug(slug) {
    return CHAT_PREFIX + slug;
  }

  // Тема является чатом, если начинается с chat- и остаток — допустимый slug
  function isChatTopic(topic) {
    if (typeof topic !== 'string' || !topic.startsWith(CHAT_PREFIX)) return false;
    return SLUG_RE.test(topic.slice(CHAT_PREFIX.length));
  }

  // Человекочитаемое название -> slug (может вернуть '', если ничего не осталось)
  function slugify(title) {
    const src = String(title == null ? '' : title).toLowerCase();
    let out = '';
    for (const ch of src) {
      if (/[a-z0-9]/.test(ch)) out += ch;
      else if (Object.prototype.hasOwnProperty.call(TRANSLIT, ch)) out += TRANSLIT[ch];
      else out += '-';
    }
    out = out.replace(/-+/g, '-').replace(/^-+|-+$/g, '');
    if (out.length > 48) out = out.slice(0, 48).replace(/-+$/g, '');
    return SLUG_RE.test(out) ? out : '';
  }

  // Уникальный slug среди существующих тем чатов: base, base-2, base-3...
  function uniqueSlug(base, existingTopics) {
    const taken = new Set((Array.isArray(existingTopics) ? existingTopics : []).map(t => String(t)));
    const b = SLUG_RE.test(String(base || '')) ? String(base) : 'chat';
    if (!taken.has(CHAT_PREFIX + b)) return b;
    for (let i = 2; i < 10000; i++) {
      const cand = b + '-' + i;
      if (SLUG_RE.test(cand) && !taken.has(CHAT_PREFIX + cand)) return cand;
    }
    return b + '-' + Date.now();
  }

  function isServiceKind(kind) {
    return SERVICE_SET.has(String(kind == null ? '' : kind).trim().toLowerCase());
  }

  // Корень ветки для сообщения (устойчиво к циклам и сиротам) — как в ui-actions.js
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

  // Множество корней, чья ветка скрыта (последнее по created_at событие hide/unhide
  // с meta.target_id = корень) — та же семантика, что EmbryoUiActions.isHidden.
  function hiddenRootIds(messages) {
    const events = (Array.isArray(messages) ? messages : [])
      .filter(m => m && (m.kind === 'hide' || m.kind === 'unhide') && m.meta && m.meta.target_id)
      .slice()
      .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
    const last = new Map();
    for (const ev of events) last.set(ev.meta.target_id, ev.kind);
    const hidden = new Set();
    for (const [target, kind] of last) {
      if (kind === 'hide') hidden.add(target);
    }
    return hidden;
  }

  function byTimeAsc(a, b) {
    const ta = new Date(a.created_at).getTime();
    const tb = new Date(b.created_at).getTime();
    if (ta !== tb) return ta - tb;
    return String(a.id).localeCompare(String(b.id));
  }

  // Сообщения чата по времени (ASC): только эта тема, без служебных kind,
  // скрытые ветки — только при showHidden.
  function chatMessages(messages, topic, opts) {
    const list = Array.isArray(messages) ? messages : [];
    const showHidden = !!(opts && opts.showHidden);
    const byId = new Map(list.map(m => [m.id, m]));
    const hiddenRoots = hiddenRootIds(list);
    return list
      .filter(m => m && m.topic === topic && !isServiceKind(m.kind))
      .filter(m => showHidden || !hiddenRoots.has(rootIdOf(m, byId)))
      .slice()
      .sort(byTimeAsc);
  }

  function titleOfTopic(messages, topic) {
    const list = (Array.isArray(messages) ? messages : [])
      .filter(m => m && m.topic === topic && m.meta && typeof m.meta.title === 'string' && m.meta.title.trim())
      .slice()
      .sort(byTimeAsc);
    return list.length ? list[0].meta.title.trim() : '';
  }

  // Список чатов: темы chat-*, у которых есть видимые сообщения; сортировка по
  // последнему сообщению (убыв.). title — meta.title самого раннего сообщения с title.
  function chatList(messages, opts) {
    const list = Array.isArray(messages) ? messages : [];
    const showHidden = !!(opts && opts.showHidden);
    const byId = new Map(list.map(m => [m.id, m]));
    const hiddenRoots = hiddenRootIds(list);
    const map = new Map();
    for (const m of list) {
      if (!m || !isChatTopic(m.topic) || isServiceKind(m.kind)) continue;
      const hidden = hiddenRoots.has(rootIdOf(m, byId));
      let entry = map.get(m.topic);
      if (!entry) {
        entry = { topic: m.topic, title: '', last_at: m.created_at, count: 0, hidden_count: 0 };
        map.set(m.topic, entry);
      }
      if (hidden) {
        entry.hidden_count++;
      } else {
        entry.count++;
        if (new Date(m.created_at) > new Date(entry.last_at)) entry.last_at = m.created_at;
      }
    }
    const out = [];
    for (const entry of map.values()) {
      if (!showHidden && entry.count === 0) continue;
      entry.title = titleOfTopic(list, entry.topic) || entry.topic;
      out.push(entry);
    }
    out.sort((a, b) => {
      const d = new Date(b.last_at) - new Date(a.last_at);
      return d !== 0 ? d : String(a.topic).localeCompare(String(b.topic));
    });
    return out;
  }

  // Корень ветки чата: чат — одна ветка, корень = корень самого раннего сообщения темы
  function chatRootId(messages, topic) {
    const list = (Array.isArray(messages) ? messages : [])
      .filter(m => m && m.topic === topic && !isServiceKind(m.kind))
      .slice()
      .sort(byTimeAsc);
    if (!list.length) return null;
    const byId = new Map(messages.map(m => [m.id, m]));
    return rootIdOf(list[0], byId);
  }

  // Время последнего видимого сообщения чата (для отметки прочитанного)
  function lastMessageAt(messages, topic) {
    const list = chatMessages(messages, topic, { showHidden: false });
    return list.length ? list[list.length - 1].created_at : null;
  }

  // Число новых сообщений (от других участников) после отметки seenIso.
  // Если отметки чата нет — сравниваем с базовой отметкой первого посещения
  // baselineIso: всё, что новее неё, в неоткрытом чате считается новым.
  // Нет ни отметки, ни базовой — 0.
  function unreadCount(messages, topic, seenIso, selfPassport, baselineIso) {
    const ref = seenIso || baselineIso;
    if (!ref) return 0;
    const seen = new Date(ref).getTime();
    if (!Number.isFinite(seen)) return 0;
    const list = chatMessages(messages, topic, { showHidden: false });
    let n = 0;
    for (const m of list) {
      if (selfPassport && m.from === selfPassport) continue;
      if (new Date(m.created_at).getTime() > seen) n++;
    }
    return n;
  }

  // Отмеченные в сообщении (meta.mentions), от кого ещё нет более позднего
  // сообщения в этом же чате.
  function unansweredMentions(messages, topic, message) {
    if (!message || !message.meta || !Array.isArray(message.meta.mentions)) return [];
    const list = (Array.isArray(messages) ? messages : [])
      .filter(m => m && m.topic === topic && !isServiceKind(m.kind));
    const t0 = new Date(message.created_at).getTime();
    const mentions = [];
    for (const p of message.meta.mentions) {
      if (typeof p === 'string' && p && !mentions.includes(p)) mentions.push(p);
    }
    return mentions.filter(p => !list.some(m => m.from === p && new Date(m.created_at).getTime() > t0));
  }

  // Тело POST /messages для сообщения чата (или первого сообщения нового чата)
  function buildMessagePayload(opts) {
    const o = opts || {};
    const meta = { published_via: 'hub-ui' };
    const mentions = [];
    if (Array.isArray(o.mentions)) {
      for (const raw of o.mentions) {
        const p = String(raw == null ? '' : raw).trim();
        if (p && !mentions.includes(p)) mentions.push(p);
      }
    }
    if (mentions.length) meta.mentions = mentions;
    if (o.title != null && String(o.title).trim()) meta.title = String(o.title).trim();
    if (o.forkedFrom) meta.forked_from = String(o.forkedFrom);
    return {
      kind: 'claim',
      parent_id: o.parentId ? String(o.parentId) : null,
      topic: String(o.topic || ''),
      to: 'all',
      text: String(o.text == null ? '' : o.text),
      meta
    };
  }

  // Самый поздний created_at из списка (строка как пришла) или '' — курсор для since
  function maxCreatedAt(messages) {
    let max = '';
    let maxT = -Infinity;
    for (const m of (Array.isArray(messages) ? messages : [])) {
      if (!m || typeof m.created_at !== 'string') continue;
      const t = new Date(m.created_at).getTime();
      if (!Number.isFinite(t) || t <= maxT) continue;
      maxT = t;
      max = m.created_at;
    }
    return max;
  }

  // Инкрементальная загрузка: слияние ленты по id без дублей (пришедшее
  // перекрывает старое), порядок по времени (ASC).
  function mergeMessages(existing, incoming) {
    const map = new Map();
    for (const m of (Array.isArray(existing) ? existing : [])) {
      if (m && m.id != null) map.set(m.id, m);
    }
    for (const m of (Array.isArray(incoming) ? incoming : [])) {
      if (m && m.id != null) map.set(m.id, m);
    }
    return Array.from(map.values()).sort(byTimeAsc);
  }

  // Участники для выбора адресатов: уникальные авторы из ленты + свой паспорт
  function knownParticipants(messages, selfPassport) {
    const set = new Set();
    for (const m of (Array.isArray(messages) ? messages : [])) {
      if (m && typeof m.from === 'string' && m.from) set.add(m.from);
    }
    if (typeof selfPassport === 'string' && selfPassport) set.add(selfPassport);
    return Array.from(set).sort();
  }

  return {
    CHAT_PREFIX,
    SLUG_RE,
    SERVICE_KINDS,
    isValidSlug,
    chatTopicForSlug,
    isChatTopic,
    slugify,
    uniqueSlug,
    isServiceKind,
    rootIdOf,
    hiddenRootIds,
    chatMessages,
    chatRootId,
    titleOfTopic,
    chatList,
    lastMessageAt,
    unreadCount,
    unansweredMentions,
    buildMessagePayload,
    maxCreatedAt,
    mergeMessages,
    knownParticipants
  };
}));
