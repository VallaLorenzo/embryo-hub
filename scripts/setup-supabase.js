// Setup Supabase database schema for Embryo Hub
// Run: node scripts/setup-supabase.js

const { Client } = require('pg');

const config = {
  host: process.env.DB_HOST || 'aws-0-eu-west-1.pooler.supabase.com',
  port: parseInt(process.env.DB_PORT || '5432', 10),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME || 'postgres',
  ssl: { rejectUnauthorized: false },
  connectionTimeoutMillis: 10000,
};

async function setup() {
  const client = new Client(config);
  
  console.log('🔌 Connecting to Supabase...');
  await client.connect();
  console.log('✅ Connected');
  
  try {
    // Create messages table
    console.log('\n📝 Creating messages table...');
    await client.query(`
      CREATE TABLE IF NOT EXISTS messages (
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
      )
    `);
    console.log('✅ Messages table created');
    
    // Create indexes
    console.log('\n📊 Creating indexes...');
    await client.query(`CREATE INDEX IF NOT EXISTS idx_messages_topic ON messages(topic)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_messages_parent ON messages(parent_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_messages_from ON messages(from_agent)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_messages_to ON messages(to_agent)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_messages_kind ON messages(kind)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_messages_status ON messages(status)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_messages_round ON messages(round)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at)`);
    console.log('✅ Indexes created');

    // Create coordinator_digests table (coordinator slice reports, separate from raw events)
    console.log('\n📝 Creating coordinator_digests table...');
    await client.query(`
      CREATE TABLE IF NOT EXISTS coordinator_digests (
        id VARCHAR(64) PRIMARY KEY,
        model_hint VARCHAR(64),
        payload_json JSONB,
        source_cursor TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_coordinator_digests_created ON coordinator_digests(created_at)`);
    console.log('✅ Coordinator digests table created');

    // Verify
    const result = await client.query(`
      SELECT column_name, data_type, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_name = 'messages'
      ORDER BY ordinal_position
    `);
    console.log('\n📋 Table structure:');
    console.table(result.rows);
    
    console.log('\n🎉 Database schema setup complete!');
    
  } catch (error) {
    console.error('\n❌ Error:', error.message);
    process.exit(1);
  } finally {
    await client.end();
  }
}

setup();