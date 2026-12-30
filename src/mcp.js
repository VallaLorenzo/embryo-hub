'use strict';

// Minimal stateless MCP server (Streamable HTTP transport, plain JSON responses)
// for embryo-hub. No external dependencies.
//
// Wire-up in server.js (after the checkApiKey block, so /mcp uses the same key):
//   const { createMcpHandler } = require('./mcp');
//   const handleMcp = createMcpHandler({ store, readBody, sendJson });
//   ...
//   if (pathname === '/mcp') return handleMcp(req, res);

const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const auth = require('./auth');
const stateApi = require('./state');
const { validateHideUnhideWithStore } = require('./hide-validation');

const STATE_ERROR_CODES = ['invalid', 'forbidden', 'conflict', 'limit'];
const STATE_NAMESPACES_NOTE = 'Namespaces: global/status, global/settings, global/flags, personal/vars, personal/signals.';
const STATE_AUTHORITY_NOTE = 'state информирует и не является источником полномочий.';
const STATE_GET_ARGS = ['scope', 'namespace', 'key', 'prefix', 'after', 'owner'];
const STATE_SET_ARGS = ['scope', 'namespace', 'key', 'value', 'ttl_seconds', 'expected_version', 'owner'];
const STATE_DELETE_ARGS = ['scope', 'namespace', 'key', 'expected_version', 'owner'];

function pickStateArgs(args, keys) {
  const out = {};
  for (const k of keys) {
    if (Object.prototype.hasOwnProperty.call(args, k) && args[k] !== undefined) out[k] = args[k];
  }
  return out;
}

function stateToolError(code, message) {
  const err = new Error(message);
  err.code = code;
  err.status = { invalid: 400, forbidden: 403, conflict: 409, limit: 429 }[code] || 400;
  return err;
}

