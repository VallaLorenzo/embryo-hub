'use strict';
// Black-box tests for operational state API (S2): real src/server.js as a child
// process with pg replaced by the in-memory stub; REST and MCP over HTTP.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const KEYS = JSON.stringify([
  { id: 'reader', passport: 'reader', aliases: [], key: 'ak_reader.SECRETREADER', scopes: ['read'], expires_at: null },
  { id: 'writer', passport: 'writer', aliases: [], key: 'ak_writer.SECRETWRITER', scopes: ['read', 'write', 'write:state'], expires_at: null },
  { id: 'beta', passport: 'beta', aliases: [], key: 'ak_beta.SECRETBETA', scopes: ['read', 'write'], expires_at: null },
  { id: 'boss', passport: 'boss', aliases: [], key: 'ak_boss.SECRETBOSS', scopes: ['read', 'write', 'write:state', 'admin:coordinator'], expires_at: null },
  { id: 'limited', passport: 'limited', aliases: [], key: 'ak_limited.SECRETLIMITED', scopes: ['read', 'write', 'write:state'], allowed_kinds: ['critique'], expires_at: null }
]);
const AUTH_READER = 'Bearer ak_reader.SECRETREADER';
const AUTH_WRITER = 'Bearer ak_writer.SECRETWRITER';
const AUTH_BETA = 'Bearer ak_beta.SECRETBETA';
const AUTH_BOSS = 'Bearer ak_boss.SECRETBOSS';
const AUTH_LIMITED = 'Bearer ak_limited.SECRETLIMITED';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    s.on('error', reject);
  });
}

async function startServer(env) {
  const port = await freePort();
  const clean = {
    PATH: process.env.PATH, PORT: String(port),
    AUTH_KEYS: '', COORDINATOR_API_KEY: '', HUB_ALLOW_OPEN: '', DATABASE_URL: '', INVITE_SECRET: '',
    ...env
  };
  const child = spawn(process.execPath, [
    '--require', path.join(ROOT, 'src/test-support/stub-pg.js'),
    path.join(ROOT, 'src/server.js')
  ], { cwd: ROOT, env: clean, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += d; });
  const state = { exited: false };
  child.on('exit', () => { state.exited = true; });
  const deadline = Date.now() + 8000;
  while (!/listening/.test(out) && !state.exited && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
  assert.ok(/listening/.test(out) && !state.exited, 'server did not start: ' + out);
  return { port, state, out: () => out, stop: () => new Promise(r => { if (state.exited) return r(); child.on('exit', r); child.kill(); }) };
}

async function call(srv, method, url, { auth, body, headers, rawBody } = {}) {
  const h = { ...(auth ? { Authorization: auth } : {}) };
  let payload;
  if (rawBody !== undefined) {
    payload = rawBody;
    h['Content-Type'] = 'application/json';
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    h['Content-Type'] = 'application/json';
  }
  Object.assign(h, headers || {});
  const res = await fetch(`http://127.0.0.1:${srv.port}${url}`, { method, headers: h, body: payload });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* not json */ }
  return { status: res.status, json, text, contentType: res.headers.get('content-type') || '' };
}

const postState = (srv, auth, body, opts) => call(srv, 'POST', '/state', { auth, body, ...(opts || {}) });
const postStateDelete = (srv, auth, body, opts) => call(srv, 'POST', '/state/delete', { auth, body, ...(opts || {}) });
const getState = (srv, auth, query, opts) => call(srv, 'GET', '/state' + (query ? '?' + query : ''), { auth, ...(opts || {}) });

function mcpCall(srv, agent, auth, method, params) {
  return call(srv, 'POST', `/mcp/${agent}`, {
    auth,
    headers: { Accept: 'application/json, text/event-stream' },
    body: { jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }
  });
}
const mcpTool = (srv, agent, auth, name, args) =>
  mcpCall(srv, agent, auth, 'tools/call', { name, arguments: args || {} });

function toolResult(r) {
  const result = (r.json && r.json.result) || {};
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content[0] && typeof content[0].text === 'string' ? content[0].text : '';
  let payload = null;
  try { payload = JSON.parse(text); } catch (_) { /* not json */ }
  return { isError: !!result.isError, text, json: payload };
}

let srv;
before(async () => { srv = await startServer({ AUTH_KEYS: KEYS }); });
after(async () => { if (srv) await srv.stop(); });

