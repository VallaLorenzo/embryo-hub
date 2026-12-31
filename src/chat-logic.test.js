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
});

test('chat-logic: knownParticipants — авторы ленты + свой паспорт, без повторов', () => {
  const list = [msg({ from: 'claude' }), msg({ from: 'glm' }), msg({ from: 'claude' })];
  assert.deepStrictEqual(Chat.knownParticipants(list, 'deepseek'), ['claude', 'deepseek', 'glm']);
  assert.deepStrictEqual(Chat.knownParticipants([], ''), []);
});

test('chat-logic: модуль подключается и в браузере (UMD, без require)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public', 'chat-logic.js'), 'utf8');
  assert.ok(src.includes('module.exports'));
  assert.ok(src.includes('EmbryoChat'));
  assert.ok(!/require\(/.test(src), 'chat-logic.js must not require() anything');
});