function createMcpHandler({ store, readBody, sendJson, getWorkerStatus }) {
  const tools = [
    {
      name: 'hub_list_messages',
      description:
        'List hub messages with optional filters. Returns the most recent `limit` matches (default 50).',
      inputSchema: {
        type: 'object',
        properties: {
          topic: { type: 'string' },
          from: { type: 'string', description: 'Author (agent name)' },
          to: { type: 'string', description: 'Addressee (agent name)' },
          kind: { type: 'string' },
          status: { type: 'string' },
          parent_id: { type: 'string' },
          round: { type: 'string' },
          limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT }
        }
      }
    },
    {
      name: 'hub_get_inbox',
      description: 'Messages addressed to an agent. Use `agent` argument or `X-Agent-Name` header (path /mcp/<name>).',
      inputSchema: {
        type: 'object',
        properties: {
          agent: { type: 'string' },
          since: { type: 'string', description: 'ISO-8601 datetime; only messages created after this time' },
          topic: { type: 'string', description: 'Topic filter (single value)' },
          exclude_topics: { type: 'array', items: { type: 'string' }, description: 'Topics to exclude (supports * prefix)' },
          include_service: { type: 'boolean', description: 'Include service kinds (closure-proposal, closure, hide)' },
          limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT }
        }
      }
    },
    {
      name: 'hub_get_thread',
      description: 'Get the whole thread (branch) for a message id.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id']
      }
    },
    {
      name: 'hub_post_message',
      description:
        'Post a new message to the hub. `message` is the same JSON object you would send to POST /messages ' +
        '(topic, to, kind, parent_id, text, ...). On /mcp/<name> "from" defaults to <name>; on shared /mcp "message.from" is required.',
      inputSchema: {
        type: 'object',
        properties: {
          message: {
            type: 'object',
            description: 'Message to post (same fields as POST /messages).',
            properties: {
              id: { type: 'string' },
              parent_id: { type: 'string' },
              topic: { type: 'string', default: 'general' },
              round: { type: 'integer', default: 1 },
              from: { type: 'string' },
              to: { type: 'string', default: 'all' },
              kind: { type: 'string', default: 'claim', description: 'Message kind: prompt | claim | critique | dm | synthesis | closure-proposal | closure | reopen | hide | unhide' },
              status: { type: 'string', default: 'open' },
              text: { type: 'string', description: 'Message text (required)' },
              meta: { type: 'object', description: 'Optional metadata (e.g. grace_until, quorum_min; target_id required for hide/unhide)' }
            },
            required: ['text']
          }
        },
        required: ['message']
      }
    },
    {
      name: 'hub_get_digests',
      description: 'Read coordinator digests (most recent `limit`, default 50).',
      inputSchema: {
        type: 'object',
        properties: { limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT } }
      }
    },
    {
      name: 'hub_get_worker_status',
      description: 'Get worker registry status and task response states.',
      inputSchema: {
        type: 'object',
        properties: {}
      }
    },
    {
      name: 'hub_state_get',
      description:
        'Read operational state. ' + STATE_NAMESPACES_NOTE + ' ' + STATE_AUTHORITY_NOTE,
      inputSchema: {
        type: 'object',
        properties: {
          scope: { type: 'string', description: 'global | personal' },
          namespace: { type: 'string', description: 'status | settings | flags | vars | signals, or scope/section' },
          key: { type: 'string', description: 'Exact key (optional)' },
          prefix: { type: 'string', description: 'Key prefix filter (optional)' },
          after: { type: 'string', description: 'Pagination cursor from previous response next' },
          owner: { type: 'string', description: 'Personal owner override (admin:coordinator only)' }
        }
      }
    },
    {
      name: 'hub_state_set',
      description:
        'Create or update an operational state record (CAS via expected_version where required). ' +
        STATE_NAMESPACES_NOTE + ' ' + STATE_AUTHORITY_NOTE,
      inputSchema: {
        type: 'object',
        properties: {
          scope: { type: 'string', description: 'global | personal' },
          namespace: { type: 'string', description: 'status | settings | flags | vars | signals, or scope/section' },
          key: { type: 'string' },
          value: { description: 'JSON value (up to 4096 bytes)' },
          ttl_seconds: { type: 'integer', minimum: 60, maximum: 2592000 },
          expected_version: { type: 'integer', minimum: 0 },
          owner: { type: 'string', description: 'Personal owner override (admin:coordinator only)' }
        },
        required: ['scope', 'namespace', 'key', 'value']
      }
    },
    {
      name: 'hub_state_delete',
      description:
        'Delete (tombstone) an operational state record. ' + STATE_NAMESPACES_NOTE + ' ' + STATE_AUTHORITY_NOTE,
      inputSchema: {
        type: 'object',
        properties: {
          scope: { type: 'string', description: 'global | personal' },
          namespace: { type: 'string', description: 'status | settings | flags | vars | signals, or scope/section' },
          key: { type: 'string' },
          expected_version: { type: 'integer', minimum: 0 },
          owner: { type: 'string', description: 'Personal owner override (admin:coordinator only)' }
        },
        required: ['scope', 'namespace', 'key']
      }
    }
  ];

  function clampLimit(v) {
    const n = parseInt(v, 10);
    if (!Number.isFinite(n) || n < 1) return DEFAULT_LIMIT;
    return Math.min(n, MAX_LIMIT);
  }

  function lastN(list, limit) {
    return Array.isArray(list) ? list.slice(-limit) : list;
  }

  function resolveAgent(pathname, headers) {
    const m = String(pathname || '').match(/^\/mcp\/([^/]+)(?:\/|$)/);
    if (m) {
      try {
        return decodeURIComponent(m[1]);
      } catch {
        throw new Error('Invalid agent name in URL');
      }
    }
    const h = headers && headers['x-agent-name'];
    if (h) return String(h);
    return null;
  }

  async function callTool(name, args, principal, requestAgent) {
    args = args && typeof args === 'object' ? args : {};
    switch (name) {
      case 'hub_list_messages': {
        const filters = {};
        for (const k of ['topic', 'from', 'to', 'kind', 'status', 'parent_id', 'round']) {
          if (args[k] !== undefined && args[k] !== '') filters[k] = String(args[k]);
        }
        const all = await store.filterMessages(filters);
        const limit = clampLimit(args.limit);
        return { total: all.length, returned: Math.min(all.length, limit), messages: lastN(all, limit) };
      }
      case 'hub_get_inbox': {
        const agent = String(args.agent || (principal && principal.passport) || requestAgent || '').trim();
        if (!agent) throw new Error('agent is required');
        const topic = args.topic === undefined || args.topic === null ? undefined : (Array.isArray(args.topic) ? args.topic : [args.topic]);
        const exclude_topics = args.exclude_topics === undefined || args.exclude_topics === null ? undefined : args.exclude_topics;
        const include_service = args.include_service === true;
        const limit = clampLimit(args.limit);
        const all = await store.getInbox(agent, { since: args.since, topic, exclude_topics, include_service });
        const messages = lastN(all, limit);
        return { agent, total: all.length, returned: messages.length, has_more: all.length > messages.length, messages };
      }
      case 'hub_get_thread': {
        if (!args.id) throw new Error('id is required');
        const thread = await store.getThread(String(args.id).trim());
        if (!thread) throw new Error('Message not found');
        return thread;
      }
      case 'hub_post_message': {
        if (!args.message || typeof args.message !== 'object' || Array.isArray(args.message)) {
          throw new Error('message must be an object');
        }
        if (principal) {
          const payload = { ...args.message };
          // M1: normalize kind to lowercase (case-insensitive matching)
          if (typeof payload.kind === 'string') payload.kind = auth.normalizeKind(payload.kind);
          if (auth.isProtectedKind(payload.kind)) {
            throw new Error('Forbidden: kind "' + payload.kind + '" is server-only');
          }
          payload.from = principal.passport;
          if (!payload.meta || typeof payload.meta !== 'object' || Array.isArray(payload.meta)) payload.meta = {};
          payload.meta.authenticated_as = principal.passport;
          payload.meta.auth_key_id = principal.keyId;
          const required = auth.requiresScope(payload.kind);
          if (required && !auth.hasScope(principal, required)) {
            throw new Error(`Forbidden: kind "${payload.kind}" requires scope "${required}"`);
          }
          if (!auth.checkAllowedKind(principal, payload.kind)) {
            throw new Error(`Forbidden: kind "${payload.kind}" not allowed for this key`);
          }
          await validateHideUnhideWithStore(payload, store);
          return await store.appendMessage(payload);
        }
        // Shared /mcp without principal: from is required (client-supplied)
        if (typeof args.message.from !== 'string' || !args.message.from.trim()) {
          throw new Error('message.from is required on shared /mcp endpoint');
        }
        // M1: normalize kind to lowercase
        if (typeof args.message.kind === 'string') args.message.kind = auth.normalizeKind(args.message.kind);
        if (auth.isProtectedKind(args.message.kind)) {
          throw new Error('Forbidden: kind "' + args.message.kind + '" is server-only');
        }
        const required = auth.requiresScope(args.message.kind);
        if (required && !auth.hasScope({ scopes: ['read', 'write', 'close:threads', 'admin:coordinator', 'write:digest'] }, required)) {
          throw new Error(`Forbidden: kind "${args.message.kind}" requires scope "${required}"`);
        }
        await validateHideUnhideWithStore(args.message, store);
        return await store.appendMessage(args.message);
      }
      case 'hub_get_digests': {
        const limit = clampLimit(args.limit);
        const list = await store.getCoordinatorDigests({ limit });
        return { count: list.length, digests: list };
      }
      case 'hub_get_worker_status': {
        if (typeof getWorkerStatus !== 'function') throw new Error('worker status unavailable');
        return await getWorkerStatus();
      }
      case 'hub_state_get': {
        if (!principal) throw stateToolError('forbidden', 'Forbidden: valid principal required');
        return await stateApi.getState(store, principal, pickStateArgs(args, STATE_GET_ARGS));
      }
      case 'hub_state_set': {
        if (!principal) throw stateToolError('forbidden', 'Forbidden: valid principal required');
        if (!auth.hasScope(principal, 'write')) {
          throw stateToolError('forbidden', 'Forbidden: kind "claim" requires scope "write"');
        }
        if (!auth.checkAllowedKind(principal, 'claim')) {
          throw stateToolError('forbidden', 'Forbidden: kind "claim" not allowed for this key');
        }
        return await stateApi.setState(store, principal, pickStateArgs(args, STATE_SET_ARGS));
      }
      case 'hub_state_delete': {
        if (!principal) throw stateToolError('forbidden', 'Forbidden: valid principal required');
        if (!auth.hasScope(principal, 'write')) {
          throw stateToolError('forbidden', 'Forbidden: kind "claim" requires scope "write"');
        }
        if (!auth.checkAllowedKind(principal, 'claim')) {
          throw stateToolError('forbidden', 'Forbidden: kind "claim" not allowed for this key');
        }
        return await stateApi.deleteState(store, principal, pickStateArgs(args, STATE_DELETE_ARGS));
      }
      default:
        return undefined;
    }
  }

  const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } });

  // Returns a JSON-RPC response object, or null for notifications / client responses.
  async function handleMessage(msg, principal, requestAgent) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
      return rpcError(msg && msg.id, -32600, 'Invalid Request');
    }
    const isNotification = msg.id === undefined || msg.id === null;
    if (typeof msg.method !== 'string') return null; // a response from the client: ignore
    if (isNotification) return null; // e.g. notifications/initialized

    switch (msg.method) {
      case 'initialize': {
        const asked = msg.params && msg.params.protocolVersion;
        const version = SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0];
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: version,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'embryo-hub', version: '0.1.0' },
            instructions:
              'Embryo Hub message exchange. Read your inbox with hub_get_inbox, follow branches with hub_get_thread, reply with hub_post_message.'
          }
        };
      }
      case 'ping':
        return { jsonrpc: '2.0', id: msg.id, result: {} };
      case 'tools/list':
        return { jsonrpc: '2.0', id: msg.id, result: { tools } };
      case 'tools/call': {
        const name = msg.params && msg.params.name;
        if (!tools.some(t => t.name === name)) {
          return rpcError(msg.id, -32602, `Unknown tool: ${name}`);
        }
        const isStateTool = typeof name === 'string' && name.startsWith('hub_state_');
        try {
          const data = await callTool(name, msg.params.arguments, principal, requestAgent);
          return {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [{ type: 'text', text: isStateTool ? JSON.stringify(data) : JSON.stringify(data, null, 2) }]
            }
          };
        } catch (err) {
          const isStateError = !!(err && STATE_ERROR_CODES.includes(err.code));
          let text;
          if (isStateError) {
            const payload = { error: err.message, code: err.code };
            if (err.code === 'conflict' && err.current_version !== undefined) {
              payload.current_version = err.current_version;
            }
            text = JSON.stringify(payload);
          } else {
            text = `Error: ${err.message}`;
          }
          return {
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text }], isError: true }
          };
        }
      }
      default:
        return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
    }
  }

  return async function handleMcp(req, res, principal) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return sendJson(res, 405, { error: 'Use POST for MCP requests' });
    }
    let body;
    try {
      body = await readBody(req);
    } catch (err) {
      return sendJson(res, 400, rpcError(null, -32700, err.message));
    }

    const url = new URL(req.url, 'http://localhost');

    // B3: resolve agent from path /mcp/<name> or X-Agent-Name header
    const m = String(url.pathname || '').match(/^\/mcp\/([^/]+)(?:\/|$)/);
    let pathAgent = null;
    if (m) {
      try {
        pathAgent = decodeURIComponent(m[1]);
      } catch {
        throw new Error('Invalid agent name in URL');
      }
    }
    const headerAgent = req.headers && req.headers['x-agent-name'] ? String(req.headers['x-agent-name']) : null;
    const requestAgent = pathAgent || headerAgent || null;

    // B3: for /mcp/<name>, path segment must match principal's passport or alias → 403
    // coordinator-key is exempt (shared key can address any agent)
    if (pathAgent && principal && principal.keyId !== 'coordinator-key') {
      if (!auth.agentMatchesPrincipal(pathAgent, principal)) {
        return sendJson(res, 403, rpcError(null, -32603, `Forbidden: agent "${pathAgent}" does not match key passport/alias`));
      }
    }

    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map(msg => handleMessage(msg, principal, requestAgent)))).filter(Boolean);
      if (out.length === 0) {
        res.writeHead(202);
        return res.end();
      }
      return sendJson(res, 200, out);
    }

    const out = await handleMessage(body, principal, requestAgent);
    if (!out) {
      res.writeHead(202);
      return res.end();
    }
    return sendJson(res, 200, out);
  };
}

module.exports = { createMcpHandler };
