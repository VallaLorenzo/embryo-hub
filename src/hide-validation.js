'use strict';

// ui-3: валидация сообщений kind=hide/unhide (POST /messages и MCP hub_post_message).
// Вынесена из server.js отдельной функцией, чтобы её можно было тестировать без HTTP.

const { normalizeKind } = require('./auth.js');

const HIDE_KINDS = new Set(['hide', 'unhide']);

// Корни этих видов скрывать/возвращать через hide/unhide запрещено.
const PRIVILEGED_ROOT_KINDS = new Set([
  'canon-accepted',
  'passport-register',
  'handoff-accept',
  'key-issued',
  'key-revoked'
]);

function isHideKind(kind) {
  return HIDE_KINDS.has(normalizeKind(kind));
}

function isPrivilegedRootKind(kind) {
  return PRIVILEGED_ROOT_KINDS.has(normalizeKind(kind));
}

// Проверяет payload для hide/unhide по массиву существующих сообщений.
// Для остальных kind ничего не делает и возвращает null.
// Возвращает сообщение-корень (target) для hide/unhide; при ошибке бросает Error.
function validateHideUnhidePayload(payload, allMessages) {
  if (!payload || typeof payload !== 'object') return null;
  const kind = normalizeKind(payload.kind);
  if (!HIDE_KINDS.has(kind)) return null;

  const meta = payload.meta;
  const targetId = meta && typeof meta === 'object' && !Array.isArray(meta) ? meta.target_id : undefined;
  if (typeof targetId !== 'string' || !targetId.trim()) {
    throw new Error(`kind "${kind}" requires meta.target_id (non-empty string)`);
  }

  const messages = Array.isArray(allMessages) ? allMessages : [];
  const target = messages.find(m => m && m.id === targetId);
  if (!target) {
    throw new Error(`meta.target_id "${targetId}" not found`);
  }
  if (target.parent_id) {
    throw new Error(`meta.target_id "${targetId}" must be a root message (parent_id is null)`);
  }
  if (payload.parent_id !== targetId) {
    throw new Error(`parent_id must equal meta.target_id ("${targetId}") for kind "${kind}"`);
  }
  if (isPrivilegedRootKind(target.kind)) {
    throw new Error(`Forbidden: privileged root kind "${normalizeKind(target.kind)}" cannot be hidden or unhidden`);
  }
  return target;
}

// Удобная обёртка для асинхронного store (readAll()).
async function validateHideUnhideWithStore(payload, store) {
  if (!payload || typeof payload !== 'object') return null;
  if (!HIDE_KINDS.has(normalizeKind(payload.kind))) return null;
  const all = await store.readAll();
  return validateHideUnhidePayload(payload, all);
}

module.exports = {
  HIDE_KINDS,
  PRIVILEGED_ROOT_KINDS,
  isHideKind,
  isPrivilegedRootKind,
  validateHideUnhidePayload,
  validateHideUnhideWithStore
};
