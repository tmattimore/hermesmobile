import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const HOME = process.env.HOME || '';
const HERMES_DIR = path.join(HOME, '.hermes');
const CLIENT_SECRET_FILE = process.env.GDRIVE_CLIENT_SECRET_FILE || path.join(HERMES_DIR, 'gdrive_client_secret.json');
const TOKEN_FILE = process.env.GDRIVE_TOKEN_FILE || path.join(HERMES_DIR, 'gdrive_token.json');
const PICKED_FILE = process.env.GDRIVE_PICKED_FILE || path.join(HERMES_DIR, 'gdrive_picked.json');
const PICKER_CFG_FILE = process.env.GDRIVE_PICKER_CFG_FILE || path.join(HERMES_DIR, 'gdrive_picker_config.json');

const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const pendingStates = new Map(); // state -> { redirectUri, createdAt }

function readJsonSafe(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function loadClientConfig() {
  const raw = readJsonSafe(CLIENT_SECRET_FILE, null);
  if (!raw) return null;
  const web = raw.web || raw.installed || raw;
  if (!web?.client_id || !web?.client_secret) return null;
  const appId = String(web.client_id).split('-')[0] || '';
  return {
    client_id: web.client_id,
    client_secret: web.client_secret,
    project_id: web.project_id || '',
    app_id: appId,
    auth_uri: web.auth_uri || 'https://accounts.google.com/o/oauth2/auth',
    token_uri: web.token_uri || 'https://oauth2.googleapis.com/token',
    redirect_uris: Array.isArray(web.redirect_uris) ? web.redirect_uris : [],
  };
}

function loadPickerConfig() {
  const cfg = readJsonSafe(PICKER_CFG_FILE, {});
  return {
    developer_key: process.env.GDRIVE_PICKER_API_KEY || cfg.developer_key || '',
  };
}

function resolveRedirectUri(req, client) {
  const host = String(req.headers.host || 'localhost:8444').trim();
  const isLocal = host.startsWith('localhost:') || host.startsWith('127.0.0.1:') || host === 'localhost';
  const proto = isLocal ? 'http' : 'https';
  const candidate = `${proto}://${host.replace(/^127\.0\.0\.1:/, 'localhost:')}/api/gdrive/callback`;
  if (client.redirect_uris.includes(candidate)) return candidate;
  return client.redirect_uris[0] || candidate;
}

async function exchangeToken(client, params) {
  const body = new URLSearchParams({
    client_id: client.client_id,
    client_secret: client.client_secret,
    ...params,
  });
  const resp = await fetch(client.token_uri, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || `Token exchange failed (${resp.status})`);
  }
  return data;
}

async function getValidAccessToken(client) {
  const tok = readJsonSafe(TOKEN_FILE, null);
  if (!tok?.access_token && !tok?.refresh_token) return null;
  const now = Date.now();
  if (tok.access_token && tok.expires_at && now < tok.expires_at - 60_000) {
    return tok.access_token;
  }
  if (!tok.refresh_token) return null;
  const refreshed = await exchangeToken(client, {
    grant_type: 'refresh_token',
    refresh_token: tok.refresh_token,
  });
  const updated = {
    access_token: refreshed.access_token,
    refresh_token: refreshed.refresh_token || tok.refresh_token,
    scope: refreshed.scope || tok.scope || SCOPE,
    token_type: refreshed.token_type || 'Bearer',
    expires_at: Date.now() + Number(refreshed.expires_in || 3600) * 1000,
    updated_at: new Date().toISOString(),
  };
  writeJsonAtomic(TOKEN_FILE, updated);
  return updated.access_token;
}

export const PICKER_SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'content-security-policy':
    "default-src 'self'; " +
    "script-src 'self' 'unsafe-inline' https://apis.google.com https://accounts.google.com https://www.gstatic.com; " +
    "style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob: https://*.googleusercontent.com https://*.gstatic.com https://drive-thirdparty.googleusercontent.com; " +
    "frame-src https://docs.google.com https://accounts.google.com https://drive.google.com; " +
    "connect-src 'self' https://www.googleapis.com https://docs.google.com https://accounts.google.com; " +
    "frame-ancestors 'none'; base-uri 'self'",
};

