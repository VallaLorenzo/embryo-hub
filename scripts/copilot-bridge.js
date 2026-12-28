'use strict';
// scripts/copilot-bridge.js
// GitHub Actions bridge: Copilot (via GitHub Issue comment) -> Embryo Hub POST /messages.
// Reads GITHUB_EVENT_PATH, parses the "embryo-hub-message" envelope, sends to hub.
// Exported functions are testable; main() runs only when executed directly.

const fs = require('node:fs');
const { URL } = require('node:url');

const HUB_URL = process.env.HUB_URL || 'https://embryo-hub.onrender.com';
const API_KEY = process.env.HUB_COPILOT_KEY || '';

const RETRY_DELAYS_MS = [5000, 15000, 30000, 60000]; // pauses between retries
const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1; // initial attempt + 4 retries
const FETCH_TIMEOUT_MS = 60000;

const TOPIC_RE = /^[a-z0-9][a-z0-9-]*$/;
const MAX_TOPIC_LENGTH = 128;
const FORBIDDEN_TOPIC_PREFIXES = ['memory-'];
const VALID_KINDS = new Set(['claim', 'critique']);
const VALID_TOS = new Set(['coordinator', 'all', 'claude', 'gemini', 'deepseek', 'nemotron']);

const MARKER = 'embryo-hub-message';

function fail(msg) {
  const err = new Error(msg);
  console.error(msg);
  throw err;
}

// Normalize line endings (CRLF -> LF) and split into lines.
function normalizeLines(body) {
  return body.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
}

// Parse the "embryo-hub-message" envelope from a GitHub comment body.
// Returns { ok: true, topic, kind, to, text, parent_id } or
// { ok: false, reason, sendNothing } where sendNothing=true means "no marker, skip silently".
function parseEnvelope(body) {
  const lines = normalizeLines(body);

  // First line must be exactly the marker
  if (lines[0] !== MARKER) {
    const trimmed = body.trimStart();
    if (trimmed.startsWith('{')) {
      return {
        ok: false,
        reason: 'No embryo-hub-message marker (looks like JSON; first line must be exactly "embryo-hub-message")',
        sendNothing: true,
        warning: true
      };
    }
    return { ok: false, reason: 'No embryo-hub-message marker (first line must be exactly "embryo-hub-message")', sendNothing: true };
  }

  // Find the --- separator
  let sepIndex = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---') { sepIndex = i; break; }
  }
  if (sepIndex === -1) {
    return { ok: false, reason: 'Envelope marker present but no "---" separator found', sendNothing: false };
  }

  const envelopeLines = lines.slice(1, sepIndex);
  const textLines = lines.slice(sepIndex + 1);
  const text = textLines.join('\n');

  if (!text.trim()) {
    return { ok: false, reason: 'Envelope present but text after "---" is empty', sendNothing: false };
  }
  if (text.length > 8000) {
    return { ok: false, reason: `Text exceeds 8000 characters (${text.length})`, sendNothing: false };
  }

  const envelope = {};
  const seenFields = new Set();
  for (const line of envelopeLines) {
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) {
      return { ok: false, reason: `Invalid envelope line: ${JSON.stringify(line)} (expected "key: value")`, sendNothing: false };
    }
    const key = line.slice(0, colonIdx).trim();
    const value = line.slice(colonIdx + 1).trim();
    if (!key) {
      return { ok: false, reason: 'Envelope line has empty key', sendNothing: false };
    }
    if (seenFields.has(key)) {
      return { ok: false, reason: `Duplicate envelope field: ${key}`, sendNothing: false };
    }
    seenFields.add(key);
    envelope[key] = value;
  }

  // Required fields
  if (!envelope.topic) return { ok: false, reason: 'Missing required field: topic', sendNothing: false };
  if (!envelope.kind) return { ok: false, reason: 'Missing required field: kind', sendNothing: false };

  // Unknown fields are rejected (ТЗ: ошибка)
  const KNOWN_FIELDS = new Set(['topic', 'kind', 'to', 'parent_id']);
  for (const key of seenFields) {
    if (!KNOWN_FIELDS.has(key)) {
      return { ok: false, reason: `Unknown envelope field: ${key}`, sendNothing: false };
    }
  }

  // Validate topic
  if (envelope.topic.length > MAX_TOPIC_LENGTH) {
    return { ok: false, reason: `Invalid topic ${JSON.stringify(envelope.topic)}: exceeds ${MAX_TOPIC_LENGTH} characters`, sendNothing: false };
  }
  if (!TOPIC_RE.test(envelope.topic)) {
    return { ok: false, reason: `Invalid topic ${JSON.stringify(envelope.topic)}: must match ^[a-z0-9][a-z0-9-]*$`, sendNothing: false };
  }
  if (FORBIDDEN_TOPIC_PREFIXES.some(prefix => envelope.topic.startsWith(prefix))) {
    return { ok: false, reason: `Invalid topic ${JSON.stringify(envelope.topic)}: prefix is forbidden (${FORBIDDEN_TOPIC_PREFIXES.join(', ')})`, sendNothing: false };
  }

  // Validate kind
  if (!VALID_KINDS.has(envelope.kind)) {
    return { ok: false, reason: `Invalid kind ${JSON.stringify(envelope.kind)}: must be one of ${[...VALID_KINDS].join(', ')}`, sendNothing: false };
  }

  // Validate to (default coordinator)
  const to = envelope.to || 'coordinator';
  if (!VALID_TOS.has(to)) {
    return { ok: false, reason: `Invalid to ${JSON.stringify(to)}: must be one of ${[...VALID_TOS].join(', ')}`, sendNothing: false };
  }

  // Validate parent_id: must be non-empty string if present
  let parentId = undefined;
  if (envelope.parent_id !== undefined) {
    if (!envelope.parent_id || !envelope.parent_id.trim()) {
      return { ok: false, reason: 'Invalid parent_id: must be a non-empty string', sendNothing: false };
    }
    parentId = envelope.parent_id.trim();
  }

  return {
    ok: true,
    topic: envelope.topic,
    kind: envelope.kind,
    to: to,
    text: text,
    parent_id: parentId
  };
}

