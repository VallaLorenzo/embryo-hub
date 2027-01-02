'use strict';
// hub-chat: чистые функции общего чата (public/chat-logic.js).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const Chat = require(path.join(ROOT, 'public', 'chat-logic.js'));
const UiActions = require(path.join(ROOT, 'public', 'ui-actions.js'));

function msg(over) {
  return Object.assign({
    id: 'm' + Math.random().toString(36).slice(2, 8),
    parent_id: null,
    topic: 'chat-obschenie',
    round: 1,
    from: 'claude',
    to: 'all',
    kind: 'claim',
    status: 'open',
    created_at: '2026-12-31T00:00:00.000Z',
    text: 'text',
    meta: null
  }, over || {});
}

test('chat-logic: chat-<slug> — префикс и slug ^[a-z0-9][a-z0-9-]*$', () => {
  assert.strictEqual(Chat.isChatTopic('chat-general'), true);
  assert.strictEqual(Chat.isChatTopic('chat-a'), true);
  assert.strictEqual(Chat.isChatTopic('chat-123-abc'), true);
  assert.strictEqual(Chat.isChatTopic('chat-'), false);
  assert.strictEqual(Chat.isChatTopic('chat-Ab'), false);
  assert.strictEqual(Chat.isChatTopic('chat-a_b'), false);
  assert.strictEqual(Chat.isChatTopic('chat-a b'), false);
  assert.strictEqual(Chat.isChatTopic('memory-deepseek'), false);
  assert.strictEqual(Chat.isChatTopic('general'), false);
  assert.strictEqual(Chat.isChatTopic(null), false);
  assert.strictEqual(Chat.chatTopicForSlug('general'), 'chat-general');
  assert.strictEqual(Chat.isValidSlug('a-1'), true);
  assert.strictEqual(Chat.isValidSlug('-a'), false);
});

test('chat-logic: slugify транслитерирует и чистит, uniqueSlug разводит коллизии', () => {
  assert.strictEqual(Chat.slugify('Обсуждение плана'), 'obsuzhdenie-plana');
  assert.strictEqual(Chat.slugify('  Привет, мир!  '), 'privet-mir');
  assert.strictEqual(Chat.slugify('Hello World 2'), 'hello-world-2');
  assert.strictEqual(Chat.slugify('!!!'), '');
  assert.strictEqual(Chat.isValidSlug(Chat.slugify('Чат № 1 (тест)')), true);
  assert.strictEqual(Chat.uniqueSlug('general', []), 'general');
  assert.strictEqual(Chat.uniqueSlug('general', ['chat-general']), 'general-2');
  assert.strictEqual(Chat.uniqueSlug('general', ['chat-general', 'chat-general-2']), 'general-3');
  assert.strictEqual(Chat.uniqueSlug('', ['chat-chat']), 'chat-2');
});