test('state: no key -> 401 JSON on REST and MCP (GET /state is not static)', async () => {
  const getRes = await getState(srv, undefined, '');
  assert.strictEqual(getRes.status, 401);
  assert.match(getRes.contentType, /application\/json/);
  assert.ok(getRes.json && getRes.json.error);

  const postRes = await postState(srv, undefined, { scope: 'personal', namespace: 'vars', key: 'x', value: 1, expected_version: 0 });
  assert.strictEqual(postRes.status, 401);
  assert.ok(postRes.json && postRes.json.error);

  const delRes = await postStateDelete(srv, undefined, { scope: 'personal', namespace: 'vars', key: 'x' });
  assert.strictEqual(delRes.status, 401);

  const mcpRes = await mcpTool(srv, 'reader', undefined, 'hub_state_get', {});
  assert.strictEqual(mcpRes.status, 401);
});

test('GET /state returns compact JSON for any authorized key', async () => {
  const res = await getState(srv, AUTH_READER, '');
  assert.strictEqual(res.status, 200);
  assert.match(res.contentType, /application\/json/);
  assert.ok(res.json && Array.isArray(res.json.items));
  assert.strictEqual(res.json.has_more, false);
  assert.strictEqual(res.json.next, null);
  assert.ok(!res.text.includes('\n'), 'state response must be compact JSON');

  const res2 = await getState(srv, AUTH_READER, 'scope=global&namespace=status');
  assert.strictEqual(res2.status, 200);
  assert.ok(Array.isArray(res2.json.items));
  assert.ok(!res2.text.includes('\n'));
});

test('REST personal state: create, read, CAS conflict, update, delete (compact output)', async () => {
  const created = await postState(srv, AUTH_WRITER, {
    scope: 'personal', namespace: 'vars', key: 'r-note', value: { n: 1 }, expected_version: 0
  });
  assert.strictEqual(created.status, 200);
  assert.strictEqual(created.json.version, 1);
  assert.deepStrictEqual(created.json.value, { n: 1 });
  assert.ok(!created.text.includes('\n'));

  const read = await getState(srv, AUTH_WRITER, 'scope=personal&namespace=vars&key=r-note');
  assert.strictEqual(read.status, 200);
  assert.deepStrictEqual(read.json.missing, []);
  assert.strictEqual(read.json.items.length, 1);
  assert.deepStrictEqual(read.json.items[0].value, { n: 1 });

  const conflictCreate = await postState(srv, AUTH_WRITER, {
    scope: 'personal', namespace: 'vars', key: 'r-note', value: { n: 9 }, expected_version: 0
  });
  assert.strictEqual(conflictCreate.status, 409);
  assert.strictEqual(conflictCreate.json.code, 'conflict');
  assert.strictEqual(conflictCreate.json.current_version, 1);
  assert.ok(!conflictCreate.text.includes('\n'));

  const conflictUpdate = await postState(srv, AUTH_WRITER, {
    scope: 'personal', namespace: 'vars', key: 'r-note', value: { n: 2 }, expected_version: 0
  });
  assert.strictEqual(conflictUpdate.status, 409);
  assert.strictEqual(conflictUpdate.json.current_version, 1);

  const updated = await postState(srv, AUTH_WRITER, {
    scope: 'personal', namespace: 'vars', key: 'r-note', value: { n: 2 }, expected_version: 1
  });
  assert.strictEqual(updated.status, 200);
  assert.strictEqual(updated.json.version, 2);

  const delConflict = await postStateDelete(srv, AUTH_WRITER, {
    scope: 'personal', namespace: 'vars', key: 'r-note', expected_version: 1
  });
  assert.strictEqual(delConflict.status, 409);
  assert.strictEqual(delConflict.json.code, 'conflict');
  assert.strictEqual(delConflict.json.current_version, 2);

  const deleted = await postStateDelete(srv, AUTH_WRITER, {
    scope: 'personal', namespace: 'vars', key: 'r-note', expected_version: 2
  });
  assert.strictEqual(deleted.status, 200);
  assert.strictEqual(deleted.json.deleted, true);
  assert.strictEqual(deleted.json.version, 3);

  const after = await getState(srv, AUTH_WRITER, 'scope=personal&namespace=vars&key=r-note');
  assert.strictEqual(after.status, 200);
  assert.deepStrictEqual(after.json.items, []);
  assert.deepStrictEqual(after.json.missing, ['r-note']);
});

