const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, '..', 'data');
const EVENTS_FILE = path.join(DATA_DIR, 'events.jsonl');

function ensureStorage() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(EVENTS_FILE)) fs.writeFileSync(EVENTS_FILE, '', 'utf8');
}

function readAll() {
  ensureStorage();
  const raw = fs.readFileSync(EVENTS_FILE, 'utf8').trim();
  if (!raw) return [];
  return raw.split('\n').map(line => JSON.parse(line));
}

function appendMessage(payload) {
  ensureStorage();
  const msg = {
    id: payload.id || `msg_${crypto.randomBytes(4).toString('hex')}`,
    parent_id: payload.parent_id || null,
    topic: payload.topic || 'general',
    round: Number.isInteger(payload.round) ? payload.round : 1,
    from: payload.from || 'coordinator',
    to: payload.to || 'all',
    kind: payload.kind || 'claim',
    status: payload.status || 'open',
    created_at: new Date().toISOString(),
    text: String(payload.text || '')
  };

  if (!msg.text.trim()) {
    throw new Error('Field "text" is required');
  }
  for (const key of ['id', 'topic', 'from', 'to', 'kind', 'status']) {
    if (typeof msg[key] !== 'string') throw new Error(`Field "${key}" must be a string`);
  }
  const all = readAll();
  if (all.some(m => m.id === msg.id)) throw new Error(`Duplicate id: ${msg.id}`);
  if (msg.parent_id && !all.some(m => m.id === msg.parent_id)) {
    throw new Error(`Unknown parent_id: ${msg.parent_id}`);
  }

  fs.appendFileSync(EVENTS_FILE, JSON.stringify(msg) + '\n', 'utf8');
  return msg;
}

function getThread(targetId) {
  const all = readAll();
  const byId = new Map(all.map(m => [m.id, m]));
  const target = byId.get(targetId);
  if (!target) return null;

  // Поднимаемся вверх до корня
  const chain = [];
  let curr = target;
  const seen = new Set();
  while (curr && !seen.has(curr.id)) {
    seen.add(curr.id);
    chain.unshift(curr);
    curr = curr.parent_id ? byId.get(curr.parent_id) : null;
  }

  // Добавляем прямых потомков целевого узла
  const children = all.filter(m => m.parent_id === targetId);
  return { root_to_node: chain, replies: children };
}

module.exports = { readAll, appendMessage, getThread };