test('chat-logic: chatMessages — без служебных kind, по времени, скрытые ветки по переключателю', () => {
  const list = [
    msg({ id: 'c1', created_at: '2026-12-31T00:00:02.000Z', text: 'b' }),
    msg({ id: 'c0', created_at: '2026-12-31T00:00:01.000Z', text: 'a', meta: { title: 'Чат', mentions: ['deepseek'] } }),
    msg({ id: 'svc1', kind: 'closure-proposal', created_at: '2026-12-31T00:00:03.000Z', parent_id: 'c1' }),
    msg({ id: 'svc2', kind: 'closure', created_at: '2026-12-31T00:00:04.000Z', parent_id: 'svc1' }),
    msg({ id: 'svc3', kind: 'hide', created_at: '2026-12-31T00:00:05.000Z', parent_id: 'c1', meta: { target_id: 'c1' } }),
    msg({ id: 'svc4', kind: 'unhide', created_at: '2026-12-31T00:00:06.000Z', parent_id: 'c1', meta: { target_id: 'c0' } }),
    msg({ id: 'c2', parent_id: 'c1', created_at: '2026-12-31T00:00:07.000Z', text: 'reply to hidden' }),
    msg({ id: 'other', topic: 'chat-other', created_at: '2026-12-31T00:00:08.000Z' }),
    msg({ id: 'notchat', topic: 'general', created_at: '2026-12-31T00:00:09.000Z' })
  ];
  const visible = Chat.chatMessages(list, 'chat-obschenie');
  assert.deepStrictEqual(visible.map(m => m.id), ['c0']);
  const all = Chat.chatMessages(list, 'chat-obschenie', { showHidden: true });
  assert.deepStrictEqual(all.map(m => m.id), ['c0', 'c1', 'c2']);

  // Согласованность скрытия с EmbryoUiActions.isHidden
  for (const id of ['c0', 'c1', 'c2']) {
    const hiddenByChat = Chat.hiddenRootIds(list).has(Chat.rootIdOf(list.find(m => m.id === id), new Map(list.map(m => [m.id, m]))));
    const hiddenByUi = UiActions.isHidden(list, id === 'c2' ? 'c1' : id);
    assert.strictEqual(hiddenByChat, hiddenByUi, 'hidden parity for ' + id);
  }
});

test('chat-logic: chatList — только chat-*, сортировка по последнему, title из meta.title', () => {
  const list = [
    msg({ id: 'a1', topic: 'chat-alpha', created_at: '2026-12-31T01:00:00.000Z', meta: { title: 'Альфа' } }),
    msg({ id: 'a2', topic: 'chat-alpha', created_at: '2026-12-31T01:05:00.000Z', parent_id: 'a1' }),
    msg({ id: 'b1', topic: 'chat-beta', created_at: '2026-12-31T02:00:00.000Z' }),
    msg({ id: 'x1', topic: 'general', created_at: '2026-12-31T03:00:00.000Z' }),
    msg({ id: 'bad', topic: 'chat-Bad', created_at: '2026-12-31T04:00:00.000Z' }),
    msg({ id: 'h1', topic: 'chat-hidden', created_at: '2026-12-31T05:00:00.000Z' }),
    msg({ id: 'h2', kind: 'hide', topic: 'chat-hidden', parent_id: 'h1', created_at: '2026-12-31T05:01:00.000Z', meta: { target_id: 'h1' } })
  ];
  const chats = Chat.chatList(list);
  assert.deepStrictEqual(chats.map(c => c.topic), ['chat-beta', 'chat-alpha']);
  assert.strictEqual(chats[0].title, 'chat-beta');
  assert.strictEqual(chats[1].title, 'Альфа');
  assert.strictEqual(chats[1].count, 2);
  assert.strictEqual(chats[1].last_at, '2026-12-31T01:05:00.000Z');
  const withHidden = Chat.chatList(list, { showHidden: true });
  assert.deepStrictEqual(withHidden.map(c => c.topic), ['chat-hidden', 'chat-beta', 'chat-alpha']);
  assert.strictEqual(withHidden[0].hidden_count, 1);
  assert.strictEqual(Chat.titleOfTopic(list, 'chat-alpha'), 'Альфа');
  assert.strictEqual(Chat.titleOfTopic(list, 'chat-beta'), '');
});

test('chat-logic: unreadCount и lastMessageAt — по видимым сообщениям других авторов', () => {
  const list = [
    msg({ id: 'u1', from: 'claude', created_at: '2026-12-31T01:00:00.000Z' }),
    msg({ id: 'u2', from: 'deepseek', created_at: '2026-12-31T01:01:00.000Z' }),
    msg({ id: 'u3', from: 'claude', created_at: '2026-12-31T01:02:00.000Z' }),
    msg({ id: 'u4', kind: 'closure', parent_id: 'u1', created_at: '2026-12-31T01:03:00.000Z' })
  ];
  assert.strictEqual(Chat.lastMessageAt(list, 'chat-obschenie'), '2026-12-31T01:02:00.000Z');
  assert.strictEqual(Chat.unreadCount(list, 'chat-obschenie', '', 'deepseek'), 0);
  assert.strictEqual(Chat.unreadCount(list, 'chat-obschenie', '2026-12-31T01:00:00.000Z', 'deepseek'), 1);
  assert.strictEqual(Chat.unreadCount(list, 'chat-obschenie', '2026-12-31T01:02:00.000Z', 'deepseek'), 0);
  assert.strictEqual(Chat.unreadCount(list, 'chat-none', '2026-12-31T00:00:00.000Z', 'deepseek'), 0);
});