test('чужой personal: non-admin cannot read/write/delete with owner, admin may override', async () => {
  const own = await postState(srv, AUTH_WRITER, {
    scope: 'personal', namespace: 'vars', key: 'w-secret', value: 'writer only', expected_version: 0
  });
  assert.strictEqual(own.status, 200);

  const readForeign = await getState(srv, AUTH_BETA, 'scope=personal&namespace=vars&owner=writer');
  assert.strictEqual(readForeign.status, 403);
  assert.strictEqual(readForeign.json.code, 'forbidden');

  const writeForeign = await postState(srv, AUTH_BETA, {
    scope: 'personal', namespace: 'vars', key: 'intrude', value: 1, owner: 'writer', expected_version: 0
  });
  assert.strictEqual(writeForeign.status, 403);
  assert.strictEqual(writeForeign.json.code, 'forbidden');

  const delForeign = await postStateDelete(srv, AUTH_BETA, {
    scope: 'personal', namespace: 'vars', key: 'w-secret', owner: 'writer'
  });
  assert.strictEqual(delForeign.status, 403);
  assert.strictEqual(delForeign.json.code, 'forbidden');

  const ownList = await getState(srv, AUTH_BETA, 'scope=personal&namespace=vars');
  assert.strictEqual(ownList.status, 200);
  assert.ok(!ownList.json.items.some(i => i.key === 'w-secret'));

  const adminRead = await getState(srv, AUTH_BOSS, 'scope=personal&namespace=vars&owner=writer&key=w-secret');
  assert.strictEqual(adminRead.status, 200);
  assert.strictEqual(adminRead.json.items.length, 1);
  assert.strictEqual(adminRead.json.items[0].value, 'writer only');

  const adminWrite = await postState(srv, AUTH_BOSS, {
    scope: 'personal', namespace: 'vars', key: 'admin-added', value: { ok: true }, owner: 'writer', expected_version: 0
  });
  assert.strictEqual(adminWrite.status, 200);
  assert.strictEqual(adminWrite.json.version, 1);

  const mcpForeignGet = toolResult(await mcpTool(srv, 'beta', AUTH_BETA, 'hub_state_get', {
    scope: 'personal', namespace: 'vars', owner: 'writer'
  }));
  assert.strictEqual(mcpForeignGet.isError, true);
  assert.strictEqual(mcpForeignGet.json.code, 'forbidden');

  const mcpForeignSet = toolResult(await mcpTool(srv, 'beta', AUTH_BETA, 'hub_state_set', {
    scope: 'personal', namespace: 'vars', key: 'intrude2', value: 1, owner: 'writer', expected_version: 0
  }));
  assert.strictEqual(mcpForeignSet.isError, true);
  assert.strictEqual(mcpForeignSet.json.code, 'forbidden');
});

test('global/settings and flags without write:state -> 403 forbidden (REST and MCP)', async () => {
  const restSettings = await postState(srv, AUTH_BETA, {
    scope: 'global', namespace: 'settings', key: 'beta-mode', value: { a: 1 }, expected_version: 0
  });
  assert.strictEqual(restSettings.status, 403);
  assert.strictEqual(restSettings.json.code, 'forbidden');

  const restFlags = await postState(srv, AUTH_BETA, {
    scope: 'global', namespace: 'flags', key: 'beta-flag', value: true, expected_version: 0
  });
  assert.strictEqual(restFlags.status, 403);
  assert.strictEqual(restFlags.json.code, 'forbidden');

  const mcpSettings = toolResult(await mcpTool(srv, 'beta', AUTH_BETA, 'hub_state_set', {
    scope: 'global', namespace: 'settings', key: 'beta-mode', value: { a: 1 }, expected_version: 0
  }));
  assert.strictEqual(mcpSettings.isError, true);
  assert.strictEqual(mcpSettings.json.code, 'forbidden');

  const mcpDelete = toolResult(await mcpTool(srv, 'beta', AUTH_BETA, 'hub_state_delete', {
    scope: 'global', namespace: 'settings', key: 'beta-mode', expected_version: 0
  }));
  assert.strictEqual(mcpDelete.isError, true);
  assert.strictEqual(mcpDelete.json.code, 'forbidden');
});

