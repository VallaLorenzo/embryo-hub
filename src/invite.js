'use strict';

const crypto = require('crypto');

// Passport slug: lowercase alnum/dash/underscore, 2..32 chars, starts with alnum.
const PASSPORT_SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;

// Token format: inv_<nonce>.<exp>.<passport|->.<sig>
// nonce = 16 random bytes base64url; exp = unix seconds; passport = short id or '-'.
// sig = HMAC-SHA256(secret, `${nonce}.${exp}.${passport}`) base64url.
function createInviteToken({ passport, ttl_seconds, secret, now } = {}) {
  if (!secret || typeof secret !== 'string' || secret.length < 32) {
    throw new Error('INVITE_SECRET must be at least 32 characters');
  }
  // ttl_seconds: optional; default 86400, allowed 60..604800 (invalid value is an error, not a silent fallback)
  let ttl = 86400;
  if (ttl_seconds !== undefined && ttl_seconds !== null) {
    if (!Number.isInteger(ttl_seconds) || ttl_seconds < 60 || ttl_seconds > 604800) {
      throw new Error('ttl_seconds must be an integer between 60 and 604800');
    }
    ttl = ttl_seconds;
  }
  const nonce = crypto.randomBytes(16).toString('base64url');
  const exp = Math.floor((now && now.getTime ? now.getTime() : Date.now()) / 1000) + ttl;
  const passportPart = passport && PASSPORT_SLUG_RE.test(passport) ? passport : null;
  if (passport && !passportPart) {
    throw new Error('passport must match ^[a-z0-9][a-z0-9_-]{1,31}$');
  }
  const signingInput = `${nonce}.${exp}.${passportPart || '-'}`;
  const sig = crypto.createHmac('sha256', secret).update(signingInput).digest('base64url');
  return { token: `inv_${nonce}.${exp}.${passportPart || '-'}.${sig}`, nonce, exp };
}

function verifyInviteToken(token, secret, now) {
  if (!secret || typeof secret !== 'string' || secret.length < 32) {
    return { ok: false, error: 'internal error' };
  }
  if (typeof token !== 'string' || !token.startsWith('inv_')) {
    return { ok: false, error: 'invalid token' };
  }
  const parts = token.split('.');
  if (parts.length !== 4 || !parts[0].startsWith('inv_')) {
    return { ok: false, error: 'invalid token' };
  }
  const nonce = parts[0].slice(4); // strip "inv_"
  const expStr = parts[1];
  const passportPart = parts[2];
  const sig = parts[3];
  if (!nonce || !/^[A-Za-z0-9_-]+$/.test(nonce)) {
    return { ok: false, error: 'invalid token' };
  }
  const exp = Number.parseInt(expStr, 10);
  if (!Number.isFinite(exp) || expStr !== String(exp)) {
    return { ok: false, error: 'invalid token' };
  }
  const nowSec = Math.floor((now && now.getTime ? now.getTime() : Date.now()) / 1000);
  if (exp <= nowSec) {
    return { ok: false, error: 'token expired' };
  }
  const passport = passportPart === '-' ? null : passportPart;
  if (passport && !PASSPORT_SLUG_RE.test(passport)) {
    return { ok: false, error: 'invalid token' };
  }
  const signingInput = `${nonce}.${exp}.${passportPart}`;
  const expectedSig = crypto.createHmac('sha256', secret).update(signingInput).digest('base64url');
  const sigBuf = Buffer.from(sig, 'base64url');
  const expectedBuf = Buffer.from(expectedSig, 'base64url');
  if (sigBuf.length !== expectedBuf.length) {
    return { ok: false, error: 'invalid token' };
  }
  if (!crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return { ok: false, error: 'invalid token' };
  }
  return { ok: true, nonce, exp, passport };
}

module.exports = { createInviteToken, verifyInviteToken, PASSPORT_SLUG_RE };
