const { Pool } = require('pg');
const { computeThreadStatus } = require('./thread-status.js');

// Use DATABASE_URL from environment variables (for Render deployment)
// Falls back to individual env vars for local development
const connectionString = process.env.DATABASE_URL;

let poolConfig;

if (connectionString) {
  // Parse connection string to remove sslmode if present, we'll handle SSL explicitly
  let parsedConnectionString = connectionString;
  if (parsedConnectionString.includes('sslmode=')) {
    // Remove sslmode from connection string to avoid conflict with explicit ssl config
    parsedConnectionString = parsedConnectionString.replace(/[?&]sslmode=[^&]*/, '');
    // Clean up any trailing ? or &
    parsedConnectionString = parsedConnectionString.replace(/[?&]$/, '');
  }
  
  poolConfig = {
    connectionString: parsedConnectionString,
    ssl: { rejectUnauthorized: false }, // Required for Supabase self-signed cert
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  };
} else {
  poolConfig = {
    host: process.env.DB_HOST || 'aws-0-eu-west-1.pooler.supabase.com',
    port: parseInt(process.env.DB_PORT || '5432'),
    user: process.env.DB_USER || 'postgres.bbybbyfrblpallppbqqn',
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME || 'postgres',
    ssl: { rejectUnauthorized: false },
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  };
}

let pool = new Pool(poolConfig);

// Handle pool errors
pool.on('error', (err) => {
  console.error('Unexpected pool error:', err);
});

const crypto = require('crypto');

function mapRow(row) {
  return {
    id: row.id,
    parent_id: row.parent_id,
    topic: row.topic,
    round: row.round,
    from: row.from_agent,
    to: row.to_agent,
    kind: row.kind,
    status: row.status,
    created_at: row.created_at.toISOString(),
    text: row.text,
    meta: row.meta || null
  };
}

// Ленивое, кэшированное инициализирование схемы БД.
// DDL выполняется ровно один раз за жизненный цикл процесса;
// при ошибке schemaPromise сбрасывается, чтобы следующий вызов повторил попытку.
let schemaPromise = null;

async function ensureSchema() {
  if (schemaPromise) return schemaPromise;

  schemaPromise = (async () => {
    await pool.query(
      `CREATE TABLE IF NOT EXISTS messages (
        id VARCHAR(64) PRIMARY KEY,
        parent_id VARCHAR(64) REFERENCES messages(id),
        topic VARCHAR(128) NOT NULL DEFAULT 'general',
        round INTEGER NOT NULL DEFAULT 1,
        from_agent VARCHAR(64) NOT NULL DEFAULT 'coordinator',
        to_agent VARCHAR(64) NOT NULL DEFAULT 'all',
        kind VARCHAR(32) NOT NULL DEFAULT 'claim',
        status VARCHAR(32) NOT NULL DEFAULT 'open',
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        text TEXT NOT NULL
      )`
    );

    await pool.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS meta JSONB`);

    await pool.query(`CREATE INDEX IF NOT EXISTS idx_messages_topic ON messages(topic)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_messages_parent ON messages(parent_id)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_messages_from ON messages(from_agent)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_messages_to ON messages(to_agent)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_messages_kind ON messages(kind)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_messages_status ON messages(status)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_messages_round ON messages(round)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at)`);

    await pool.query(
      `CREATE TABLE IF NOT EXISTS coordinator_digests (
        id VARCHAR(64) PRIMARY KEY,
        model_hint VARCHAR(64),
        payload_json JSONB,
        source_cursor TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      )`
    );
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_coordinator_digests_created ON coordinator_digests(created_at)`);

    await pool.query(
      `CREATE TABLE IF NOT EXISTS hub_state (
        owner VARCHAR(128) NOT NULL DEFAULT '',
        namespace VARCHAR(64) NOT NULL,
        key VARCHAR(128) NOT NULL,
        value JSONB NOT NULL,
        version INTEGER NOT NULL,
        ttl_seconds INTEGER,
        expires_at TIMESTAMP WITH TIME ZONE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        deleted_at TIMESTAMP WITH TIME ZONE,
        PRIMARY KEY (owner, namespace, key)
      )`
    );
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_hub_state_live ON hub_state(owner, namespace) WHERE deleted_at IS NULL`);

    await pool.query(
      `CREATE TABLE IF NOT EXISTS hub_state_log (
        id BIGSERIAL PRIMARY KEY,
        owner VARCHAR(128) NOT NULL DEFAULT '',
        namespace VARCHAR(64) NOT NULL,
        key VARCHAR(128) NOT NULL,
        version INTEGER NOT NULL,
        action VARCHAR(16) NOT NULL,
        actor VARCHAR(128) NOT NULL,
        at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        old_value JSONB,
        new_value JSONB
      )`
    );
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_hub_state_log_entry ON hub_state_log(owner, namespace, key, version)`);

    await pool.query(`ALTER TABLE hub_state ENABLE ROW LEVEL SECURITY`);
    await pool.query(`ALTER TABLE hub_state_log ENABLE ROW LEVEL SECURITY`);
  })();

  schemaPromise.catch(err => {
    schemaPromise = null;
    throw err;
  });

  return schemaPromise;
}