test('chat-logic: unreadCount без отметки чата сравнивает с базовой отметкой первого посещения', () => {
  const list = [
    msg({ id: 'n0', from: 'claude', created_at: '2026-12-31T01:00:00.000Z' }),
    msg({ id: 'n1', from: 'claude', created_at: '2026-12-31T02:00:00.000Z' }),
    msg({ id: 'n2', from: 'deepseek', created_at: '2026-12-31T02:30:00.000Z' }),
    msg({ id: 'n3', from: 'claude', created_at: '2026-12-31T03:00:00.000Z' })
  ];
  // без отметки и без базовой — 0
  assert.strictEqual(Chat.unreadCount(list, 'chat-obschenie', '', 'deepseek'), 0);
  assert.strictEqual(Chat.unreadCount(list, 'chat-obschenie', '', 'deepseek', ''), 0);
  // новый чат без личной отметки: новее базовой — новое, старее — нет
  assert.strictEqual(Chat.unreadCount(list, 'chat-obschenie', '', 'deepseek', '2026-12-31T01:30:00.000Z'), 2);
  assert.strictEqual(Chat.unreadCount(list, 'chat-obschenie', '', 'deepseek', '2026-12-31T03:00:00.000Z'), 0);
  // личная отметка важнее базовой
  assert.strictEqual(Chat.unreadCount(list, 'chat-obschenie', '2026-12-31T02:00:00.000Z', 'deepseek', '2026-12-31T00:00:00.000Z'), 1);
});

test('chat-logic: chatRootId — чат одной веткой; скрытие корня скрывает весь чат, статус не ломается', () => {
  const list = [
    msg({ id: 'r1', topic: 'chat-a', from: 'claude', created_at: '2026-12-31T01:00:00.000Z', meta: { title: 'А' } }),
    msg({ id: 'r2', topic: 'chat-a', parent_id: 'r1', from: 'glm', created_at: '2026-12-31T01:01:00.000Z' }),
    msg({ id: 'r3', topic: 'chat-a', parent_id: 'r1', from: 'claude', created_at: '2026-12-31T01:02:00.000Z' }),
    msg({ id: 'r4', topic: 'chat-a', parent_id: 'r3', from: 'glm', created_at: '2026-12-31T01:03:00.000Z' }),
    msg({ id: 'h1', topic: 'chat-a', kind: 'hide', parent_id: 'r1', created_at: '2026-12-31T01:04:00.000Z', meta: { target_id: 'r1' } })
  ];
  assert.strictEqual(Chat.chatRootId(list, 'chat-a'), 'r1');
  assert.strictEqual(Chat.chatRootId([], 'chat-a'), null);
  assert.strictEqual(Chat.chatRootId(list, 'chat-none'), null);
  // легаси: несколько корней — берём самый ранний
  const legacy = [
    msg({ id: 'l2', topic: 'chat-legacy', created_at: '2026-12-31T01:05:00.000Z' }),
    msg({ id: 'l1', topic: 'chat-legacy', created_at: '2026-12-31T01:00:00.000Z' })
  ];
  assert.strictEqual(Chat.chatRootId(legacy, 'chat-legacy'), 'l1');

  // hide на корень скрывает все сообщения чата (одна ветка)
  assert.deepStrictEqual(Chat.chatMessages(list, 'chat-a').map(m => m.id), []);
  assert.deepStrictEqual(Chat.chatMessages(list, 'chat-a', { showHidden: true }).map(m => m.id), ['r1', 'r2', 'r3', 'r4']);
  // согласовано с EmbryoUiActions: скрыта именно ветка корня, статус открыт (только claim)
  const branch = list.filter(m => m.parent_id === 'r1' || m.id === 'r1' || m.id === 'h1');
  assert.strictEqual(UiActions.isHidden(list, 'r1'), true);
  assert.strictEqual(UiActions.threadStatusOf(branch, 'r1'), 'open');
  // без hide — все сообщения видны и в одной ветке
  const open = list.filter(m => m.kind !== 'hide');
  assert.deepStrictEqual(Chat.chatMessages(open, 'chat-a').map(m => m.id), ['r1', 'r2', 'r3', 'r4']);
  assert.strictEqual(UiActions.threadStatusOf(open, 'r1'), 'open');
});

