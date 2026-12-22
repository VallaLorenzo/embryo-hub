'use strict';

const crypto = require('crypto');

// Generate a new API key for a passport.
// Usage: node scripts/gen-key.js <passport> <scope1,scope2,...>
// Prints the key ONCE to stdout and a JSON record for AUTH_KEYS env var.
// Writes nothing to disk, no network.

const passport = process.argv[2];
const scopesArg = process.argv[3] || 'read,write';

if (!passport) {
  console.error('Usage: node scripts/gen-key.js <passport> <scope1,scope2,...>');
  console.error('Example: node scripts/gen-key.js nemotron read,write,close:threads');
  process.exit(1);
}

const scopes = scopesArg.split(',').map(s => s.trim()).filter(Boolean);
const id = `ak_${passport}`;
const secret = crypto.randomBytes(32).toString('hex');
const key = `ak_${id}.${secret}`;

const record = {
  id,
  passport,
  aliases: [],
  key,
  scopes,
  expires_at: null
};

// Print the secret key ONCE - this is the only time it's shown
console.log(`\nGenerated key for passport "${passport}" (scopes: ${scopes.join(', ')}):`);
console.log(`  ${key}`);
console.log('\nAdd this to AUTH_KEYS env var (JSON array):');
console.log(JSON.stringify([record], null, 2));
console.log('\nSave the key above securely - it will not be shown again.\n');