// Кэш ленты: таблица messages только пополняется, поэтому после первой полной
// загрузки достаточно дочитывать новое (экономия egress). Перекрытие защищает
// от поздних COMMIT; полная перезагрузка раз в 6 часов подхватывает ручные
// правки и удаления в базе.
const CACHE_OVERLAP_MS = 2 * 60 * 1000;
const CACHE_FULL_RELOAD_MS = 6 * 60 * 60 * 1000;
let cache = null; // { byId: Map, maxTime: number, loadedAt: number }

async function readAll() {
  await ensureSchema();
  let current = cache;
  const full = !current || Date.now() - current.loadedAt >= CACHE_FULL_RELOAD_MS;
  let result;
  if (full) {
    current = { byId: new Map(), maxTime: 0, loadedAt: Date.now() };
    result = await pool.query('SELECT * FROM messages ORDER BY created_at ASC');
  } else {
    const since = new Date(Math.max(current.maxTime - CACHE_OVERLAP_MS, 0)).toISOString();
    result = await pool.query('SELECT * FROM messages WHERE created_at > $1 ORDER BY created_at ASC', [since]);
  }
  for (const msg of result.rows.map(mapRow)) {
    current.byId.set(msg.id, msg);
    current.maxTime = Math.max(current.maxTime, Date.parse(msg.created_at));
  }
  cache = current;
  return Array.from(current.byId.values())
    .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
}

function normalizeMessage(payload) {
  const msg = {
    id: payload.id || `msg_${crypto.randomBytes(4).toString('hex')}`,
    parent_id: payload.parent_id || null,
    topic: payload.topic || 'general',
    round: Number.isInteger(payload.round) ? payload.round : 1,
    from: payload.from || 'coordinator',
    to: payload.to || 'all',
    kind: (String(payload.kind || '').trim().toLowerCase() || 'claim'),
    status: payload.status || 'open',
    text: String(payload.text || ''),
    meta: null
  };

  if (payload.meta !== undefined) {
    if (payload.meta === null || typeof payload.meta !== 'object' || Array.isArray(payload.meta)) {
      throw new Error('Field "meta" must be an object');
    }
    msg.meta = payload.meta;
  }

  if (!msg.text.trim()) {
    throw new Error('Field "text" is required');
  }
  for (const key of ['id', 'topic', 'from', 'to', 'kind', 'status']) {
    if (typeof msg[key] !== 'string') throw new Error(`Field "${key}" must be a string`);
  }
  return msg;
}

const INSERT_SQL =
  `INSERT INTO messages (id, parent_id, topic, round, from_agent, to_agent, kind, status, text, meta)
   VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`;

function insertParams(msg) {
  return [msg.id, msg.parent_id, msg.topic, msg.round, msg.from, msg.to, msg.kind, msg.status, msg.text, msg.meta ? JSON.stringify(msg.meta) : null];
}

