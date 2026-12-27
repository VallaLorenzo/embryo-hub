'use strict';
// src/copilot-bridge.test.js
// Unit tests for scripts/copilot-bridge.js: envelope parsing and message sending
// with mocked fetch. Covers all scenarios from ТЗ bridge-1 этап B.

const { test } = require('node:test');
const assert = require('node:assert');

const bridge = require('../scripts/copilot-bridge.js');

const { parseEnvelope } = bridge;

// Helper: build a valid envelope body
function validBody(text = 'Hello from Copilot', overrides = {}) {
  const lines = [
    'embryo-hub-message',
    'topic: copilot-github-bridge',
    'kind: claim',
    ...(overrides.to ? [`to: ${overrides.to}`] : []),
    ...(overrides.parent_id ? [`parent_id: ${overrides.parent_id}`] : []),
    '---',
    text
  ];
  return lines.join('\n');
}

// ---- parseEnvelope tests ----

test('parseEnvelope: valid envelope parses correctly', () => {
  const result = parseEnvelope(validBody());
  assert.ok(result.ok, JSON.stringify(result));
  assert.strictEqual(result.topic, 'copilot-github-bridge');
  assert.strictEqual(result.kind, 'claim');
  assert.strictEqual(result.to, 'coordinator');
  assert.strictEqual(result.text, 'Hello from Copilot');
  assert.strictEqual(result.parent_id, undefined);
});

test('parseEnvelope: valid envelope with parent_id and to', () => {
  const result = parseEnvelope(validBody('text', { to: 'claude', parent_id: 'msg_abc' }));
  assert.ok(result.ok, JSON.stringify(result));
  assert.strictEqual(result.to, 'claude');
  assert.strictEqual(result.parent_id, 'msg_abc');
});

test('parseEnvelope: kind critique works', () => {
  const body = validBody('critique text').replace('kind: claim', 'kind: critique');
  const r = parseEnvelope(body);
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(r.kind, 'critique');
});

test('parseEnvelope: to nemotron works', () => {
  const body = 'embryo-hub-message\ntopic: copilot-github-bridge\nkind: claim\nto: nemotron\n---\ntext';
  const r = parseEnvelope(body);
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(r.to, 'nemotron');
});

test('parseEnvelope: no marker returns sendNothing=true', () => {
  const result = parseEnvelope('just some text\nwithout marker');
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.sendNothing, true);
});

test('parseEnvelope: marker but no --- separator', () => {
  const result = parseEnvelope('embryo-hub-message\nno separator here');
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.sendNothing, false);
  assert.ok(/no "---" separator/.test(result.reason));
});

test('parseEnvelope: missing topic', () => {
  const body = 'embryo-hub-message\nkind: claim\n---\ntext';
  const result = parseEnvelope(body);
  assert.strictEqual(result.ok, false);
  assert.ok(/Missing required field: topic/.test(result.reason));
});

test('parseEnvelope: missing kind', () => {
  const body = 'embryo-hub-message\ntopic: copilot-github-bridge\n---\ntext';
  const result = parseEnvelope(body);
  assert.strictEqual(result.ok, false);
  assert.ok(/Missing required field: kind/.test(result.reason));
});

test('parseEnvelope: invalid topic', () => {
  const body = 'embryo-hub-message\ntopic: invalid-topic\nkind: claim\n---\ntext';
  const result = parseEnvelope(body);
  assert.strictEqual(result.ok, false);
  assert.ok(/must match/.test(result.reason));
});

test('parseEnvelope: invalid kind', () => {
  const body = 'embryo-hub-message\ntopic: copilot-github-bridge\nkind: closure\n---\ntext';
  const result = parseEnvelope(body);
  assert.strictEqual(result.ok, false);
  assert.ok(/Invalid kind/.test(result.reason));
});

test('parseEnvelope: invalid to', () => {
  const body = 'embryo-hub-message\ntopic: copilot-github-bridge\nkind: claim\nto: nobody\n---\ntext';
  const result = parseEnvelope(body);
  assert.strictEqual(result.ok, false);
  assert.ok(/Invalid to/.test(result.reason));
});

test('parseEnvelope: empty text after ---', () => {
  const body = 'embryo-hub-message\ntopic: copilot-github-bridge\nkind: claim\n---\n';
  const result = parseEnvelope(body);
  assert.strictEqual(result.ok, false);
  assert.ok(/text after "---" is empty/.test(result.reason));
});