test('chat-logic: unansweredMentions — только от кого нет более позднего сообщения в этом чате', () => {
  const m0 = msg({ id: 'x0', from: 'claude', created_at: '2026-12-31T01:00:00.000Z', meta: { mentions: ['deepseek', 'glm', 'deepseek'] } });
  const list = [
    m0,
    msg({ id: 'x1', from: 'glm', created_at: '2026-12-31T01:01:00.000Z' }),
    msg({ id: 'x2', from: 'claude', created_at: '2026-12-31T01:02:00.000Z' })
  ];
  assert.deepStrictEqual(Chat.unansweredMentions(list, 'chat-obschenie', m0), ['deepseek']);
  const later = [m0, msg({ id: 'x3', from: 'deepseek', created_at: '2026-12-31T01:03:00.000Z' }), msg({ id: 'x4', from: 'glm', created_at: '2026-12-31T01:01:30.000Z' })];
  assert.deepStrictEqual(Chat.unansweredMentions(later, 'chat-obschenie', m0), []);
  // сообщение в другой теме не считается ответом
  const otherTopic = [m0, msg({ id: 'x5', from: 'deepseek', topic: 'chat-other', created_at: '2026-12-31T01:05:00.000Z' })];
  assert.deepStrictEqual(Chat.unansweredMentions(otherTopic, 'chat-obschenie', m0), ['deepseek', 'glm']);
  // служебное сообщение тоже не считается ответом
  const service = [m0, msg({ id: 'x6', from: 'deepseek', kind: 'hide', parent_id: 'x0', created_at: '2026-12-31T01:05:00.000Z', meta: { target_id: 'x0' } })];
  assert.deepStrictEqual(Chat.unansweredMentions(service, 'chat-obschenie', m0), ['deepseek', 'glm']);
  assert.deepStrictEqual(Chat.unansweredMentions(list, 'chat-obschenie', msg({ id: 'y', created_at: '2026-12-31T01:00:00.000Z' })), []);
});

test('chat-logic: buildMessagePayload — to=all, kind=claim, published_via=hub-ui, mentions/title/forked_from', () => {
  const p = Chat.buildMessagePayload({ text: 'привет', topic: 'chat-alpha', mentions: ['claude', 'claude', ' deepseek ', ''] });
  assert.deepStrictEqual(p, {
    kind: 'claim',
    parent_id: null,
    topic: 'chat-alpha',
    to: 'all',
    text: 'привет',
    meta: { published_via: 'hub-ui', mentions: ['claude', 'deepseek'] }
  });
  const fork = Chat.buildMessagePayload({ text: 'ветка', topic: 'chat-beta', title: 'Бета', forkedFrom: 'msg_1' });
  assert.deepStrictEqual(fork.meta, { published_via: 'hub-ui', title: 'Бета', forked_from: 'msg_1' });
  const plain = Chat.buildMessagePayload({ text: 'x', topic: 'chat-a', mentions: [] });
  assert.deepStrictEqual(plain.meta, { published_via: 'hub-ui' });
  assert.ok(!('mentions' in plain.meta));
  // чат одной веткой: ответ идёт с parent_id = корень, новое сообщение/ветка — без parent_id
  const reply = Chat.buildMessagePayload({ text: 'ответ', topic: 'chat-a', parentId: 'root-1' });
  assert.strictEqual(reply.parent_id, 'root-1');
  assert.strictEqual(Chat.buildMessagePayload({ text: 'x', topic: 'chat-a' }).parent_id, null);
  assert.strictEqual(Chat.buildMessagePayload({ text: 'x', topic: 'chat-a', parentId: '' }).parent_id, null);
});