test('key without write scope: can read state but cannot write/delete (REST and MCP)', async () => {
  const read = await getState(srv, AUTH_READER, '');
  assert.strictEqual(read.status, 200);

  const write = await postState(srv, AUTH_READER, {
    scope: 'personal', namespace: 'vars', key: 'reader-var', value: 1, expected_version: 0
  });
  assert.strictEqual(write.status, 403);
  assert.strictEqual(write.json.code, 'forbidden');

  const del = await postStateDelete(srv, AUTH_READER, {
    scope: 'personal', namespace: 'vars', key: 'reader-var'
  });
  assert.strictEqual(del.status, 403);
  assert.strictEqual(del.json.code, 'forbidden');

  const mcpWrite = toolResult(await mcpTool(srv, 'reader', AUTH_READER, 'hub_state_set', {
    scope: 'personal', namespace: 'vars', key: 'reader-var', value: 1, expected_version: 0
  }));
  assert.strictEqual(mcpWrite.isError, true);
  assert.strictEqual(mcpWrite.json.code, 'forbidden');

  const mcpDelete = toolResult(await mcpTool(srv, 'reader', AUTH_READER, 'hub_state_delete', {
    scope: 'personal', namespace: 'vars', key: 'reader-var'
  }));
  assert.strictEqual(mcpDelete.isError, true);
  assert.strictEqual(mcpDelete.json.code, 'forbidden');

  const mcpGet = toolResult(await mcpTool(srv, 'reader', AUTH_READER, 'hub_state_get', {}));
  assert.strictEqual(mcpGet.isError, false);
  assert.ok(Array.isArray(mcpGet.json.items));
  assert.ok(!mcpGet.text.includes('\n'), 'state MCP response must be compact');
});

test('allowed_kinds without claim: write and delete state are forbidden', async () => {
  const restWrite = await postState(srv, AUTH_LIMITED, {
    scope: 'personal', namespace: 'vars', key: 'limited-var', value: 1, expected_version: 0
  });
  assert.strictEqual(restWrite.status, 403);
  assert.strictEqual(restWrite.json.code, 'forbidden');

  const restDelete = await postStateDelete(srv, AUTH_LIMITED, {
    scope: 'personal', namespace: 'vars', key: 'limited-var'
  });
  assert.strictEqual(restDelete.status, 403);
  assert.strictEqual(restDelete.json.code, 'forbidden');

  const mcpWrite = toolResult(await mcpTool(srv, 'limited', AUTH_LIMITED, 'hub_state_set', {
    scope: 'personal', namespace: 'vars', key: 'limited-var', value: 1, expected_version: 0
  }));
  assert.strictEqual(mcpWrite.isError, true);
  assert.strictEqual(mcpWrite.json.code, 'forbidden');
});

test('global/settings: expected_version required, conflict over REST and MCP carries current_version', async () => {
  const missing = await postState(srv, AUTH_WRITER, {
    scope: 'global', namespace: 'settings', key: 's-mode', value: { a: 1 }
  });
  assert.strictEqual(missing.status, 400);
  assert.strictEqual(missing.json.code, 'invalid');

  const created = await postState(srv, AUTH_WRITER, {
    scope: 'global', namespace: 'settings', key: 's-mode', value: { a: 1 }, expected_version: 0
  });
  assert.strictEqual(created.status, 200);
  assert.strictEqual(created.json.version, 1);

  const conflict = await postState(srv, AUTH_WRITER, {
    scope: 'global', namespace: 'settings', key: 's-mode', value: { a: 2 }, expected_version: 0
  });
  assert.strictEqual(conflict.status, 409);
  assert.strictEqual(conflict.json.code, 'conflict');
  assert.strictEqual(conflict.json.current_version, 1);
  assert.ok(!conflict.text.includes('\n'));

  const mcpConflict = toolResult(await mcpTool(srv, 'writer', AUTH_WRITER, 'hub_state_set', {
    scope: 'global', namespace: 'settings', key: 's-mode', value: { a: 3 }, expected_version: 0
  }));
  assert.strictEqual(mcpConflict.isError, true);
  assert.strictEqual(mcpConflict.json.code, 'conflict');
  assert.strictEqual(mcpConflict.json.current_version, 1);
  assert.ok(!mcpConflict.text.includes('\n'));

  const mcpOk = toolResult(await mcpTool(srv, 'writer', AUTH_WRITER, 'hub_state_set', {
    scope: 'global', namespace: 'settings', key: 's-mode', value: { a: 3 }, expected_version: 1
  }));
  assert.strictEqual(mcpOk.isError, false);
  assert.strictEqual(mcpOk.json.version, 2);
  assert.deepStrictEqual(mcpOk.json.value, { a: 3 });
  assert.ok(!mcpOk.text.includes('\n'));

  const read = await getState(srv, AUTH_READER, 'scope=global&namespace=settings&key=s-mode');
  assert.strictEqual(read.status, 200);
  assert.strictEqual(read.json.items[0].version, 2);
  assert.deepStrictEqual(read.json.items[0].value, { a: 3 });

  const delMissing = await postStateDelete(srv, AUTH_WRITER, {
    scope: 'global', namespace: 'settings', key: 's-mode'
  });
  assert.strictEqual(delMissing.status, 400);
  assert.strictEqual(delMissing.json.code, 'invalid');

  const delConflict = await postStateDelete(srv, AUTH_WRITER, {
    scope: 'global', namespace: 'settings', key: 's-mode', expected_version: 1
  });
  assert.strictEqual(delConflict.status, 409);
  assert.strictEqual(delConflict.json.current_version, 2);

  const deleted = await postStateDelete(srv, AUTH_WRITER, {
    scope: 'global', namespace: 'settings', key: 's-mode', expected_version: 2
  });
  assert.strictEqual(deleted.status, 200);
  assert.strictEqual(deleted.json.deleted, true);

  const flagSet = toolResult(await mcpTool(srv, 'boss', AUTH_BOSS, 'hub_state_set', {
    scope: 'global', namespace: 'flags', key: 'beta-check', value: true, expected_version: 0
  }));
  assert.strictEqual(flagSet.isError, false);
  assert.strictEqual(flagSet.json.value, true);

  const flagBad = toolResult(await mcpTool(srv, 'boss', AUTH_BOSS, 'hub_state_set', {
    scope: 'global', namespace: 'flags', key: 'beta-check', value: 'yes', expected_version: 1
  }));
  assert.strictEqual(flagBad.isError, true);
  assert.strictEqual(flagBad.json.code, 'invalid');
});