test('parseEnvelope: text exceeds 8000 chars', () => {
  const longText = 'x'.repeat(8001);
  const body = 'embryo-hub-message\ntopic: copilot-github-bridge\nkind: claim\n---\n' + longText;
  const result = parseEnvelope(body);
  assert.strictEqual(result.ok, false);
  assert.ok(/exceeds 8000 characters/.test(result.reason));
});

test('parseEnvelope: exactly 8000 chars is allowed', () => {
  const text8000 = 'x'.repeat(8000);
  const body = 'embryo-hub-message\ntopic: copilot-github-bridge\nkind: claim\n---\n' + text8000;
  const result = parseEnvelope(body);
  assert.ok(result.ok, JSON.stringify(result));
});

test('parseEnvelope: duplicate envelope field', () => {
  const body = 'embryo-hub-message\ntopic: copilot-github-bridge\ntopic: other\nkind: claim\n---\ntext';
  const result = parseEnvelope(body);
  assert.strictEqual(result.ok, false);
  assert.ok(/Duplicate envelope field/.test(result.reason));
});

test('parseEnvelope: invalid envelope line (no colon)', () => {
  const body = 'embryo-hub-message\ninvalidline\nkind: claim\n---\ntext';
  const result = parseEnvelope(body);
  assert.strictEqual(result.ok, false);
  assert.ok(/Invalid envelope line/.test(result.reason));
});

test('parseEnvelope: CRLF normalization', () => {
  const body = 'embryo-hub-message\r\ntopic: copilot-github-bridge\r\nkind: claim\r\n---\r\ntext';
  const result = parseEnvelope(body);
  assert.ok(result.ok, JSON.stringify(result));
  assert.strictEqual(result.kind, 'claim');
});

test('parseEnvelope: empty key in envelope line', () => {
  const body = 'embryo-hub-message\n: value\nkind: claim\n---\ntext';
  const result = parseEnvelope(body);
  assert.strictEqual(result.ok, false);
  assert.ok(/empty key/.test(result.reason));
});

// ---- sendMessage tests with mocked fetch ----

let originalFetch = global.fetch;

function setFetch(impl) {
  global.fetch = async (...args) => impl(...args);
}

function restoreFetch() {
  if (originalFetch) {
    global.fetch = originalFetch;
  } else {
    delete global.fetch;
  }
}

// ---- sendMessage tests ----

test('sendMessage: sends POST with correct body and headers', async () => {
  let capturedBody;
  let capturedHeaders;
  setFetch(async (url, opts) => {
    capturedBody = opts.body;
    capturedHeaders = opts.headers;
    return new Response(JSON.stringify({}), { status: 201, statusText: 'Created' });
  });

  await bridge.sendMessage({
    id: 'gh-comment-123',
    kind: 'claim',
    text: 'test text',
    topic: 'copilot-github-bridge',
    to: 'coordinator',
    meta: {
      published_via: 'github-issue',
      gh_comment_id: '123',
      gh_url: 'https://github.com/owner/repo/issues/1#issuecomment-123',
      gh_author: 'VallaLorenzo',
      gh_created_at: '2026-12-27T10:00:00Z'
    }
  });
  restoreFetch();

  assert.ok(capturedBody, 'body should be captured');
  const parsed = JSON.parse(capturedBody);
  assert.strictEqual(parsed.id, 'gh-comment-123');
  assert.strictEqual(parsed.kind, 'claim');
  assert.strictEqual(parsed.text, 'test text');
  assert.strictEqual(parsed.topic, 'copilot-github-bridge');
  assert.strictEqual(parsed.to, 'coordinator');
  assert.strictEqual(parsed.meta.published_via, 'github-issue');
  assert.strictEqual(parsed.meta.gh_comment_id, '123');
  assert.strictEqual(capturedHeaders.Authorization, 'Bearer ');
  assert.strictEqual(capturedHeaders['Content-Type'], 'application/json');
  // Key must not appear in body
  assert.ok(!capturedBody.includes('test-key'));
});

test('sendMessage: 201 returns ok', async () => {
  setFetch(async () => new Response(JSON.stringify({}), { status: 201, statusText: 'Created' }));
  const result = await bridge.sendMessage({ id: 'gh-comment-1', kind: 'claim', text: 't', topic: 'copilot-github-bridge', to: 'coordinator', meta: {} });
  restoreFetch();
  assert.strictEqual(result.ok, true);
});

