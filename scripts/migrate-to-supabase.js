// Migrate data from events.jsonl to Supabase
// Run: node scripts/migrate-to-supabase.js

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const pool = new Pool({
  host: process.env.DB_HOST || 'aws-0-eu-west-1.pooler.supabase.com',
  port: parseInt(process.env.DB_PORT || '5432', 10),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME || 'postgres',
  ssl: { rejectUnauthorized: false },
});

const EVENTS_FILE = path.join(__dirname, '..', 'data', 'events.jsonl');

async function migrate() {
  console.log('📖 Reading events.jsonl...');
  const raw = fs.readFileSync(EVENTS_FILE, 'utf8').trim();
  if (!raw) {
    console.log('No data to migrate');
    return;
  }
  
  const lines = raw.split('\n');
  console.log(`Found ${lines.length} messages to migrate`);
  
  let success = 0;
  let skipped = 0;
  
  for (const line of lines) {
    try {
      const msg = JSON.parse(line);
      
      // Check if already exists
      const existing = await pool.query('SELECT id FROM messages WHERE id = $1', [msg.id]);
      if (existing.rows.length > 0) {
        console.log(`⏭️  Skipping ${msg.id} (already exists)`);
        skipped++;
        continue;
      }
      
      await pool.query(
        `INSERT INTO messages (id, parent_id, topic, round, from_agent, to_agent, kind, status, created_at, text)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          msg.id,
          msg.parent_id,
          msg.topic || 'general',
          msg.round || 1,
          msg.from || 'coordinator',
          msg.to || 'all',
          msg.kind || 'claim',
          msg.status || 'open',
          msg.created_at ? new Date(msg.created_at) : new Date(),
          msg.text || ''
        ]
      );
      console.log(`✅ Migrated ${msg.id}`);
      success++;
    } catch (error) {
      console.error(`❌ Error migrating ${line.slice(0, 50)}...:`, error.message);
    }
  }
  
  console.log(`\n📊 Migration complete: ${success} migrated, ${skipped} skipped`);
  await pool.end();
}

migrate().catch(err => {
  console.error('Migration failed:', err);
  process.exit(1);
});