async function appendMessage(payload) {
  await ensureSchema();
  const msg = normalizeMessage(payload);

  // Check duplicate id
  const existing = await pool.query('SELECT id FROM messages WHERE id = $1', [msg.id]);
  if (existing.rows.length > 0) throw new Error(`Duplicate id: ${msg.id}`);

  // Check parent_id exists if provided
  if (msg.parent_id) {
    const parent = await pool.query('SELECT id FROM messages WHERE id = $1', [msg.parent_id]);
    if (parent.rows.length === 0) throw new Error(`Unknown parent_id: ${msg.parent_id}`);
  }

  await pool.query(INSERT_SQL, insertParams(msg));

  return msg;
}

// Insert several messages atomically in one DB transaction: all or nothing.
// Used by onboarding: invite-redeemed-<nonce> + onboarding-request-<nonce>.
async function appendMessages(payloads) {
  await ensureSchema();
  const msgs = payloads.map(normalizeMessage);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const msg of msgs) {
      const existing = await client.query('SELECT id FROM messages WHERE id = $1', [msg.id]);
      if (existing.rows.length > 0) throw new Error(`Duplicate id: ${msg.id}`);
      if (msg.parent_id) {
        const parent = await client.query('SELECT id FROM messages WHERE id = $1', [msg.parent_id]);
        if (parent.rows.length === 0) throw new Error(`Unknown parent_id: ${msg.parent_id}`);
      }
      await client.query(INSERT_SQL, insertParams(msg));
    }
    await client.query('COMMIT');
    return msgs;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore rollback failure */ }
    throw err;
  } finally {
    client.release();
  }
}

async function getThread(targetId, options = {}) {
  const all = await readAll();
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

  // Собираем всё поддерево корня для расчёта статуса ветки (visited — защита от циклов)
  const root = chain[0];
  const subtreeIds = new Set([root.id]);
  const queue = [root.id];
  while (queue.length > 0) {
    const id = queue.shift();
    for (const m of all) {
      if (m.parent_id === id && !subtreeIds.has(m.id)) {
        subtreeIds.add(m.id);
        queue.push(m.id);
      }
    }
  }
  const subtreeMessages = all.filter(m => subtreeIds.has(m.id))
    .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  const { thread_status, closed_at, after_closure_ids } = computeThreadStatus(subtreeMessages);

  // Добавляем прямых потомков целевого узла
  const children = all.filter(m => m.parent_id === targetId);
  const result = { root_to_node: chain, replies: children, thread_status, closed_at, after_closure_ids };

  // options.includeSubtree (GET /thread/:id?tree=1): плоский список ВСЕХ потомков
  // целевого узла любой глубины (с parent_id), по created_at ASC. visited защищает от циклов.
  if (options && options.includeSubtree) {
    const descendants = [];
    const visited = new Set([targetId]);
    const bfs = [targetId];
    while (bfs.length > 0) {
      const id = bfs.shift();
      for (const m of all) {
        if (m.parent_id === id && !visited.has(m.id)) {
          visited.add(m.id);
          descendants.push(m);
          bfs.push(m.id);
        }
      }
    }
    descendants.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
    result.subtree = descendants;
  }

  return result;
}

async function filterMessages(filters) {
  // Без фильтров (лента целиком) — из кэша
  if (!Object.values(filters).some(Boolean)) return readAll();
  await ensureSchema();
  let query = 'SELECT * FROM messages WHERE 1=1';
  const params = [];
  let paramIndex = 1;

  for (const key of ['topic', 'from_agent', 'to_agent', 'kind', 'status', 'parent_id']) {
    const filterKey = key === 'from_agent' ? 'from' : key === 'to_agent' ? 'to' : key;
    const val = filters[filterKey];
    if (val) {
      query += ` AND ${key} = $${paramIndex}`;
      params.push(val);
      paramIndex++;
    }
  }

  if (filters.round) {
    query += ` AND round = $${paramIndex}`;
    params.push(filters.round);
    paramIndex++;
  }

  // since (необязательный, ISO-8601): только сообщения с created_at > since.
  // Пустая строка / null / undefined = без фильтра (как в getInbox).
  const since = filters.since;
  if (since !== undefined && since !== null && String(since).trim() !== '') {
    if (Number.isNaN(Date.parse(since))) {
      throw new Error('Invalid since parameter: expected ISO-8601 date');
    }
    query += ` AND created_at > $${paramIndex}`;
    params.push(since);
    paramIndex++;
  }

  query += ' ORDER BY created_at ASC';
  const result = await pool.query(query, params);
  return result.rows.map(mapRow);
}

