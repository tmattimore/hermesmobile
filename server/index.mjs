import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { listInbox, getItem, setDailyCheckbox } from './inbox.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const HERMES_HOST = process.env.HERMES_HOST || '127.0.0.1';
const HERMES_PORT = Number(process.env.HERMES_PORT || 9119);
const LISTEN_HOST = process.env.LISTEN_HOST || '127.0.0.1';
const LISTEN_PORT = Number(process.env.LISTEN_PORT || 8444);
const TOKEN_FILE = process.env.HERMES_TOKEN_FILE || path.join(process.env.HOME || '', '.hermes', 'mobile-serve-token');
const MOBILE_STATE_FILE = process.env.HERMES_MOBILE_STATE || path.join(process.env.HOME || '', '.hermes', 'mobile-state.json');
const MOBILE_FEEDBACK_FILE = process.env.HERMES_MOBILE_FEEDBACK || path.join(process.env.HOME || '', '.hermes', 'mobile-feedback.jsonl');
const ALLOWED_TAILSCALE_USERS = (process.env.HERMES_ALLOWED_TAILSCALE_USERS || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
if (!LOOPBACK_HOSTS.has(LISTEN_HOST) && process.env.HERMES_MOBILE_ALLOW_NON_LOOPBACK !== '1') {
  console.error(`Refusing to bind non-loopback LISTEN_HOST=${LISTEN_HOST}. Use Tailscale Serve on 127.0.0.1 or set HERMES_MOBILE_ALLOW_NON_LOOPBACK=1.`);
  process.exit(1);
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin',
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' blob: data:; media-src 'self' data: blob:; " +
    "connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'self'",
};

// Reserved / non-sendable WebSocket close codes per RFC 6455
const RESERVED_WS_CLOSE = new Set([1004, 1005, 1006, 1015]);
function sanitizeCloseCode(code) {
  if (typeof code !== 'number' || code < 1000 || code >= 5000 || RESERVED_WS_CLOSE.has(code)) {
    return 1011;
  }
  return code;
}

// ── Same-origin / Host / Tailscale identity checks ────────────────────
function isAllowedHostHeader(hostHeader) {
  if (!hostHeader) return false;
  const h = String(hostHeader).trim().toLowerCase();
  // Strip optional :port
  const hostOnly = h.startsWith('[') ? h.slice(1, h.indexOf(']')) : h.split(':')[0];
  if (hostOnly === '127.0.0.1' || hostOnly === 'localhost' || hostOnly === '::1') return true;
  if (hostOnly.endsWith('.ts.net')) return true;
  return false;
}

function isSameOriginRequest(req) {
  const host = String(req.headers.host || '').trim().toLowerCase();
  if (!isAllowedHostHeader(host)) return false;

  const sfs = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (sfs && sfs !== 'same-origin' && sfs !== 'none') return false;

  const origin = req.headers.origin;
  if (origin) {
    try {
      const u = new URL(origin);
      if (u.host.toLowerCase() !== host) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function isAllowedTailscaleUser(req) {
  if (ALLOWED_TAILSCALE_USERS.length === 0) return true;
  const tsUser = String(req.headers['tailscale-user-login'] || '').trim().toLowerCase();
  // Direct localhost requests (from scripts / health checks) have no Tailscale-User-Login header
  if (!tsUser && !req.headers['x-forwarded-for'] && !req.headers['x-forwarded-host']) {
    return true;
  }
  return ALLOWED_TAILSCALE_USERS.includes(tsUser);
}

// ── State & token helpers ─────────────────────────────────────────────
let cachedToken = { value: '', mtimeMs: 0 };
function readToken() {
  try {
    const st = fs.statSync(TOKEN_FILE);
    if (st.mtimeMs !== cachedToken.mtimeMs) {
      cachedToken = { value: fs.readFileSync(TOKEN_FILE, 'utf8').trim(), mtimeMs: st.mtimeMs };
    }
    return cachedToken.value;
  } catch {
    return process.env.HERMES_SESSION_TOKEN || '';
  }
}

function readMobileState() {
  try {
    return JSON.parse(fs.readFileSync(MOBILE_STATE_FILE, 'utf8'));
  } catch {
    return { starred: {} };
  }
}

function writeMobileState(st) {
  const dir = path.dirname(MOBILE_STATE_FILE);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${MOBILE_STATE_FILE}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(st, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, MOBILE_STATE_FILE);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        req.destroy();
        reject(new Error('Body too large'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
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
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const lk = k.toLowerCase();
    if (HOP_BY_HOP.has(lk) || lk === 'host' || lk === 'x-hermes-session-token') continue;
    headers[k] = v;
  }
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
      const outHeaders = {};
      for (const [k, v] of Object.entries(upRes.headers)) {
        if (!HOP_BY_HOP.has(k.toLowerCase())) outHeaders[k] = v;
      }
      res.writeHead(upRes.statusCode || 502, outHeaders);
      upRes.pipe(res);
    }
  );

  upstream.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json', ...SECURITY_HEADERS });
      res.end(JSON.stringify({ error: 'Hermes backend unreachable', detail: err.message }));
    } else {
      res.destroy(err);
    }
  });

  res.on('close', () => {
    if (!res.writableEnded) upstream.destroy();
  });

  req.pipe(upstream);
}