test('global/status: key owned by passport, readable by all, ttl required', async () => {
  const own = await postState(srv, AUTH_BETA, {
    scope: 'global', namespace: 'status', key: 'beta', value: { level: 'green', note: 'ok' }, ttl_seconds: 60
  });
  assert.strictEqual(own.status, 200);
  assert.strictEqual(own.json.version, 1);

  const noTtl = await postState(srv, AUTH_BETA, {
    scope: 'global', namespace: 'status', key: 'beta', value: { level: 'green' }
  });
  assert.strictEqual(noTtl.status, 400);
  assert.strictEqual(noTtl.json.code, 'invalid');

  const foreign = await postState(srv, AUTH_BETA, {
    scope: 'global', namespace: 'status', key: 'writer', value: { level: 'red' }, ttl_seconds: 60
  });
  assert.strictEqual(foreign.status, 403);
  assert.strictEqual(foreign.json.code, 'forbidden');

  const readAll = await getState(srv, AUTH_READER, 'scope=global&namespace=status&key=beta');
  assert.strictEqual(readAll.status, 200);
  assert.strictEqual(readAll.json.items[0].value.level, 'green');

  const mcpGet = toolResult(await mcpTool(srv, 'reader', AUTH_READER, 'hub_state_get', {
    scope: 'global', namespace: 'status', key: 'beta'
  }));
  assert.strictEqual(mcpGet.isError, false);
  assert.strictEqual(mcpGet.json.items[0].key, 'beta');
});

test('MCP hub_state_set/get/delete round trip', async () => {
  const set = toolResult(await mcpTool(srv, 'writer', AUTH_WRITER, 'hub_state_set', {
    scope: 'personal', namespace: 'vars', key: 'm1', value: { x: 1 }, expected_version: 0
  }));
  assert.strictEqual(set.isError, false);
  assert.strictEqual(set.json.version, 1);
  assert.ok(!set.text.includes('\n'));

  const get = toolResult(await mcpTool(srv, 'writer', AUTH_WRITER, 'hub_state_get', {
    scope: 'personal', namespace: 'vars', key: 'm1'
  }));
  assert.strictEqual(get.isError, false);
  assert.strictEqual(get.json.items.length, 1);
  assert.deepStrictEqual(get.json.items[0].value, { x: 1 });

  const conflictDel = toolResult(await mcpTool(srv, 'writer', AUTH_WRITER, 'hub_state_delete', {
    scope: 'personal', namespace: 'vars', key: 'm1', expected_version: 0
  }));
  assert.strictEqual(conflictDel.isError, true);
  assert.strictEqual(conflictDel.json.code, 'conflict');
  assert.strictEqual(conflictDel.json.current_version, 1);

  const del = toolResult(await mcpTool(srv, 'writer', AUTH_WRITER, 'hub_state_delete', {
    scope: 'personal', namespace: 'vars', key: 'm1', expected_version: 1
  }));
  assert.strictEqual(del.isError, false);
  assert.strictEqual(del.json.deleted, true);

  const after = toolResult(await mcpTool(srv, 'writer', AUTH_WRITER, 'hub_state_get', {
    scope: 'personal', namespace: 'vars', key: 'm1'
  }));
  assert.strictEqual(after.isError, false);
  assert.deepStrictEqual(after.json.items, []);
  assert.deepStrictEqual(after.json.missing, ['m1']);
});