async function getInbox(agent, options = {}) {
  await ensureSchema();
  const { since, topic, exclude_topics, include_service } = options;
  // Base condition is grouped in parentheses: adding `AND created_at > $n` later
  // must not rely on SQL operator precedence (AND binds tighter than OR, so an
  // ungrouped `to_agent = $1 OR to_agent = $2 AND ...` would leave the personal
  // branch (to_agent = $1) unfiltered by since).
  const conditions = ['(to_agent = $1 OR to_agent = $2)'];
  const params = [agent, 'all'];
  let paramIndex = 3;
  let topicExplicitlySet = false;
  // null / undefined / blank string mean "no since filter" (HTTP passes null when
  // ?since is absent; ?since= is treated the same as no since).
  const hasSince = since !== undefined && since !== null && String(since).trim() !== '';
  if (hasSince) {
    if (Number.isNaN(Date.parse(since))) {
      throw new Error('Invalid since parameter: expected ISO-8601 date');
    }
    params.push(since);
    conditions.push(`created_at > $${paramIndex++}`);
  }
  // topic: string or array of strings; if set → topic = ANY($n); explicit topic
  // overrides default memory-* exclusion.
  if (topic !== undefined && topic !== null) {
    const topicArray = Array.isArray(topic) ? topic : [topic];
    params.push(topicArray);
    conditions.push(`topic = ANY($${paramIndex++})`);
    topicExplicitlySet = true;
  }
  // exclude_topics: array of strings/patterns; exact match → topic <> $n;
  // prefix with * → topic NOT LIKE $n (memory-* → topic NOT LIKE 'memory-%').
  if (exclude_topics !== undefined && exclude_topics !== null) {
    const excludeArray = Array.isArray(exclude_topics) ? exclude_topics : [exclude_topics];
    for (const entry of excludeArray) {
      if (typeof entry !== 'string' || entry === '') continue;
      if (entry.endsWith('*')) {
        params.push(entry.slice(0, -1) + '%');
        conditions.push(`topic NOT LIKE $${paramIndex++}`);
      } else {
        params.push(entry);
        conditions.push(`topic <> $${paramIndex++}`);
      }
    }
  }
  // include_service: default false → exclude service kinds via kind <> ALL($n).
  if (include_service !== true) {
    params.push(['closure-proposal', 'closure', 'hide']);
    conditions.push(`kind <> ALL($${paramIndex++})`);
  }
  // Default memory-* exclusion (only when topic not explicitly set).
  if (!topicExplicitlySet) {
    conditions.push(`topic NOT LIKE 'memory-%'`);
  }
  const query = `SELECT * FROM messages WHERE ${conditions.join(' AND ')} ORDER BY created_at ASC`;
  const result = await pool.query(query, params);
  return result.rows.map(mapRow);
}

async function getBootstrapState({ limit = 50 } = {}) {
  const clamped = Math.min(Math.max(Number.parseInt(limit, 10) || 50, 1), 200);

  // Все сообщения для расчёта thread_status и recent_events
  const all = await readAll();

  // Последние N событий/сообщений
  const recent_events = all.slice(-clamped).reverse();

  // Группировка по корням тредов
  const rootOf = new Map();
  const findRoot = (id) => {
    if (rootOf.has(id)) return rootOf.get(id);
    const m = all.find(x => x.id === id);
    if (!m || !m.parent_id) { rootOf.set(id, id); return id; }
    const root = findRoot(m.parent_id);
    rootOf.set(id, root);
    return root;
  };
  const byRoot = new Map();
  all.forEach(m => {
    const root = findRoot(m.id);
    if (!byRoot.has(root)) byRoot.set(root, []);
    byRoot.get(root).push(m);
  });

  // Сводка по тредам со статусом ветки
  const threads_summary = [];
  for (const [rootId, messages] of byRoot) {
    const { thread_status, closed_at } = computeThreadStatus(messages);
    const last_activity = messages[messages.length - 1].created_at;
    threads_summary.push({
      id: rootId,
      message_count: messages.length,
      last_activity: last_activity || null,
      thread_status,
      closed_at
    });
  }
  threads_summary.sort((a, b) => new Date(b.last_activity) - new Date(a.last_activity));

  // Метаданные БД
  const meta = {
    messages_total: all.length,
    last_event_at: all.length > 0 ? all[all.length - 1].created_at : null
  };

  return {
    threads_summary,
    recent_events,
    generated_at: new Date().toISOString(),
    meta
  };
}

