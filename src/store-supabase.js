const { Pool } = require('pg');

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
    password: process.env.DB_PASSWORD || '#2PqYH6f3Y?3vcQ',
    database: process.env.DB_NAME || 'postgres',
    ssl: { rejectUnauthorized: false },
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  };
}

const pool = new Pool(poolConfig);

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
    text: row.text
  };
}

async function readAll() {
  const result = await pool.query('SELECT * FROM messages ORDER BY created_at ASC');
  return result.rows.map(mapRow);
}

async function appendMessage(payload) {
  const msg = {
    id: payload.id || `msg_${crypto.randomBytes(4).toString('hex')}`,
    parent_id: payload.parent_id || null,
    topic: payload.topic || 'general',
    round: Number.isInteger(payload.round) ? payload.round : 1,
    from: payload.from || 'coordinator',
    to: payload.to || 'all',
    kind: payload.kind || 'claim',
    status: payload.status || 'open',
    text: String(payload.text || '')
  };

  if (!msg.text.trim()) {
    throw new Error('Field "text" is required');
  }
  for (const key of ['id', 'topic', 'from', 'to', 'kind', 'status']) {
    if (typeof msg[key] !== 'string') throw new Error(`Field "${key}" must be a string`);
  }

  // Check duplicate id
  const existing = await pool.query('SELECT id FROM messages WHERE id = $1', [msg.id]);
  if (existing.rows.length > 0) throw new Error(`Duplicate id: ${msg.id}`);

  // Check parent_id exists if provided
  if (msg.parent_id) {
    const parent = await pool.query('SELECT id FROM messages WHERE id = $1', [msg.parent_id]);
    if (parent.rows.length === 0) throw new Error(`Unknown parent_id: ${msg.parent_id}`);
  }

  await pool.query(
    `INSERT INTO messages (id, parent_id, topic, round, from_agent, to_agent, kind, status, text)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [msg.id, msg.parent_id, msg.topic, msg.round, msg.from, msg.to, msg.kind, msg.status, msg.text]
  );

  return msg;
}

async function getThread(targetId) {
  const allResult = await pool.query('SELECT * FROM messages');
  const all = allResult.rows.map(mapRow);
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

async function filterMessages(filters) {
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

  query += ' ORDER BY created_at ASC';
  const result = await pool.query(query, params);
  return result.rows.map(mapRow);
}

async function getInbox(agent) {
  const result = await pool.query(
    'SELECT * FROM messages WHERE to_agent = $1 OR to_agent = $2 ORDER BY created_at ASC',
    [agent, 'all']
  );
  return result.rows.map(mapRow);
}

module.exports = { readAll, appendMessage, getThread, filterMessages, getInbox, pool };