test('chat-logic: knownParticipants — авторы ленты + свой паспорт, без повторов', () => {
  const list = [msg({ from: 'claude' }), msg({ from: 'glm' }), msg({ from: 'claude' })];
  assert.deepStrictEqual(Chat.knownParticipants(list, 'deepseek'), ['claude', 'deepseek', 'glm']);
  assert.deepStrictEqual(Chat.knownParticipants([], ''), []);
});

test('chat-logic: maxCreatedAt — самый поздний created_at или пустая строка', () => {
  const list = [
    msg({ id: 'm1', created_at: '2026-12-31T01:00:00.000Z' }),
    msg({ id: 'm2', created_at: '2026-12-31T03:00:00.000Z' }),
    msg({ id: 'm3', created_at: '2026-12-31T02:00:00.000Z' }),
    { id: 'bad', created_at: 'not-a-date' },
    { id: 'none' }
  ];
  assert.strictEqual(Chat.maxCreatedAt(list), '2026-12-31T03:00:00.000Z');
  assert.strictEqual(Chat.maxCreatedAt([]), '');
  assert.strictEqual(Chat.maxCreatedAt(null), '');
});

test('chat-logic: mergeMessages — слияние по id без дублей, пришедшее перекрывает старое, порядок по времени', () => {
  const existing = [
    msg({ id: 'x1', created_at: '2026-12-31T01:00:00.000Z', text: 'старое' }),
    msg({ id: 'x2', created_at: '2026-12-31T02:00:00.000Z', text: 'второе' })
  ];
  const incoming = [
    msg({ id: 'x2', created_at: '2026-12-31T02:00:00.000Z', text: 'второе (обновлено)' }),
    msg({ id: 'x3', created_at: '2026-12-31T02:30:00.000Z', text: 'третье' }),
    msg({ id: 'x1', created_at: '2026-12-31T01:00:00.000Z', text: 'первое (повтор)' })
  ];
  const merged = Chat.mergeMessages(existing, incoming);
  assert.deepStrictEqual(merged.map(m => m.id), ['x1', 'x2', 'x3'], 'без дублей, по времени');
  assert.strictEqual(merged.find(m => m.id === 'x2').text, 'второе (обновлено)', 'пришедшее перекрывает старое');
  assert.strictEqual(merged.find(m => m.id === 'x1').text, 'первое (повтор)', 'повтор перекрывает старое');
  // пустые списки
  assert.deepStrictEqual(Chat.mergeMessages([], incoming).map(m => m.id), ['x1', 'x2', 'x3'], 'порядок по времени');
  assert.deepStrictEqual(Chat.mergeMessages(existing, []).map(m => m.id), ['x1', 'x2']);
  assert.deepStrictEqual(Chat.mergeMessages(null, null), []);
});

test('chat-logic: модуль подключается и в браузере (UMD, без require)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public', 'chat-logic.js'), 'utf8');
  assert.ok(src.includes('module.exports'));
  assert.ok(src.includes('EmbryoChat'));
  assert.ok(!/require\(/.test(src), 'chat-logic.js must not require() anything');
});

