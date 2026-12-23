'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { createInviteToken, verifyInviteToken } = require('./invite.js');

const SECRET = 'test-secret-key-for-testing-12345678901234567890123456789012';
const NOW = new Date('2023-01-01T00:00:00Z');

// --- createInviteToken ---

test('createInviteToken produces inv_ prefixed token with 4 parts', () => {
  const token = createInviteToken({ passport: 'nemotron', ttl_seconds: 3600, secret: SECRET, now: NOW });
  assert.strictEqual(typeof token, 'string');
  assert.ok(token.startsWith('inv_'));
  const parts = token.split('.');
  assert.strictEqual(parts.length, 4);
  assert.ok(parts[0].startsWith('inv_'));
});

test('createInviteToken encodes passport correctly', () => {
  const token = createInviteToken({ passport: 'nemotron', secret: SECRET, now: NOW });
  const parts = token.split('.');
  assert.strictEqual(parts[2], 'nemotron');
});

test('createInviteToken uses "-" for open invite (no passport)', () => {
  const token = createInviteToken({ secret: SECRET, now: NOW });
  const parts = token.split('.');
  assert.strictEqual(parts[2], '-');
});

test('createInviteToken validates secret length', () => {
  assert.throws(() => createInviteToken({ passport: 'nemotron', secret: 'short', now: NOW }), /at least 32 characters/);
});

test('createInviteToken maps invalid passport to "-"', () => {
  const token = createInviteToken({ passport: 'Invalid Passport!', secret: SECRET, now: NOW });
  const parts = token.split('.');
  assert.strictEqual(parts[2], '-');
});

// --- verifyInviteToken ---

test('verifyInviteToken accepts valid token', () => {
  const token = createInviteToken({ passport: 'nemotron', ttl_seconds: 3600, secret: SECRET, now: NOW });
  const result = verifyInviteToken(token, SECRET, NOW);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.nonce.length, 22); // base64url of 16 bytes
  assert.strictEqual(result.passport, 'nemotron');
  assert.ok(result.exp > Math.floor(NOW.getTime() / 1000));
});

test('verifyInviteToken accepts open invite (passport null)', () => {
  const token = createInviteToken({ secret: SECRET, now: NOW });
  const result = verifyInviteToken(token, SECRET, NOW);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.passport, null);
});

test('verifyInviteToken rejects wrong secret', () => {
  const token = createInviteToken({ passport: 'nemotron', secret: SECRET, now: NOW });
  const result = verifyInviteToken(token, 'different-secret-key-12345678901234567890123456789012', NOW);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error, 'invalid token');
});

test('verifyInviteToken rejects expired token', () => {
  const token = createInviteToken({ passport: 'nemotron', ttl_seconds: 60, secret: SECRET, now: NOW });
  const later = new Date(NOW.getTime() + 120000); // 2 minutes later
  const result = verifyInviteToken(token, SECRET, later);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error, 'token expired');
});

test('verifyInviteToken rejects tampered token', () => {
  const token = createInviteToken({ passport: 'nemotron', secret: SECRET, now: NOW });
  const parts = token.split('.');
  parts[2] = 'claudette'; // change passport
  const tampered = parts.join('.');
  const result = verifyInviteToken(tampered, SECRET, NOW);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error, 'invalid token');
});

test('verifyInviteToken rejects invalid format', () => {
  assert.strictEqual(verifyInviteToken('not-a-token', SECRET, NOW).ok, false);
  assert.strictEqual(verifyInviteToken('inv_abc', SECRET, NOW).ok, false);
  assert.strictEqual(verifyInviteToken('inv_abc.def', SECRET, NOW).ok, false);
  assert.strictEqual(verifyInviteToken('', SECRET, NOW).ok, false);
  assert.strictEqual(verifyInviteToken(null, SECRET, NOW).ok, false);
});