async function appendCoordinatorDigest(payload) {
  await ensureSchema();
  const id = payload.id || `digest_${crypto.randomBytes(4).toString('hex')}`;
  const model_hint = typeof payload.model_hint === 'string' ? payload.model_hint : null;
  const source_cursor = typeof payload.source_cursor === 'string' ? payload.source_cursor : null;
  const payload_json = payload.payload_json !== undefined ? payload.payload_json : payload;

  const result = await pool.query(
    `INSERT INTO coordinator_digests (id, model_hint, payload_json, source_cursor)
     VALUES ($1, $2, $3, $4)
     RETURNING id, model_hint, payload_json, source_cursor, created_at`,
    [id, model_hint, JSON.stringify(payload_json), source_cursor]
  );

  const row = result.rows[0];
  return {
    id: row.id,
    model_hint: row.model_hint,
    payload_json: row.payload_json,
    source_cursor: row.source_cursor,
    created_at: row.created_at.toISOString()
  };
}

async function getCoordinatorDigests({ limit = 20 } = {}) {
  await ensureSchema();
  const clamped = Math.min(Math.max(Number.parseInt(limit, 10) || 20, 1), 100);
  const result = await pool.query(
    'SELECT id, model_hint, payload_json, source_cursor, created_at FROM coordinator_digests ORDER BY created_at DESC LIMIT $1',
    [clamped]
  );
  return result.rows.map(row => ({
    id: row.id,
    model_hint: row.model_hint,
    payload_json: row.payload_json,
    source_cursor: row.source_cursor,
    created_at: row.created_at.toISOString()
  }));
}

function stateError(code, message, extra = {}) {
  const err = new Error(message);
  err.name = 'StateError';
  err.code = code;
  if (extra.current_version !== undefined) {
    err.current_version = extra.current_version;
    err.version = extra.current_version;
  }
  Object.assign(err, extra);
  return err;
}

function stateConflict(currentVersion) {
  return stateError('conflict', `Conflict: current version is ${currentVersion}`, {
    current_version: currentVersion
  });
}

function stateLimitError() {
  return stateError('limit', 'Limit: too many live keys', { limit: 100 });
}

