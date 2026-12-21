require('dotenv').config();

const http = require('http');
const { URL } = require('url');
const fs = require('fs');
const path = require('path');
const store = require('./store-supabase');
const { createMcpHandler } = require('./mcp');
const handleMcp = createMcpHandler({ store, readBody, sendJson });

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const API_KEY = process.env.HUB_API_KEY || '';
const COORDINATOR_API_KEY = process.env.COORDINATOR_API_KEY || '';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function sendJson(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data, null, 2));
}

function serveStatic(req, res) {
  let filePath = path.join(PUBLIC_DIR, new URL(req.url, `http://${req.headers.host}`).pathname);
  if (filePath === PUBLIC_DIR + path.sep || filePath === PUBLIC_DIR) {
    filePath = path.join(PUBLIC_DIR, 'index.html');
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';

  fs.readFile(filePath, (err, content) => {
    if (err) {
      if (err.code === 'ENOENT') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
      } else {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Server error');
      }
      return;
    }
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(content);
  });
}

const MAX_BODY = 1024 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size <= MAX_BODY) chunks.push(chunk);
    });
    req.on('end', () => {
      if (size > MAX_BODY) return reject(new Error('Body too large'));
      try {
        const body = Buffer.concat(chunks).toString('utf8');
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

// Check API key from Authorization header or query parameter
function checkApiKey(req, searchParams) {
  if (!API_KEY) return true; // No key configured = open access (dev mode)
  
  // Check Authorization: Bearer <key>
  const auth = req.headers['authorization'];
  if (auth && auth.startsWith('Bearer ')) {
    const providedKey = auth.slice(7).trim();
    if (providedKey === API_KEY) return true;
  }
  
  // Check ?api_key= query parameter
  const queryKey = searchParams.get('api_key');
  if (queryKey && queryKey === API_KEY) return true;
  
  return false;
}

// Check coordinator API key (COORDINATOR_API_KEY, fail-closed: never falls back to HUB_API_KEY)
// Returns { ok: true } or { ok: false, status, error }
function checkCoordinatorKey(req, searchParams) {
  if (!COORDINATOR_API_KEY) {
    return {
      ok: false,
      status: 503,
      error: 'Coordinator endpoint is not configured: COORDINATOR_API_KEY is not set'
    };
  }

  // Authorization: Bearer <key>
  const auth = req.headers['authorization'];
  if (auth && auth.startsWith('Bearer ')) {
    const providedKey = auth.slice(7).trim();
    if (providedKey === COORDINATOR_API_KEY) return { ok: true };
  }

  // ?api_key= query parameter
  const queryKey = searchParams.get('api_key');
  if (queryKey && queryKey === COORDINATOR_API_KEY) return { ok: true };

  return { ok: false, status: 401, error: 'Unauthorized: valid coordinator API key required' };
}

function isCoordinatorRoute(pathname) {
  return (
    pathname === '/api/coordinator/bootstrap' ||
    pathname === '/api/organs/coordinator/bundle' ||
    pathname === '/api/coordinator/digest' ||
    pathname.startsWith('/api/coordinator/')
  );
}

function buildBootstrapPackage(state) {
  return {
    passport: {
      role: 'coordinator',
      version: 'v0.1-bootstrap',
      purpose: 'Ориентация в состоянии процессов и фиксация рисков',
      prohibitions: ['no_canon_mutation', 'no_thread_close']
    },
    instructions: 'Вы выступаете в роли координатора сети embryo-hub. Используйте срез состояния из поля state для ориентации в процессах: активные треды, последние события, метрики БД. Зафиксируйте риски, расхождения и незакрытые вопросы, предложите 1-3 конкретных следующих шага с привязкой к ID сообщений. Операции мутации канона и закрытия тредов для вашей роли запрещены (no_canon_mutation, no_thread_close). Отвечайте строго в формате output_contract, источниками указывайте ID сообщений из citations.',
    state,
    task: 'Опиши текущее состояние embryo-hub, выдели активные треды, незакрытые вопросы, расхождения и предложи 1-3 следующих шага с привязкой к ID.',
    output_contract: {
      format: 'json',
      sections: ['summary', 'open_questions', 'conflicts', 'recommendations', 'citations']
    }
  };
}

const server = http.createServer(async (req, res) => {
  // CORS headers for external access
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Agent-Name');

  if (req.method === 'OPTIONS') {
    return sendJson(res, 200, {});
  }

  if (req.method === 'POST' && !String(req.headers['content-type']).startsWith('application/json')) {
    return sendJson(res, 415, { error: 'Content-Type must be application/json' });
  }

  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    return sendJson(res, 400, { error: 'Bad request URL' });
  }
  const { pathname, searchParams } = url;
  
  // Serve static files for GET requests to non-API paths
  if (req.method === 'GET' && !pathname.startsWith('/health') && !pathname.startsWith('/api') && !pathname.startsWith('/digests') && !pathname.startsWith('/mcp') && !pathname.startsWith('/messages') && !pathname.startsWith('/inbox/') && !pathname.startsWith('/thread/')) {
    return serveStatic(req, res);
  }

  try {
    // 1. Проверка работоспособности (public)
    if (req.method === 'GET' && pathname === '/health') {
      return sendJson(res, 200, { ok: true, service: 'embryo-hub', commit: process.env.RENDER_GIT_COMMIT || null });
    }

    // Coordinator endpoints: separate key (COORDINATOR_API_KEY), fail-closed,
    // never fall back to HUB_API_KEY. Existing routes are untouched.
    if (isCoordinatorRoute(pathname)) {
      const auth = checkCoordinatorKey(req, searchParams);
      if (!auth.ok) {
        return sendJson(res, auth.status, { error: auth.error });
      }

      try {
        // GET /api/coordinator/bootstrap  (alias: GET /api/organs/coordinator/bundle)
        if (
          req.method === 'GET' &&
          (pathname === '/api/coordinator/bootstrap' || pathname === '/api/organs/coordinator/bundle')
        ) {
          const limit = searchParams.get('limit');
          const state = await store.getBootstrapState({ limit });
          return sendJson(res, 200, buildBootstrapPackage(state));
        }

        // POST /api/coordinator/digest
        if (req.method === 'POST' && pathname === '/api/coordinator/digest') {
          const body = await readBody(req);
          const saved = await store.appendCoordinatorDigest(body);
          return sendJson(res, 201, { ok: true, digest: saved });
        }

        return sendJson(res, 404, { error: 'Not found' });
      } catch (err) {
        return sendJson(res, 500, { error: err.message });
      }
    }

    // API key required for all other endpoints
    if (!checkApiKey(req, searchParams)) {
      return sendJson(res, 401, { error: 'Unauthorized: valid API key required' });
    }

    // 7. Универсальный MCP-сервер (защищён HUB_API_KEY)
    if (pathname === '/mcp' || pathname.startsWith('/mcp/')) {
      return await handleMcp(req, res);
    }

    // 6. Дайджесты координатора (чтение, требует HUB_API_KEY)
    if (req.method === 'GET' && pathname === '/digests') {
      const limit = searchParams.get('limit');
      const list = await store.getCoordinatorDigests({ limit });
      return sendJson(res, 200, { count: list.length, digests: list });
    }

    // 2. Добавление сообщения
    if (req.method === 'POST' && pathname === '/messages') {
      const payload = await readBody(req);
      const saved = await store.appendMessage(payload);
      return sendJson(res, 201, saved);
    }

    // 3. Чтение ленты с фильтрами
    if (req.method === 'GET' && pathname === '/messages') {
      const filters = {};
      for (const key of ['topic', 'from', 'to', 'kind', 'status', 'parent_id']) {
        const val = searchParams.get(key);
        if (val) filters[key] = val;
      }
      const round = searchParams.get('round');
      if (round) filters.round = round;
      const list = await store.filterMessages(filters);
      return sendJson(res, 200, { count: list.length, messages: list });
    }

    // 4. Входящие для конкретной модели
    if (req.method === 'GET' && pathname.startsWith('/inbox/')) {
      let agent;
      try {
        agent = decodeURIComponent(pathname.replace('/inbox/', '')).trim();
      } catch {
        return sendJson(res, 400, { error: 'Invalid agent name in URL' });
      }
      const list = await store.getInbox(agent, { since: searchParams.get('since') });
      return sendJson(res, 200, { agent, count: list.length, messages: list });
    }

    // 5. Получение ветки по ID узла
    if (req.method === 'GET' && pathname.startsWith('/thread/')) {
      let id;
      try {
        id = decodeURIComponent(pathname.replace('/thread/', '')).trim();
      } catch {
        return sendJson(res, 400, { error: 'Invalid thread ID in URL' });
      }
      const thread = await store.getThread(id);
      if (!thread) return sendJson(res, 404, { error: 'Message not found' });
      return sendJson(res, 200, thread);
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    if (err.message && err.message.startsWith('Duplicate id')) {
      return sendJson(res, 409, { error: err.message });
    }
    return sendJson(res, 400, { error: err.message });
  }
});

async function start() {
  try {
    await store.ensureSchema();
    console.log('✅ Database schema ready');
  } catch (err) {
    console.error('⚠️  Database schema initialization failed:', err.message);
    console.error('⚠️  Schema will be retried on the first database request');
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Embryo Hub listening on http://0.0.0.0:${PORT}`);
    if (API_KEY) {
      console.log('🔐 API key authentication enabled');
    } else {
      console.log('⚠️  No HUB_API_KEY set - running in open mode (dev)');
    }
    if (COORDINATOR_API_KEY) {
      console.log('👮 Coordinator API key authentication enabled');
    } else {
      console.log('⚠️  No COORDINATOR_API_KEY set - coordinator endpoints return 503 (fail-closed)');
    }
  });
}

start();