export async function handleGDriveRoute(req, res, urlPath, { readJsonBody, securityHeaders }) {
  const sendJson = (status, payload) => {
    res.writeHead(status, { 'content-type': 'application/json', ...securityHeaders });
    res.end(JSON.stringify(payload));
  };

  if (urlPath === '/api/gdrive/status' && req.method === 'GET') {
    const client = loadClientConfig();
    const tok = readJsonSafe(TOKEN_FILE, null);
    const picked = readJsonSafe(PICKED_FILE, { files: [] });
    const pcfg = loadPickerConfig();
    sendJson(200, {
      configured: Boolean(client),
      connected: Boolean(tok?.refresh_token || tok?.access_token),
      project_id: client?.project_id || null,
      app_id: client?.app_id || null,
      has_developer_key: Boolean(pcfg.developer_key),
      picked: Array.isArray(picked.files) ? picked.files : [],
    });
    return true;
  }

  if (urlPath === '/api/gdrive/auth' && req.method === 'GET') {
    const client = loadClientConfig();
    if (!client) {
      sendJson(400, { error: 'Google Drive OAuth client_secret not configured' });
      return true;
    }
    // Prune stale states (>15m)
    const now = Date.now();
    for (const [k, v] of pendingStates.entries()) {
      if (now - v.createdAt > 15 * 60_000) pendingStates.delete(k);
    }
    const state = crypto.randomBytes(24).toString('base64url');
    const redirectUri = resolveRedirectUri(req, client);
    pendingStates.set(state, { redirectUri, createdAt: now });

    const params = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: SCOPE,
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      state,
    });
    res.writeHead(302, { Location: `${client.auth_uri}?${params.toString()}`, ...securityHeaders });
    res.end();
    return true;
  }

  if (urlPath === '/api/gdrive/callback' && req.method === 'GET') {
    const client = loadClientConfig();
    if (!client) {
      res.writeHead(400, { 'content-type': 'text/plain', ...securityHeaders });
      res.end('Google Drive OAuth client not configured');
      return true;
    }
    const u = new URL(req.url || '/', 'http://localhost');
    const err = u.searchParams.get('error');
    if (err) {
      res.writeHead(302, { Location: `/drive-picker?error=${encodeURIComponent(err)}`, ...securityHeaders });
      res.end();
      return true;
    }
    const code = u.searchParams.get('code') || '';
    const state = u.searchParams.get('state') || '';
    const saved = pendingStates.get(state);
    pendingStates.delete(state);
    if (!code || !saved) {
      res.writeHead(302, { Location: `/drive-picker?error=${encodeURIComponent('invalid_or_expired_state')}`, ...securityHeaders });
      res.end();
      return true;
    }
    try {
      const data = await exchangeToken(client, {
        grant_type: 'authorization_code',
        code,
        redirect_uri: saved.redirectUri,
      });
      const prev = readJsonSafe(TOKEN_FILE, {});
      writeJsonAtomic(TOKEN_FILE, {
        access_token: data.access_token,
        refresh_token: data.refresh_token || prev.refresh_token || '',
        scope: data.scope || SCOPE,
        token_type: data.token_type || 'Bearer',
        expires_at: Date.now() + Number(data.expires_in || 3600) * 1000,
        updated_at: new Date().toISOString(),
      });
      res.writeHead(302, { Location: '/drive-picker?connected=1', ...securityHeaders });
      res.end();
    } catch (e) {
      res.writeHead(302, { Location: `/drive-picker?error=${encodeURIComponent(e.message)}`, ...securityHeaders });
      res.end();
    }
    return true;
  }

  if (urlPath === '/api/gdrive/token' && req.method === 'GET') {
    const client = loadClientConfig();
    if (!client) {
      sendJson(400, { error: 'Not configured' });
      return true;
    }
    try {
      const accessToken = await getValidAccessToken(client);
      if (!accessToken) {
        sendJson(401, { error: 'Not connected to Google Drive' });
        return true;
      }
      const pcfg = loadPickerConfig();
      sendJson(200, {
        access_token: accessToken,
        app_id: client.app_id,
        developer_key: pcfg.developer_key || '',
      });
    } catch (e) {
      sendJson(502, { error: e.message });
    }
    return true;
  }

  if (urlPath === '/api/gdrive/config' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const key = String(body.developer_key || '').trim();
      writeJsonAtomic(PICKER_CFG_FILE, { developer_key: key, updated_at: new Date().toISOString() });
      sendJson(200, { ok: true, has_developer_key: Boolean(key) });
    } catch (e) {
      sendJson(400, { error: e.message });
    }
    return true;
  }

  if (urlPath === '/api/gdrive/picked') {
    if (req.method === 'GET') {
      const picked = readJsonSafe(PICKED_FILE, { files: [] });
      sendJson(200, { files: Array.isArray(picked.files) ? picked.files : [] });
      return true;
    }
    if (req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const incoming = Array.isArray(body.files) ? body.files : [];
        const picked = readJsonSafe(PICKED_FILE, { files: [] });
        const byId = new Map((picked.files || []).map((f) => [f.id, f]));
        const now = new Date().toISOString();
        for (const f of incoming) {
          const id = String(f?.id || '').trim();
          if (!id) continue;
          byId.set(id, {
            id,
            name: String(f.name || id),
            mimeType: String(f.mimeType || ''),
            url: String(f.url || `https://drive.google.com/open?id=${id}`),
            picked_at: now,
          });
        }
        const files = [...byId.values()].sort((a, b) => String(b.picked_at || '').localeCompare(String(a.picked_at || '')));
        writeJsonAtomic(PICKED_FILE, { files });
        sendJson(200, { ok: true, count: files.length, files });
      } catch (e) {
        sendJson(400, { error: e.message });
      }
      return true;
    }
    if (req.method === 'DELETE') {
      try {
        const body = await readJsonBody(req);
        const id = String(body.id || '').trim();
        const picked = readJsonSafe(PICKED_FILE, { files: [] });
        const files = (picked.files || []).filter((f) => f.id !== id);
        writeJsonAtomic(PICKED_FILE, { files });
        sendJson(200, { ok: true, files });
      } catch (e) {
        sendJson(400, { error: e.message });
      }
      return true;
    }
    sendJson(405, { error: 'Method not allowed' });
    return true;
  }

  return false;
}