function toIso(value) {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

function normalizeStateRow(row) {
  return {
    owner: row.owner || '',
    namespace: row.namespace,
    key: row.key,
    value: row.value,
    version: Number(row.version),
    ttl_seconds: row.ttl_seconds === null || row.ttl_seconds === undefined ? null : Number(row.ttl_seconds),
    expires_at: toIso(row.expires_at),
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
    deleted_at: toIso(row.deleted_at),
    live: !row.deleted_at
  };
}

const STATE_SELECT_COLUMNS =
  'owner, namespace, key, value, version, ttl_seconds, expires_at, created_at, updated_at, deleted_at';

const STATE_RETURNING_COLUMNS =
  'owner, namespace, key, value, version, ttl_seconds, expires_at, created_at, updated_at';

const STATE_UPDATE_SQL =
  `UPDATE hub_state
   SET value = $4, version = $5, ttl_seconds = $6, expires_at = $7, updated_at = $8, deleted_at = NULL
   WHERE owner = $1 AND namespace = $2 AND key = $3 AND version = $9 AND deleted_at IS NULL
   RETURNING ${STATE_RETURNING_COLUMNS}`;

const STATE_RESURRECT_SQL =
  `UPDATE hub_state
   SET value = $4, version = $5, ttl_seconds = $6, expires_at = $7, updated_at = $8, deleted_at = NULL
   WHERE owner = $1 AND namespace = $2 AND key = $3 AND version = $9 AND deleted_at IS NOT NULL
   RETURNING ${STATE_RETURNING_COLUMNS}`;

const STATE_DELETE_SQL =
  `UPDATE hub_state
   SET deleted_at = $4, version = $5, updated_at = $4
   WHERE owner = $1 AND namespace = $2 AND key = $3 AND version = $6 AND deleted_at IS NULL
   RETURNING ${STATE_RETURNING_COLUMNS}, deleted_at`;

const STATE_INSERT_SQL =
  `INSERT INTO hub_state (owner, namespace, key, value, version, ttl_seconds, expires_at, created_at, updated_at, deleted_at)
   VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NULL)
   ON CONFLICT (owner, namespace, key) DO NOTHING
   RETURNING ${STATE_RETURNING_COLUMNS}`;

const STATE_LOG_INSERT_SQL =
  `INSERT INTO hub_state_log (owner, namespace, key, version, action, actor, at, old_value, new_value)
   VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`;

async function fetchStateRow(client, owner, namespace, key) {
  const result = await client.query(
    `SELECT ${STATE_SELECT_COLUMNS} FROM hub_state WHERE owner = $1 AND namespace = $2 AND key = $3`,
    [owner, namespace, key]
  );
  return result.rows[0] || null;
}

async function countLiveStateKeys(client, owner, namespace) {
  const result = await client.query(
    'SELECT COUNT(*)::int AS count FROM hub_state WHERE owner = $1 AND namespace = $2 AND deleted_at IS NULL',
    [owner, namespace]
  );
  return Number(result.rows[0] && result.rows[0].count) || 0;
}

async function lockStateNamespace(client, owner, namespace) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [JSON.stringify([owner, namespace])]);
}

async function listState({ owner, namespaces }) {
  await ensureSchema();
  const result = await pool.query(
    `SELECT ${STATE_SELECT_COLUMNS}
     FROM hub_state
     WHERE owner = $1 AND namespace = ANY($2) AND deleted_at IS NULL
     ORDER BY namespace ASC, key ASC`,
    [owner, namespaces]
  );
  return result.rows.map(normalizeStateRow);
}

async function putState({ owner, namespace, key, value, expectedVersion, ttlSeconds, expiresAt, actor, now, log }) {
  await ensureSchema();
  const valueJson = JSON.stringify(value);
  const nowIso = toIso(now);
  const expiresIso = expiresAt === null || expiresAt === undefined ? null : toIso(expiresAt);
  const expected = expectedVersion === undefined ? null : expectedVersion;
  const ttl = ttlSeconds === undefined ? null : ttlSeconds;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockStateNamespace(client, owner, namespace);

    const existing = await fetchStateRow(client, owner, namespace, key);
    const live = !!(existing && !existing.deleted_at);
    const existingVersion = existing ? Number(existing.version) : 0;

    if (expected === 0) {
      if (live) throw stateConflict(existingVersion);
    } else if (expected !== null) {
      if (!live) throw stateConflict(existing ? existingVersion : 0);
      if (existingVersion !== expected) throw stateConflict(existingVersion);
    }

    let row;
    if (existing && !live) {
      const count = await countLiveStateKeys(client, owner, namespace);
      if (count >= 100) throw stateLimitError();
      const newVersion = existingVersion + 1;
      const updated = await client.query(STATE_RESURRECT_SQL, [
        owner, namespace, key, valueJson, newVersion, ttl, expiresIso, nowIso, existingVersion
      ]);
      if (updated.rows.length === 0) {
        const current = await fetchStateRow(client, owner, namespace, key);
        throw stateConflict(current ? Number(current.version) : 0);
      }
      row = updated.rows[0];
    } else if (existing && live) {
      const newVersion = existingVersion + 1;
      const updated = await client.query(STATE_UPDATE_SQL, [
        owner, namespace, key, valueJson, newVersion, ttl, expiresIso, nowIso, existingVersion
      ]);
      if (updated.rows.length === 0) {
        const current = await fetchStateRow(client, owner, namespace, key);
        throw stateConflict(current ? Number(current.version) : 0);
      }
      row = updated.rows[0];
    } else {
      const count = await countLiveStateKeys(client, owner, namespace);
      if (count >= 100) throw stateLimitError();
      const inserted = await client.query(STATE_INSERT_SQL, [
        owner, namespace, key, valueJson, 1, ttl, expiresIso, nowIso, nowIso
      ]);
      if (inserted.rows.length === 0) {
        const current = await fetchStateRow(client, owner, namespace, key);
        throw stateConflict(current ? Number(current.version) : 0);
      }
      row = inserted.rows[0];
    }

    if (log === true) {
      const oldValueJson = existing ? JSON.stringify(existing.value) : null;
      await client.query(STATE_LOG_INSERT_SQL, [
        owner, namespace, key, Number(row.version), 'set', actor, nowIso, oldValueJson, valueJson
      ]);
    }

    await client.query('COMMIT');
    return normalizeStateRow(row);
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore rollback failure */ }
    throw err;
  } finally {
    client.release();
  }
}

