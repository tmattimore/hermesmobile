#!/usr/bin/env node
// Hermes ⇄ Hermes Mobile compatibility check. Run after every Hermes update:
//   node scripts/check-hermes-compat.mjs            # static + live (needs :8444 proxy + hermes serve up)
//   node scripts/check-hermes-compat.mjs --static   # source-only, no network
// Exit 0 = compatible, 1 = something the app depends on changed. Writes no sessions to history
// (the live probe uses a lazy session it never prompts, then closes it).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HERMES_SRC = process.env.HERMES_AGENT_DIR || path.join(os.homedir(), '.hermes', 'hermes-agent');
const PROXY = process.env.HERMESMOBILE_URL || 'http://127.0.0.1:8444';
const STATIC_ONLY = process.argv.includes('--static');

let fail = 0;
let warn = 0;
const ok = (m) => console.log(`PASS ${m}`);
const bad = (m) => { fail++; console.log(`FAIL ${m}`); };
const meh = (m) => { warn++; console.log(`WARN ${m}`); };

function walk(dir, exts, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === '.git' || e.name === '__pycache__' || e.name === 'tests') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, exts, out);
    else if (exts.some((x) => e.name.endsWith(x))) out.push(p);
  }
  return out;
}
const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };

// ── 1. Static: every JSON-RPC method the app calls is still registered by the gateway ──────────
const appFiles = [
  path.join(ROOT, 'public', 'app.js'),
  ...walk(path.join(ROOT, 'ios-app', 'src'), ['.ts', '.tsx']),
  path.join(ROOT, 'ios-app', 'App.tsx'),
];
const appSrc = appFiles.map(read).join('\n');
const called = new Set([...appSrc.matchAll(/\brpc\(\s*['"]([a-z0-9_]+(?:\.[a-z0-9_]+)+)['"]/g)].map((m) => m[1]));

const pySrc = ['tui_gateway', 'gateway']
  .flatMap((d) => walk(path.join(HERMES_SRC, d), ['.py']))
  .map(read)
  .join('\n');
if (!pySrc) {
  bad(`Hermes source not found at ${HERMES_SRC} (set HERMES_AGENT_DIR)`);
} else {
  const registered = new Set(
    [...pySrc.matchAll(/(?:@method|canonical_method|register_method|\bmethod)\(\s*["']([a-z0-9_]+(?:\.[a-z0-9_]+)+)["']/g)].map((m) => m[1]),
  );
  for (const m of [...called].sort()) {
    if (registered.has(m)) ok(`rpc ${m} registered`);
    else bad(`rpc ${m} is called by the app but no longer registered by the gateway`);
  }

  // Known retirements: config.set keys the gateway now refuses (e.g. model → session.mutate).
  const refusals = [...pySrc.matchAll(/\buse_session_mutation_([a-z_]+)\b/g)].map((m) => m[1]);
  for (const key of new Set(refusals)) {
    const re = new RegExp(`config\\.set['"][^)]*key:\\s*['"]${key}['"]`, 's');
    if (re.test(appSrc)) bad(`app calls config.set key '${key}' — gateway refuses it (use_session_mutation_${key}); use session.mutate`);
    else ok(`no refused config.set key '${key}'`);
  }

  // Required params: canonical contracts declare required fields (no default) on *Params classes.
  // Every rpc('<method>', {...}) call in the app must pass each one, or the gateway refuses it
  // (e.g. session.interrupt without execution_generation → stale_generation).
  const contractSrc = walk(path.join(HERMES_SRC, 'tui_gateway', 'contracts'), ['.py']).map(read).join('\n');
  const classes = new Map();
  for (const m of contractSrc.matchAll(/^class (\w+)\(([\w, ]+)\):\n((?:[ \t]+.*\n|\n)*)/gm)) {
    const own = [...m[3].matchAll(/^    (\w+):\s*([^=\n]+?)\s*$/gm)]
      .filter((f) => !/\bNone\b/.test(f[2]) && f[1] !== 'model_config')
      .map((f) => f[1]);
    classes.set(m[1], { bases: m[2].split(',').map((s) => s.trim()), own });
  }
  const required = (name, seen = new Set()) => {
    if (seen.has(name) || !classes.has(name)) return [];
    seen.add(name);
    const c = classes.get(name);
    return [...new Set([...c.bases.flatMap((b) => required(b, seen)), ...c.own])];
  };
  const contractFor = new Map();
  for (const m of contractSrc.matchAll(/\(\s*['"]([a-z0-9_.]+)['"],\s*(\w+Params),/g)) contractFor.set(m[1], m[2]);
  for (const m of contractSrc.matchAll(/canonical_method\(\s*['"]([a-z0-9_.]+)['"],\s*params=(\w+)/g)) if (!contractFor.has(m[1])) contractFor.set(m[1], m[2]);
  for (const call of appSrc.matchAll(/\brpc\(\s*['"]([a-z0-9_.]+)['"]\s*,\s*(\{[^;]*?\})\s*[,)]/g)) {
    const [, method, body] = call;
    const cls = contractFor.get(method);
    if (!cls) continue;
    if (/\.\.\.\s*(params|opts|submitExtra|\w+Params)\b/.test(body) && !/session_id/.test(body)) continue; // built elsewhere
    const missing = required(cls).filter((f) => !new RegExp(`\\b${f}\\b`).test(body));
    if (missing.length) bad(`rpc ${method} call missing required ${missing.join(', ')} (contract ${cls}): ${body.replace(/\s+/g, ' ').slice(0, 90)}`);
  }
  ok(`required-param scan over ${contractFor.size} canonical contracts`);

  // Event types the app renders: warn if the gateway no longer emits the literal anywhere.
  const events = new Set([...read(path.join(ROOT, 'public', 'app.js')).matchAll(/type === '([a-z_]+\.[a-z_.]+)'/g)].map((m) => m[1]));
  for (const ev of [...events].sort()) {
    if (pySrc.includes(`"${ev}"`) || pySrc.includes(`'${ev}'`)) ok(`event ${ev} still emitted`);
    else meh(`event ${ev} handled by the app but not found in gateway source (renamed or app-only alias?)`);
  }
}

// ── 2. Live: the real proxy + gateway answer the calls the app makes, with the fields it reads ──
async function live() {
  const { default: WebSocket } = await import('ws');
  const base = PROXY.replace(/\/+$/, '');

  for (const p of ['/healthz', '/api/sessions?limit=1', '/api/sessions/search?q=test&limit=1', '/api/mcp/servers', '/api/audio/voice-config', '/api/mobile/inbox?view=inbox', '/api/mobile/vault']) {
    try {
      const r = await fetch(base + p);
      if (r.ok) ok(`GET ${p.split('?')[0]} → ${r.status}`);
      else bad(`GET ${p} → ${r.status}`);
    } catch (e) { bad(`GET ${p} → ${e.message}`); }
  }
  try {
    const d = await (await fetch(base + '/api/sessions?limit=1')).json();
    const row = (d.sessions || d)[0];
    for (const f of ['id', 'cwd', 'last_active', 'source', 'model']) {
      if (row && f in row) ok(`/api/sessions row has '${f}'`);
      else bad(`/api/sessions row missing '${f}' (drawer/unread/folders read it)`);
    }
  } catch (e) { bad(`/api/sessions shape: ${e.message}`); }

  const ws = new WebSocket(base.replace(/^http/, 'ws') + '/api/ws');
  let nextId = 1;
  const pending = new Map();
  ws.on('message', (buf) => {
    let msg; try { msg = JSON.parse(buf); } catch { return; }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id); pending.delete(msg.id);
      msg.error ? reject(Object.assign(new Error(msg.error.message || JSON.stringify(msg.error)), { data: msg.error.data, code: msg.error.code })) : resolve(msg.result);
    } else if (msg.id !== undefined && msg.method) {
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'compat probe' } }));
    }
  });
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); setTimeout(() => rej(new Error('ws connect timeout')), 10000); });
  ok('WS /api/ws connected through proxy');
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    setTimeout(() => { if (pending.delete(id)) reject(new Error(`timeout ${method}`)); }, 30000);
  });

  let sid = null;
  try {
    const pl = await rpc('projects.list', {});
    Array.isArray(pl?.projects) ? ok('projects.list → projects[]') : bad(`projects.list shape: ${JSON.stringify(pl).slice(0, 120)}`);

    const ib = await rpc('inbox.list', { limit: 10 });
    Array.isArray(ib?.items) ? ok('inbox.list → items[]') : bad(`inbox.list shape: ${JSON.stringify(ib).slice(0, 120)}`);

    // Lazy session in the scratch workspace; never prompted, so nothing lands in history.
    const cr = await rpc('session.create', { source: 'gui' });
    sid = cr?.session_id;
    sid ? ok('session.create → session_id') : bad(`session.create shape: ${JSON.stringify(cr).slice(0, 160)}`);
    if (cr && !('stored_session_id' in cr)) meh('session.create no longer returns stored_session_id (app uses it for unread/seen)');

    // Model switch path (the one that broke in v1.0): resume for the CAS tuple, then session.mutate.
    const stored = cr?.stored_session_id || sid;
    const snap = await rpc('session.resume', { session_id: stored, lazy: true, omit_messages: true });
    const hasCas = Number.isSafeInteger(snap?.revision) && Number.isSafeInteger(snap?.execution_generation);
    hasCas ? ok('session.resume → revision + execution_generation') : bad(`session.resume missing revision/execution_generation: ${JSON.stringify(snap).slice(0, 200)}`);
    if (snap?.session_id && snap.session_id !== sid) { rpc('session.close', { session_id: snap.session_id }).catch(() => {}); }
    if (hasCas) {
      const model = snap?.info?.model || cr?.info?.model;
      const provider = snap?.info?.provider || cr?.info?.provider;
      try {
        const mres = await rpc('session.mutate', {
          session_id: sid, request_id: `compat-${Date.now()}`, expected_revision: snap.revision,
          expected_generation: snap.execution_generation, operation: 'model',
          payload: { model, ...(provider ? { provider } : {}) },
        });
        ok(`session.mutate model accepted (status: ${mres?.status || 'applied'})`);
      } catch (e) {
        // A structured authority refusal (stale revision, unbuilt lazy session) still proves the verb +
        // operation are recognised; an unknown-method/unknown-operation/validation error does not.
        const msg = `${e.message} ${JSON.stringify(e.data || {})}`;
        if (/unknown (method|operation)|not found|-32601|validation|invalid params|unsupported operation/i.test(msg) && !e.data?.reason) bad(`session.mutate model rejected: ${msg.slice(0, 200)}`);
        else ok(`session.mutate model recognised (refused: ${(e.data?.reason || e.message).slice(0, 80)})`);
      }
    }
  } catch (e) {
    bad(`live RPC: ${e.message}`);
  } finally {
    if (sid) await rpc('session.close', { session_id: sid }).catch(() => {});
    ws.close();
  }
}

if (!STATIC_ONLY) {
  try { await live(); } catch (e) { bad(`live probe: ${e.message}`); }
}

console.log(`\n${fail ? `${fail} FAIL` : 'compatible'}${warn ? `, ${warn} warn` : ''} — ${called.size} RPCs checked against ${HERMES_SRC}`);
process.exit(fail ? 1 : 0);