test('MCP tools/list exposes state tools with namespaces and authority note', async () => {
  const r = await mcpCall(srv, 'writer', AUTH_WRITER, 'tools/list');
  assert.strictEqual(r.status, 200);
  const tools = r.json.result.tools;
  for (const name of ['hub_state_get', 'hub_state_set', 'hub_state_delete']) {
    const t = tools.find(x => x.name === name);
    assert.ok(t, 'missing tool ' + name);
    assert.ok(t.inputSchema && t.inputSchema.type === 'object');
    for (const ns of ['global/status', 'global/settings', 'global/flags', 'personal/vars', 'personal/signals']) {
      assert.ok(t.description.includes(ns), name + ' description must mention ' + ns);
    }
    assert.ok(t.description.includes('state информирует и не является источником полномочий'), name + ' authority note');
  }
  const getTool = tools.find(x => x.name === 'hub_state_get');
  for (const p of ['scope', 'namespace', 'key', 'prefix', 'after', 'owner']) {
    assert.ok(getTool.inputSchema.properties[p], 'hub_state_get missing ' + p);
  }
  const setTool = tools.find(x => x.name === 'hub_state_set');
  for (const p of ['scope', 'namespace', 'key', 'value', 'ttl_seconds', 'expected_version', 'owner']) {
    assert.ok(setTool.inputSchema.properties[p], 'hub_state_set missing ' + p);
  }
  const delTool = tools.find(x => x.name === 'hub_state_delete');
  for (const p of ['scope', 'namespace', 'key', 'expected_version', 'owner']) {
    assert.ok(delTool.inputSchema.properties[p], 'hub_state_delete missing ' + p);
  }
});

test('REST /state input validation: content-type, body limit, invalid JSON, U+0000, secrets', async () => {
  const wrongType = await postState(srv, AUTH_WRITER, undefined, {
    rawBody: JSON.stringify({ scope: 'personal', namespace: 'vars', key: 'ct', value: 1 }),
    headers: { 'Content-Type': 'text/plain' }
  });
  assert.strictEqual(wrongType.status, 415);
  assert.strictEqual(wrongType.json.code, 'invalid');

  const huge = await postState(srv, AUTH_WRITER, undefined, {
    rawBody: JSON.stringify({ scope: 'personal', namespace: 'vars', key: 'huge', value: 'x'.repeat(20000) })
  });
  assert.strictEqual(huge.status, 413);

  const badJson = await postState(srv, AUTH_WRITER, undefined, { rawBody: '{not-json' });
  assert.strictEqual(badJson.status, 400);
  assert.strictEqual(badJson.json.code, 'invalid');

  const arrayBody = await postState(srv, AUTH_WRITER, undefined, { rawBody: '[1,2,3]' });
  assert.strictEqual(arrayBody.status, 400);
  assert.strictEqual(arrayBody.json.code, 'invalid');

  const nul = await postState(srv, AUTH_WRITER, {
    scope: 'personal', namespace: 'vars', key: 'nul', value: { s: 'a\u0000b' }, expected_version: 0
  });
  assert.strictEqual(nul.status, 400);
  assert.strictEqual(nul.json.code, 'invalid');
  assert.ok(!nul.text.includes('\u0000'));

  const secret = await postState(srv, AUTH_WRITER, {
    scope: 'personal', namespace: 'vars', key: 'sec', value: { token: 'ghp_abcdefghijklmnopqrstuvwxyz' }, expected_version: 0
  });
  assert.strictEqual(secret.status, 400);
  assert.strictEqual(secret.json.code, 'invalid');
  assert.ok(!secret.text.includes('ghp_'));

  const okAfter = await postState(srv, AUTH_WRITER, {
    scope: 'personal', namespace: 'vars', key: 'ok-null', value: null, expected_version: 0
  });
  assert.strictEqual(okAfter.status, 200);
  assert.strictEqual(okAfter.json.value, null);
});