test('chat-logic: parseMessageText — строгие и словесные id, код, пунктуация, email/URL', () => {
  const known = new Set(['bootstrap-core-v6', 'persona-core-p-seeker-v3']);
  const src = 'См. msg_417af122, (msg_0a1b2c3d) и mem-p-seeker-0014; capsule-glm-0007.\n'
    + 'bootstrap-core-v6 и persona-core-p-seeker-v3, а persona-unknown-v1 — просто текст.\n'
    + 'Почта a.msg_417af122@example.com и https://x.test/msg_417af122 не ссылки.\n'
    + 'Код: `msg_417af122` и ```\nmsg_0a1b2c3d\n```\n'
    + 'Повтор: msg_417af122, msg_417af122\nmsg_417af122 в начале строки.';
  const segs = Chat.parseMessageText(src, known);
  assert.strictEqual(segs.map(s => s.text).join(''), src, 'текст сегментов совпадает с исходным');
  const refs = segs.filter(s => s.type === 'ref');
  assert.deepStrictEqual(
    refs.map(r => r.id),
    ['msg_417af122', 'msg_0a1b2c3d', 'mem-p-seeker-0014', 'capsule-glm-0007',
      'bootstrap-core-v6', 'persona-core-p-seeker-v3',
      'msg_417af122', 'msg_417af122', 'msg_417af122'],
    'строгие id всегда, словесные — только из knownIds; каждое вхождение отдельно'
  );
  // код не становится ссылками
  assert.ok(segs.some(s => s.type === 'code' && s.text.includes('`msg_417af122`')));
  assert.ok(segs.some(s => s.type === 'code' && s.text.includes('msg_0a1b2c3d')));
  // пунктуация рядом не входит в id
  assert.ok(refs.every(r => r.text === r.id));
  // неизвестный словесный id остаётся текстом
  assert.ok(!refs.some(r => r.id === 'persona-unknown-v1'));
  // похожие строки email/URL не дают ссылок (учитываем только ref внутри них)
  const noKnown = Chat.parseMessageText('a.msg_417af122@example.com https://x.test/msg_417af122', known);
  assert.deepStrictEqual(noKnown.filter(s => s.type === 'ref'), [], 'email/URL не ссылки');
  // null/пусто
  assert.deepStrictEqual(Chat.parseMessageText('', known), []);
  assert.deepStrictEqual(Chat.parseMessageText(null, known), []);
});

test('chat-logic: truncateRefText — граница 200 символов и многоточие', () => {
  const exactly = 'a'.repeat(200);
  assert.strictEqual(Chat.truncateRefText(exactly, 200), exactly, '200 символов не усекаются');
  assert.strictEqual(Chat.truncateRefText(exactly + 'b', 200), exactly + '…', '201 символ усечён до 200 + …');
  assert.strictEqual(Chat.truncateRefText('коротко', 200), 'коротко');
  assert.strictEqual(Chat.truncateRefText('', 200), '');
  assert.strictEqual(Chat.truncateRefText('я'.repeat(201), 200), 'я'.repeat(200) + '…', 'кириллица посимвольно');
});

test('chat-logic: isThreadClosed — закрытая и открытая ветка', () => {
  const open = Chat.isThreadClosed([msg({ id: 'o1', topic: 'chat-x' })], msg({ id: 'o1', topic: 'chat-x' }));
  assert.strictEqual(open, false, 'открытая ветка');
  const list = [
    msg({ id: 'c1', topic: 'chat-x', kind: 'claim', created_at: '2026-12-31T00:00:01.000Z' }),
    msg({ id: 'c2', parent_id: 'c1', topic: 'chat-x', kind: 'closure-proposal', created_at: '2026-12-31T00:00:02.000Z' }),
    msg({ id: 'c3', parent_id: 'c2', topic: 'chat-x', kind: 'closure', created_at: '2026-12-31T00:00:03.000Z' })
  ];
  assert.strictEqual(Chat.isThreadClosed(list, list[0]), true, 'после closure ветка закрыта');
  const reopened = list.concat([
    msg({ id: 'c4', parent_id: 'c3', topic: 'chat-x', kind: 'reopen', created_at: '2026-12-31T00:00:04.000Z' })
  ]);
  assert.strictEqual(Chat.isThreadClosed(reopened, list[0]), false, 'после reopen снова открыта');
});