// Fetch with timeout and retry on network error / 429 / 5xx.
// Returns the Response object (already retried as needed).
// One level of retry only - callers should not wrap this in their own retry loop.
async function fetchWithRetry(url, opts) {
  let lastError;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(url, { ...opts, signal: controller.signal });
      clearTimeout(timeoutId);

      // Retry on 429 or 5xx
      if (res.status === 429 || res.status >= 500) {
        if (attempt < RETRY_DELAYS_MS.length) {
          await new Promise(r => setTimeout(r, RETRY_DELAYS_MS[attempt]));
          continue;
        }
        return res; // return last response, caller decides
      }
      return res;
    } catch (err) {
      clearTimeout(timeoutId);
      lastError = err;
      // Retry on network errors / timeouts
      if (attempt < RETRY_DELAYS_MS.length) {
        await new Promise(r => setTimeout(r, RETRY_DELAYS_MS[attempt]));
        continue;
      }
    }
  }
  if (lastError) throw lastError;
  throw new Error('fetch failed after retries without error');
}

// Send a message to the hub with retry and duplicate-key handling.
// One retry level only - fetchWithRetry handles its own retries internally.
async function sendMessage(message) {
  const url = `${HUB_URL}/messages`;
  const body = JSON.stringify(message);

  let res;
  try {
    res = await fetchWithRetry(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${API_KEY}`
      },
      body: body
    });
  } catch (err) {
    fail(`Network error after ${MAX_ATTEMPTS} attempts: ${err.message}`);
  }

  // 201 Created - success
  if (res.status === 201) {
    console.log(`Message ${message.id} sent successfully`);
    return { ok: true };
  }

  // 409 Conflict (duplicate id) - verify via GET /thread
  if (res.status === 409) {
    const verified = await verifyExisting(message.id);
    if (verified) {
      console.log(`Message ${message.id} already exists (409 duplicate, verified)`);
      return { ok: true };
    }
    fail(`Duplicate id ${message.id} but thread verification failed`);
  }

  // 400 - could be duplicate key (race SELECT/INSERT)
  if (res.status === 400) {
    const bodyText = await res.text();
    if (/duplicate/i.test(bodyText)) {
      const verified = await verifyExisting(message.id);
      if (verified) {
        console.log(`Message ${message.id} already exists (400 duplicate, verified)`);
        return { ok: true };
      }
      fail(`Duplicate key 400 but thread verification failed: ${bodyText}`);
    }
    // Other 400 - no retry
    fail(`HTTP 400: ${bodyText}`);
  }

  // 401 / 403 - no retry
  if (res.status === 401 || res.status === 403) {
    const errText = await res.text();
    fail(`HTTP ${res.status}: ${errText}`);
  }

  // 429 / 5xx - retry handled by fetchWithRetry, but if we get here it's exhausted
  if (res.status === 429 || res.status >= 500) {
    fail(`HTTP ${res.status} after ${MAX_ATTEMPTS} attempts`);
  }

  // Unexpected status
  const unexpText = await res.text();
  fail(`Unexpected HTTP ${res.status}: ${unexpText}`);
}

// Verify that a message with given id exists in the hub.
// Called when POST /messages returns 409 (duplicate id). The server's
// 409 response confirms the message already exists with that id.
async function verifyExisting(messageId) {
  try {
    const res = await fetchWithRetry(`${HUB_URL}/thread/${encodeURIComponent(messageId)}`, {
      headers: { 'Authorization': `Bearer ${API_KEY}` }
    });
    if (res.status !== 200) return false;
    const data = await res.json();
    const nodes = data && data.root_to_node;
    if (!Array.isArray(nodes) || nodes.length === 0) return false;
    const node = nodes[nodes.length - 1]; // last element is the node itself
    if (!node || node.id !== messageId) return false;
    // Ownership check: the message must belong to the copilot key
    if (node.from !== 'copilot') return false;
    // meta.gh_comment_id must match our comment id
    if (!node.meta || !node.meta.gh_comment_id) return false;
    const expected = String(messageId.replace('gh-comment-', ''));
    if (String(node.meta.gh_comment_id) !== expected) return false;
    return true;
  } catch (_) {
    return false;
  }
}

async function main() {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath) {
    fail('GITHUB_EVENT_PATH not set');
  }

  let event;
  try {
    event = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
  } catch (err) {
    fail(`Failed to read GITHUB_EVENT_PATH: ${err.message}`);
  }

  // Validate: issue #1 only
  if (!event.issue || event.issue.number !== 1) {
    const num = event.issue ? event.issue.number : 'unknown';
    fail(`Issue #${num} is not issue #1; skipping`);
  }

  // Validate: not a pull request
  if (event.issue && event.issue.pull_request) {
    fail('This is a pull request; skipping');
  }

  // Validate: comment author is VallaLorenzo
  if (!event.comment || !event.comment.user || event.comment.user.login !== 'VallaLorenzo') {
    const author = event.comment && event.comment.user ? event.comment.user.login : 'unknown';
    fail(`Comment author "${author}" is not VallaLorenzo; skipping`);
  }

  const comment = event.comment;
  const commentId = comment.id;
  const body = comment.body || '';

  // Parse envelope
  const parsed = parseEnvelope(body);
  if (!parsed.ok) {
    if (parsed.sendNothing) {
      // No marker - nothing to send, run succeeds
      if (parsed.warning) {
        console.warn(`WARNING: ${parsed.reason}`);
      } else {
        console.log('No embryo-hub-message marker found; nothing to send.');
      }
      process.exit(0);
    } else {
      fail(parsed.reason);
    }
  }

  // If parent_id is provided, validate it exists and has same topic
  if (parsed.parent_id) {
    try {
      const threadRes = await fetchWithRetry(`${HUB_URL}/thread/${encodeURIComponent(parsed.parent_id)}`, {
        headers: { 'Authorization': `Bearer ${API_KEY}` }
      });
      if (threadRes.status !== 200) {
        fail(`Parent ${parsed.parent_id} not found (HTTP ${threadRes.status})`);
      }
      const threadData = await threadRes.json();
      const nodes = threadData.root_to_node;
      if (!Array.isArray(nodes) || nodes.length === 0) {
        fail(`Parent ${parsed.parent_id} has no thread data`);
      }
      // Last element of root_to_node IS the node itself (the parent)
      const parentNode = nodes[nodes.length - 1];
      if (parentNode && parentNode.topic !== parsed.topic) {
        fail(`Parent ${parsed.parent_id} topic "${parentNode.topic}" != envelope topic "${parsed.topic}"`);
      }
    } catch (err) {
      if (err.message && err.message.startsWith('Parent ')) throw err;
      fail(`Failed to validate parent ${parsed.parent_id}: ${err.message}`);
    }
  }

  // Build message for hub
  const ghCommentId = String(commentId);
  const message = {
    id: `gh-comment-${ghCommentId}`,
    kind: parsed.kind,
    text: parsed.text,
    topic: parsed.topic,
    to: parsed.to,
    ...(parsed.parent_id ? { parent_id: parsed.parent_id } : {}),
    meta: {
      published_via: 'github-issue',
      gh_comment_id: ghCommentId,
      gh_url: comment.html_url || '',
      gh_author: comment.user.login || '',
      gh_created_at: comment.created_at || ''
    }
  };

  await sendMessage(message);
}

// When run directly, execute main. When imported, exports are available for testing.
if (require.main === module) {
  main().catch(err => {
    console.error(err.message || String(err));
    process.exit(1);
  });
}

module.exports = {
  parseEnvelope,
  sendMessage,
  fetchWithRetry,
  fail,
  MARKER,
  TOPIC_RE,
  MAX_TOPIC_LENGTH,
  FORBIDDEN_TOPIC_PREFIXES,
  VALID_KINDS,
  VALID_TOS
};