function serveStatic(req, res) {
  let rawPath = (req.url || '/').split('?')[0];
  try {
    rawPath = decodeURIComponent(rawPath);
  } catch {
    res.writeHead(400, SECURITY_HEADERS);
    res.end('Bad Request');
    return;
  }

  let rel = rawPath === '/' ? 'index.html' : rawPath.replace(/^\/+/, '');
  let filePath = path.resolve(PUBLIC_DIR, rel);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, SECURITY_HEADERS);
    res.end('Forbidden');
    return;
  }

  let exists = false;
  try {
    exists = fs.existsSync(filePath) && !fs.statSync(filePath).isDirectory();
  } catch {
    exists = false;
  }

  if (!exists) {
    // Missing asset with an extension should 404 instead of serving index.html
    if (path.extname(rel)) {
      res.writeHead(404, SECURITY_HEADERS);
      res.end('Not Found');
      return;
    }
    filePath = path.join(PUBLIC_DIR, 'index.html');
  }

  const ext = path.extname(filePath).toLowerCase();
  const mime = MIME[ext] || 'application/octet-stream';
  const cacheControl = ext === '.html' || ext === '.js' || ext === '.css'
    ? 'no-cache, must-revalidate'
    : 'public, max-age=3600';

  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(404, SECURITY_HEADERS);
      res.end('Not Found');
    } else {
      res.destroy();
    }
  });
  stream.once('open', () => {
    res.writeHead(200, {
      'content-type': mime,
      'cache-control': cacheControl,
      ...SECURITY_HEADERS,
    });
    stream.pipe(res);
  });
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  if (!isAllowedHostHeader(req.headers.host)) {
    res.writeHead(403, { 'content-type': 'application/json', ...SECURITY_HEADERS });
    res.end(JSON.stringify({ error: 'Forbidden host' }));
    return;
  }

  if (!isAllowedTailscaleUser(req)) {
    res.writeHead(403, { 'content-type': 'application/json', ...SECURITY_HEADERS });
    res.end(JSON.stringify({ error: 'Forbidden user' }));
    return;
  }

  if (urlPath === '/healthz') {
    const token = readToken();
    let responded = false;
    const reply = (status, payload) => {
      if (responded) return;
      responded = true;
      res.writeHead(status, { 'content-type': 'application/json', ...SECURITY_HEADERS });
      res.end(JSON.stringify(payload));
    };
    const check = http.request(
      { hostname: HERMES_HOST, port: HERMES_PORT, path: '/api/status', method: 'GET', timeout: 3000 },
      (r) => {
        r.resume();
        r.on('end', () => {
          const healthy = r.statusCode >= 200 && r.statusCode < 400 && Boolean(token);
          reply(healthy ? 200 : 503, { ok: healthy, hermes_status: r.statusCode, has_token: Boolean(token) });
        });
      }
    );
    check.on('timeout', () => check.destroy(new Error('Upstream health check timed out')));
    check.on('error', (err) => reply(503, { ok: false, error: err.message }));
    check.end();
    return;
  }

  // Enforce same-origin on state-changing requests (blocks cross-site CSRF)
  if (req.method !== 'GET' && req.method !== 'HEAD' && !isSameOriginRequest(req)) {
    res.writeHead(403, { 'content-type': 'application/json', ...SECURITY_HEADERS });
    res.end(JSON.stringify({ error: 'Cross-origin request blocked' }));
    return;
  }

  if (urlPath === '/api/mobile/stars') {
    if (req.method === 'GET') {
      const st = readMobileState();
      res.writeHead(200, { 'content-type': 'application/json', ...SECURITY_HEADERS });
      res.end(JSON.stringify({ starred: st.starred || {} }));
      return;
    }
    if (req.method === 'POST') {
      readJsonBody(req).then((body) => {
        const sid = String(body.session_id || '').trim();
        if (!sid) {
          res.writeHead(400, { 'content-type': 'application/json', ...SECURITY_HEADERS });
          res.end(JSON.stringify({ error: 'session_id required' }));
          return;
        }
        const st = readMobileState();
        st.starred = st.starred || {};
        if (body.starred) st.starred[sid] = Date.now();
        else delete st.starred[sid];
        try {
          writeMobileState(st);
        } catch (err) {
          res.writeHead(500, { 'content-type': 'application/json', ...SECURITY_HEADERS });
          res.end(JSON.stringify({ error: 'Failed to persist stars', detail: err.message }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json', ...SECURITY_HEADERS });
        res.end(JSON.stringify({ ok: true, starred: st.starred }));
      }).catch((e) => {
        res.writeHead(400, { 'content-type': 'application/json', ...SECURITY_HEADERS });
        res.end(JSON.stringify({ error: e.message }));
      });
      return;
    }
    res.writeHead(405, { 'content-type': 'application/json', ...SECURITY_HEADERS });
    res.end(JSON.stringify({ error: 'Method not allowed' }));
    return;
  }

  // Per-session "last looked at" watermarks (session last_active seconds) for unread dots.
  // Hermes' native last_read_at only covers desktop-owned sessions, so mobile keeps its own.
  if (urlPath === '/api/mobile/seen') {
    if (req.method === 'GET') {
      const st = readMobileState();
      res.writeHead(200, { 'content-type': 'application/json', ...SECURITY_HEADERS });
      res.end(JSON.stringify({ seen: st.seen || {} }));
      return;
    }
    if (req.method === 'POST') {
      readJsonBody(req).then((body) => {
        const updates = body && typeof body.seen === 'object' && body.seen ? body.seen : {};
        const st = readMobileState();
        st.seen = st.seen || {};
        for (const [sid, ts] of Object.entries(updates)) {
          const n = Number(ts);
          if (!sid || !Number.isFinite(n)) continue;
          st.seen[String(sid).slice(0, 120)] = Math.max(Number(st.seen[sid]) || 0, n);
        }
        // Keep the file bounded: drop the oldest watermarks past 600 entries.
        const entries = Object.entries(st.seen);
        if (entries.length > 600) {
          entries.sort((a, b) => b[1] - a[1]);
          st.seen = Object.fromEntries(entries.slice(0, 600));
        }
        try {
          writeMobileState(st);
        } catch (err) {
          res.writeHead(500, { 'content-type': 'application/json', ...SECURITY_HEADERS });
          res.end(JSON.stringify({ error: 'Failed to persist seen state', detail: err.message }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json', ...SECURITY_HEADERS });
        res.end(JSON.stringify({ ok: true, seen: st.seen }));
      }).catch((e) => {
        res.writeHead(400, { 'content-type': 'application/json', ...SECURITY_HEADERS });
        res.end(JSON.stringify({ error: e.message }));
      });
      return;
    }
    res.writeHead(405, { 'content-type': 'application/json', ...SECURITY_HEADERS });
    res.end(JSON.stringify({ error: 'Method not allowed' }));
    return;
  }

  // ── Inbox: Signal deliveries with checkboxes wired to daily-note lines ──
  if (urlPath.startsWith('/api/mobile/inbox')) {
    const sendJson = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...SECURITY_HEADERS });
      res.end(JSON.stringify(payload));
    };
    if (urlPath === '/api/mobile/inbox' && req.method === 'GET') {
      try {
        const st = readMobileState();
        // First open: don't flood the badge with two weeks of history — only the last day is "new".
        if (!st.inbox?.read_before) {
          st.inbox = { ...(st.inbox || {}), read_before: Date.now() - 24 * 3600 * 1000 };
          writeMobileState(st);
        }
        const view = new URL(req.url, 'http://x').searchParams.get('view') === 'done' ? 'done' : 'inbox';
        sendJson(200, listInbox(st, view));
      } catch (e) {
        sendJson(500, { error: 'Failed to read inbox', detail: e.message });
      }
      return;
    }
    if (urlPath === '/api/mobile/inbox/mark' && req.method === 'POST') {
      readJsonBody(req).then((body) => {
        const ids = (Array.isArray(body.ids) ? body.ids : [body.id]).map(String).filter((s) => /^[\w-]{4,64}\/[\d_-]{19}$/.test(s)).slice(0, 200);
        const st = readMobileState();
        st.inbox = st.inbox || {};
        for (const key of ['read', 'done']) {
          if (typeof body[key] !== 'boolean') continue;
          st.inbox[key] = st.inbox[key] || {};
          for (const id of ids) {
            if (body[key]) st.inbox[key][id] = Date.now();
            else delete st.inbox[key][id];
          }
        }
        // Bound: forget flags for items older than the lookback window.
        const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
        for (const key of ['read', 'done']) {
          for (const [id, t] of Object.entries(st.inbox[key] || {})) if (t < cutoff) delete st.inbox[key][id];
        }
        writeMobileState(st);
        sendJson(200, { ok: true });
      }).catch((e) => sendJson(400, { error: e.message }));
      return;
    }
    if (urlPath === '/api/mobile/inbox/check' && req.method === 'POST') {
      readJsonBody(req).then((body) => {
        const st = readMobileState();
        const item = getItem(st, body.id);
        if (!item) return sendJson(404, { error: 'Message not found' });
        const task = item.tasks.find((t) => t.line === Number(body.line));
        if (!task) return sendJson(404, { error: 'Not a checkable line' });
        const checked = !!body.checked;
        if (task.source === 'vault') {
          // Flip the line where it lives now (rollover carries it forward to the newest note).
          const ref = task.refs[task.refs.length - 1];
          const r = setDailyCheckbox(ref, checked);
          return sendJson(200, { ok: true, source: 'vault', checked, file: r.file, changed: r.changed });
        }
        st.inbox = st.inbox || {};
        st.inbox.checks = st.inbox.checks || {};
        st.inbox.checks[`${item.id}#${task.line}`] = checked;
        writeMobileState(st);
        return sendJson(200, { ok: true, source: 'local', checked });
      }).catch((e) => sendJson(409, { error: e.message }));
      return;
    }
    sendJson(405, { error: 'Method not allowed' });
    return;
  }

  if (urlPath === '/api/mobile/feedback') {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'application/json', ...SECURITY_HEADERS });
      res.end(JSON.stringify({ error: 'Method not allowed' }));
      return;
    }
    readJsonBody(req).then((body) => {
      const text = String(body.text || '').trim();
      if (!text) {
        res.writeHead(400, { 'content-type': 'application/json', ...SECURITY_HEADERS });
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
      try {
        fs.mkdirSync(path.dirname(MOBILE_FEEDBACK_FILE), { recursive: true });
        fs.appendFileSync(MOBILE_FEEDBACK_FILE, JSON.stringify(entry) + '\n', { mode: 0o600 });
      } catch (err) {
        res.writeHead(500, { 'content-type': 'application/json', ...SECURITY_HEADERS });
        res.end(JSON.stringify({ error: 'Failed to save feedback', detail: err.message }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', ...SECURITY_HEADERS });
      res.end(JSON.stringify({ ok: true, saved: entry.ts }));
    }).catch((e) => {
      res.writeHead(400, { 'content-type': 'application/json', ...SECURITY_HEADERS });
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

server.on('error', (err) => {
  console.error('Hermes Mobile server error:', err.message);
  process.exit(1);
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });

server.on('upgrade', (req, socket, head) => {
  const urlPath = (req.url || '').split('?')[0];
  if (urlPath !== '/api/ws' || !isSameOriginRequest(req) || !isAllowedTailscaleUser(req)) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (clientWs) => {
    const token = readToken();
    const upstreamUrl = `ws://${HERMES_HOST}:${HERMES_PORT}/api/ws?token=${encodeURIComponent(token)}`;
    const upstreamWs = new WebSocket(upstreamUrl, { maxPayload: 32 * 1024 * 1024 });
    const pending = [];
    let clientAlive = true;

    clientWs.on('pong', () => {
      clientAlive = true;
    });

    const pingTimer = setInterval(() => {
      if (clientWs.readyState !== WebSocket.OPEN) return;
      if (!clientAlive) {
        clientWs.terminate();
        return;
      }
      clientAlive = false;
      try { clientWs.ping(); } catch { clientWs.terminate(); }
    }, 20000);

    const closeBoth = (rawCode = 1000, reason = '') => {
      clearInterval(pingTimer);
      const code = sanitizeCloseCode(rawCode);
      if (clientWs.readyState <= WebSocket.OPEN) {
        try { clientWs.close(code, reason); } catch { clientWs.terminate(); }
      }
      if (upstreamWs.readyState <= WebSocket.OPEN) {
        try { upstreamWs.close(code, reason); } catch { upstreamWs.terminate(); }
      }
    };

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

    clientWs.on('close', (code) => closeBoth(code));
    upstreamWs.on('close', (code) => closeBoth(code));
    upstreamWs.on('error', (err) => {
      try {
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(JSON.stringify({ jsonrpc: '2.0', method: 'proxy.error', params: { message: err.message } }));
        }
      } catch {}
      closeBoth(1011, 'upstream error');
    });
    clientWs.on('error', () => closeBoth(1011));
  });
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  console.log(`Hermes Mobile listening on http://${LISTEN_HOST}:${LISTEN_PORT} -> Hermes ${HERMES_HOST}:${HERMES_PORT}`);
});