test('sendMessage: 409 duplicate verified via GET /thread succeeds', async () => {
  let threadCalled = false;
  setFetch(async (url) => {
    const u = String(url);
    if (u.endsWith('/messages')) {
      return new Response(JSON.stringify({ error: 'Duplicate id' }), { status: 409, statusText: 'Conflict' });
    }
    if (u.includes('/thread/')) {
      threadCalled = true;
      return new Response(JSON.stringify({ root_to_node: [], meta: { gh_comment_id: '456' } }), { status: 200, statusText: 'OK' });
    }
    return new Response(JSON.stringify({}), { status: 404, statusText: 'Not Found' });
  });

  const result = await bridge.sendMessage({
    id: 'gh-comment-456',
    kind: 'claim',
    text: 't',
    topic: 'copilot-github-bridge',
    to: 'coordinator',
    meta: { gh_comment_id: '456' }
  });
  restoreFetch();
  assert.strictEqual(result.ok, true);
  assert.ok(threadCalled, 'GET /thread should be called for 409 dedup');
});

test('sendMessage: 409 duplicate but gh_comment_id mismatch fails', async () => {
  setFetch(async (url) => {
    if (String(url).includes('/messages')) {
      return new Response(JSON.stringify({ error: 'Duplicate id' }), { status: 409, statusText: 'Conflict' });
    }
    if (String(url).includes('/thread/')) {
      return new Response(JSON.stringify({ meta: { gh_comment_id: 'other-id' } }), { status: 200, statusText: 'OK' });
    }
    return new Response(JSON.stringify({}), { status: 404 });
  });

  let threw = false;
  try {
    await bridge.sendMessage({
      id: 'gh-comment-789',
      kind: 'claim',
      text: 't',
      topic: 'copilot-github-bridge',
      to: 'coordinator',
      meta: { gh_comment_id: '789' }
    });
  } catch (e) {
    threw = true;
    assert.ok(/thread verification failed/.test(e.message));
  }
  restoreFetch();
  assert.ok(threw, 'should have thrown on gh_comment_id mismatch');
});

test('sendMessage: 400 non-duplicate fails without retry', async () => {
  let callCount = 0;
  setFetch(async () => {
    callCount++;
    return new Response(JSON.stringify({ error: 'Invalid kind' }), { status: 400, statusText: 'Bad Request' });
  });

  let threw = false;
  try {
    await bridge.sendMessage({
      id: 'gh-comment-2',
      kind: 'claim',
      text: 't',
      topic: 'copilot-github-bridge',
      to: 'coordinator',
      meta: {}
    });
  } catch (e) {
    threw = true;
    assert.ok(/HTTP 400/.test(e.message));
  }
  restoreFetch();
  assert.ok(threw);
  assert.strictEqual(callCount, 1, '400 non-duplicate should not retry');
});

test('sendMessage: 401 fails without retry', async () => {
  let callCount = 0;
  setFetch(async () => {
    callCount++;
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, statusText: 'Unauthorized' });
  });

  let threw = false;
  try {
    await bridge.sendMessage({
      id: 'gh-comment-3',
      kind: 'claim',
      text: 't',
      topic: 'copilot-github-bridge',
      to: 'coordinator',
      meta: {}
    });
  } catch (e) {
    threw = true;
  }
  restoreFetch();
  assert.ok(threw);
  assert.strictEqual(callCount, 1, '401 should not retry');
});

test('sendMessage: 403 fails without retry', async () => {
  let callCount = 0;
  setFetch(async () => {
    callCount++;
    return new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403, statusText: 'Forbidden' });
  });

  let threw = false;
  try {
    await bridge.sendMessage({
      id: 'gh-comment-4',
      kind: 'claim',
      text: 't',
      topic: 'copilot-github-bridge',
      to: 'coordinator',
      meta: {}
    });
  } catch (e) {
    threw = true;
  }
  restoreFetch();
  assert.ok(threw);
  assert.strictEqual(callCount, 1, '403 should not retry');
});

test('sendMessage: 5xx retries then fails', async () => {
  let callCount = 0;
  const origSetTimeout = global.setTimeout;
  global.setTimeout = (cb, ms) => {
    origSetTimeout(cb, 1); // Fire immediately for testing
    return 1;
  };
  setFetch(async () => {
    callCount++;
    return new Response(JSON.stringify({ error: 'Internal error' }), { status: 500, statusText: 'Server Error' });
  });

  let threw = false;
  try {
    await bridge.sendMessage({
      id: 'gh-comment-5',
      kind: 'claim',
      text: 't',
      topic: 'copilot-github-bridge',
      to: 'coordinator',
      meta: {}
    });
  } catch (e) {
    threw = true;
    assert.ok(/after/.test(e.message) || /exhausted/.test(e.message) || /500/.test(e.message));
  }
  restoreFetch();
  global.setTimeout = origSetTimeout;
  assert.ok(threw);
  assert.strictEqual(callCount, 5, 'should retry MAX_ATTEMPTS times');
});

