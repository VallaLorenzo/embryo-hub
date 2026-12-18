require('dotenv').config();

const http = require('http');
const { URL } = require('url');
const fs = require('fs');
const path = require('path');
const store = require('./store-supabase');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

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
        // Склеиваем байты до декодирования, чтобы не портить кириллицу
        const body = Buffer.concat(chunks).toString('utf8');
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  // CORS headers for external access
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return sendJson(res, 200, {});
  }

  if (req.method === 'POST' && !String(req.headers['content-type']).startsWith('application/json')) {
    return sendJson(res, 415, { error: 'Content-Type must be application/json' });
  }

  const url = new URL(req.url, `http://${req.headers.host}`);
  const { pathname, searchParams } = url;

  // Serve static files for GET requests to non-API paths
  if (req.method === 'GET' && !pathname.startsWith('/health') && !pathname.startsWith('/messages') && !pathname.startsWith('/inbox/') && !pathname.startsWith('/thread/')) {
    return serveStatic(req, res);
  }

  try {
    // 1. Проверка работоспособности
    if (req.method === 'GET' && pathname === '/health') {
      return sendJson(res, 200, { ok: true, service: 'embryo-hub' });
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
      const agent = decodeURIComponent(pathname.replace('/inbox/', '')).trim();
      const list = await store.getInbox(agent);
      return sendJson(res, 200, { agent, count: list.length, messages: list });
    }

    // 5. Получение ветки по ID узла
    if (req.method === 'GET' && pathname.startsWith('/thread/')) {
      const id = decodeURIComponent(pathname.replace('/thread/', '')).trim();
      const thread = await store.getThread(id);
      if (!thread) return sendJson(res, 404, { error: 'Message not found' });
      return sendJson(res, 200, thread);
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    return sendJson(res, 400, { error: err.message });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Embryo Hub listening on http://0.0.0.0:${PORT}`);
});