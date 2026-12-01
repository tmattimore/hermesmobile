import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const HERMES_HOST = process.env.HERMES_HOST || '127.0.0.1';
const HERMES_PORT = Number(process.env.HERMES_PORT || 9119);
const LISTEN_HOST = process.env.LISTEN_HOST || '127.0.0.1';
const LISTEN_PORT = Number(process.env.LISTEN_PORT || 8444);
const TOKEN_FILE = process.env.HERMES_TOKEN_FILE || path.join(process.env.HOME || '', '.hermes', 'mobile-serve-token');
const MOBILE_STATE_FILE = process.env.HERMES_MOBILE_STATE || path.join(process.env.HOME || '', '.hermes', 'mobile-state.json');
const MOBILE_FEEDBACK_FILE = process.env.HERMES_MOBILE_FEEDBACK || path.join(process.env.HOME || '', '.hermes', 'mobile-feedback.jsonl');

function readMobileState() {
  try {
    return JSON.parse(fs.readFileSync(MOBILE_STATE_FILE, 'utf8'));
  } catch {
    return { starred: {} };
  }
}

function writeMobileState(st) {
  fs.mkdirSync(path.dirname(MOBILE_STATE_FILE), { recursive: true });
  fs.writeFileSync(MOBILE_STATE_FILE, JSON.stringify(st, null, 2));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 1024 * 1024) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function readToken() {
  try {
    return fs.readFileSync(TOKEN_FILE, 'utf8').trim();
  } catch {
    return process.env.HERMES_SESSION_TOKEN || '';
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function proxyHttp(req, res) {
  const token = readToken();
  const headers = { ...req.headers };
  delete headers.host;
  headers.host = `${HERMES_HOST}:${HERMES_PORT}`;
  if (token) headers['x-hermes-session-token'] = token;

  const upstream = http.request(
    {
      hostname: HERMES_HOST,
      port: HERMES_PORT,
      path: req.url,
      method: req.method,
      headers,
    },
    (upRes) => {
      const outHeaders = { ...upRes.headers };
      // Allow same-origin OAuth callback & PWA access cleanly
      res.writeHead(upRes.statusCode || 502, outHeaders);
      upRes.pipe(res);
    }
  );

  upstream.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Hermes backend unreachable', detail: err.message }));
    }
  });

  req.pipe(upstream);
}

function serveStatic(req, res) {
  const urlPath = (req.url || '/').split('?')[0];
  let rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  let filePath = path.resolve(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(PUBLIC_DIR, 'index.html');
  }
  const ext = path.extname(filePath).toLowerCase();
  const mime = MIME[ext] || 'application/octet-stream';
  const cacheControl = ext === '.html' || ext === '.js' || ext === '.css'
    ? 'no-cache, must-revalidate'
    : 'public, max-age=3600';
  res.writeHead(200, {
    'content-type': mime,
    'cache-control': cacheControl,
  });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  if (urlPath === '/healthz') {
    const token = readToken();
    const check = http.request(
      { hostname: HERMES_HOST, port: HERMES_PORT, path: '/api/status', method: 'GET', timeout: 3000 },
      (r) => {
        let body = '';
        r.on('data', (c) => (body += c));
        r.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, hermes_status: r.statusCode, has_token: Boolean(token) }));
        });
      }
    );
    check.on('error', (err) => {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    });
    check.end();
    return;
  }

  if (urlPath === '/api/mobile/stars') {
    if (req.method === 'GET') {
      const st = readMobileState();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ starred: st.starred || {} }));
      return;
    }
    if (req.method === 'POST') {
      readJsonBody(req).then((body) => {
        const sid = String(body.session_id || '').trim();
        if (!sid) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'session_id required' }));
          return;
        }
        const st = readMobileState();
        st.starred = st.starred || {};
        if (body.starred) st.starred[sid] = Date.now();
        else delete st.starred[sid];
        writeMobileState(st);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, starred: st.starred }));
      }).catch((e) => {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      });
      return;
    }
  }

  if (urlPath === '/api/mobile/feedback' && req.method === 'POST') {
    readJsonBody(req).then((body) => {
      const text = String(body.text || '').trim();
      if (!text) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'text required' }));
        return;
      }
      const entry = {
        ts: new Date().toISOString(),
        text,
        project: body.project || null,
        model: body.model || null,
        provider: body.provider || null,
        session_id: body.session_id || null,
      };
      fs.mkdirSync(path.dirname(MOBILE_FEEDBACK_FILE), { recursive: true });
      fs.appendFileSync(MOBILE_FEEDBACK_FILE, JSON.stringify(entry) + '\n');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, saved: entry.ts }));
    }).catch((e) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    });
    return;
  }

  if (urlPath.startsWith('/api/') || urlPath.startsWith('/auth/')) {
    proxyHttp(req, res);
    return;
  }

  serveStatic(req, res);
});

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const urlPath = (req.url || '').split('?')[0];
  if (urlPath !== '/api/ws') {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (clientWs) => {
    const token = readToken();
    const upstreamUrl = `ws://${HERMES_HOST}:${HERMES_PORT}/api/ws?token=${encodeURIComponent(token)}`;
    const upstreamWs = new WebSocket(upstreamUrl);
    const pending = [];

    upstreamWs.on('open', () => {
      for (const msg of pending) {
        if (upstreamWs.readyState === WebSocket.OPEN) upstreamWs.send(msg);
      }
      pending.length = 0;
    });

    clientWs.on('message', (data, isBinary) => {
      const payload = isBinary ? data : data.toString();
      if (upstreamWs.readyState === WebSocket.OPEN) {
        upstreamWs.send(payload);
      } else if (upstreamWs.readyState === WebSocket.CONNECTING) {
        pending.push(payload);
      }
    });

    upstreamWs.on('message', (data, isBinary) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(isBinary ? data : data.toString());
      }
    });

    const closeBoth = (code = 1000, reason = '') => {
      try { if (clientWs.readyState <= WebSocket.OPEN) clientWs.close(code, reason); } catch {}
      try { if (upstreamWs.readyState <= WebSocket.OPEN) upstreamWs.close(code, reason); } catch {}
    };

    clientWs.on('close', () => closeBoth());
    upstreamWs.on('close', (code) => closeBoth(code >= 1000 && code < 5000 ? code : 1000));
    upstreamWs.on('error', (err) => {
      try {
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(JSON.stringify({ jsonrpc: '2.0', method: 'proxy.error', params: { message: err.message } }));
        }
      } catch {}
      closeBoth(1011, 'upstream error');
    });
    clientWs.on('error', () => closeBoth());
  });
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  console.log(`Hermes Mobile listening on http://${LISTEN_HOST}:${LISTEN_PORT} -> Hermes ${HERMES_HOST}:${HERMES_PORT}`);
});