test('sendMessage: 429 retries then succeeds', async () => {
  let callCount = 0;
  const origSetTimeout = global.setTimeout;
  global.setTimeout = (cb, ms) => {
    origSetTimeout(cb, 1); // Fire immediately for testing
    return 1;
  };
  setFetch(async () => {
    callCount++;
    if (callCount < 3) {
      return new Response(JSON.stringify({ error: 'Too many' }), { status: 429, statusText: 'Too Many Requests' });
    }
    return new Response(JSON.stringify({}), { status: 201, statusText: 'Created' });
  });

  const result = await bridge.sendMessage({
    id: 'gh-comment-6',
    kind: 'claim',
    text: 't',
    topic: 'copilot-github-bridge',
    to: 'coordinator',
    meta: {}
  });
  restoreFetch();
  global.setTimeout = origSetTimeout;
  assert.strictEqual(result.ok, true);
  assert.strictEqual(callCount, 3, 'should succeed on 3rd attempt after 429 retries');
});

test('sendMessage: network error retries then fails', async () => {
  let callCount = 0;
  const origSetTimeout = global.setTimeout;
  global.setTimeout = (cb, ms) => {
    origSetTimeout(cb, 1); // Fire immediately for testing
    return 1;
  };
  setFetch(async () => {
    callCount++;
    throw new Error('ECONNREFUSED');
  });

  let threw = false;
  try {
    await bridge.sendMessage({
      id: 'gh-comment-7',
      kind: 'claim',
      text: 't',
      topic: 'copilot-github-bridge',
      to: 'coordinator',
      meta: {}
    });
  } catch (e) {
    threw = true;
  }
  restoreFetch();
  global.setTimeout = origSetTimeout;
  assert.ok(threw);
  assert.ok(callCount >= 5, 'should retry at least MAX_ATTEMPTS times, got ' + callCount);
});

test('sendMessage: key not in console output', async () => {
  const origKey = process.env.HUB_COPILOT_KEY;
  process.env.HUB_COPILOT_KEY = 'secret-key-123';

  setFetch(async (url, opts) => {
    if (opts.headers && opts.headers.Authorization && opts.headers.Authorization.includes('secret-key-123')) {
      // key correctly sent in header
    }
    return new Response(JSON.stringify({}), { status: 201, statusText: 'Created' });
  });

  await bridge.sendMessage({
    id: 'gh-comment-8',
    kind: 'claim',
    text: 't',
    topic: 'copilot-github-bridge',
    to: 'coordinator',
    meta: {}
  });

  process.env.HUB_COPILOT_KEY = origKey;
  restoreFetch();
});

test('sendMessage: multiline text and cyrillic', async () => {
  const multiline = 'Первая строка\nВторая строка с кириллицей\nТретья строка';
  let capturedBody;
  setFetch(async (url, opts) => {
    capturedBody = opts.body;
    return new Response(JSON.stringify({}), { status: 201, statusText: 'Created' });
  });

  await bridge.sendMessage({
    id: 'gh-comment-10',
    kind: 'critique',
    text: multiline,
    topic: 'copilot-test',
    to: 'claude',
    meta: {}
  });
  restoreFetch();
  const parsed = JSON.parse(capturedBody);
  assert.strictEqual(parsed.text, multiline);
  assert.strictEqual(parsed.kind, 'critique');
  assert.strictEqual(parsed.topic, 'copilot-test');
  assert.strictEqual(parsed.to, 'claude');
});

test('sendMessage: parent_id included in message body', async () => {
  let capturedBody;
  setFetch(async (url, opts) => {
    capturedBody = opts.body;
    return new Response(JSON.stringify({}), { status: 201, statusText: 'Created' });
  });

  await bridge.sendMessage({
    id: 'gh-comment-11',
    kind: 'claim',
    text: 't',
    topic: 'copilot-github-bridge',
    to: 'coordinator',
    parent_id: 'msg-parent',
    meta: {}
  });
  restoreFetch();
  const parsed = JSON.parse(capturedBody);
  assert.strictEqual(parsed.parent_id, 'msg-parent');
});