async function deleteStateRecord({ owner, namespace, key, expectedVersion, actor, now, log }) {
  await ensureSchema();
  const nowIso = toIso(now);
  const expected = expectedVersion === undefined ? null : expectedVersion;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockStateNamespace(client, owner, namespace);

    const existing = await fetchStateRow(client, owner, namespace, key);
    const live = !!(existing && !existing.deleted_at);
    const existingVersion = existing ? Number(existing.version) : 0;

    if (!live) throw stateConflict(existing ? existingVersion : 0);
    if (expected === 0) throw stateConflict(existingVersion);
    if (expected !== null && existingVersion !== expected) throw stateConflict(existingVersion);

    const newVersion = existingVersion + 1;
    const updated = await client.query(STATE_DELETE_SQL, [
      owner, namespace, key, nowIso, newVersion, existingVersion
    ]);
    if (updated.rows.length === 0) {
      const current = await fetchStateRow(client, owner, namespace, key);
      throw stateConflict(current ? Number(current.version) : 0);
    }
    const row = updated.rows[0];

    if (log === true) {
      const oldValueJson = JSON.stringify(existing.value);
      await client.query(STATE_LOG_INSERT_SQL, [
        owner, namespace, key, newVersion, 'delete', actor, nowIso, oldValueJson, null
      ]);
    }

    await client.query('COMMIT');
    return normalizeStateRow(row);
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore rollback failure */ }
    throw err;
  } finally {
    client.release();
  }
}

async function listStateLog({ owner, namespace, key }) {
  await ensureSchema();
  const result = await pool.query(
    `SELECT owner, namespace, key, version, action, actor, at, old_value, new_value
     FROM hub_state_log
     WHERE owner = $1 AND namespace = $2 AND key = $3
     ORDER BY version ASC, id ASC`,
    [owner, namespace, key]
  );
  return result.rows.map(row => ({
    owner: row.owner || '',
    namespace: row.namespace,
    key: row.key,
    version: Number(row.version),
    action: row.action,
    actor: row.actor,
    at: toIso(row.at),
    old_value: row.old_value === undefined ? null : row.old_value,
    new_value: row.new_value === undefined ? null : row.new_value
  }));
}

// Set pool for testing (stub replacement). Not for production use.
function setPoolForTesting(p) {
  pool = p;
  cache = null;
}

module.exports = {
  readAll,
  appendMessage,
  appendMessages,
  getThread,
  filterMessages,
  getInbox,
  getBootstrapState,
  appendCoordinatorDigest,
  getCoordinatorDigests,
  listState,
  putState,
  deleteStateRecord,
  listStateLog,
  ensureSchema,
  setPoolForTesting
};

// Export pool as a live getter so setPoolForTesting() works from outside the module
Object.defineProperty(module.exports, 'pool', {
  get: () => pool,
  set: (p) => { pool = p; cache = null; },
  configurable: true
});