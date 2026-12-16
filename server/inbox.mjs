// Inbox: everything Hermes sent you on Signal (cron deliveries), with checkboxes wired to the
// real daily-note lines they came from. Checking a box here flips `- [ ]` ↔ `- [x]` on that line.
//
// Source of truth for messages: ~/.hermes/cron/output/<job_id>/<YYYY-MM-DD_HH-MM-SS>.md for jobs
// whose `deliver` targets Signal. Nothing is copied or cached to disk; read/done flags live in
// mobile-state.json under `inbox`.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const HOME = process.env.HOME || '';
const CRON_DIR = process.env.HERMES_CRON_DIR || path.join(HOME, '.hermes', 'cron');
const VAULT = process.env.HERMES_VAULT || path.join(HOME, 'Obsidian', 'tmattimore');
// Obsidian identifies vaults by folder name in obsidian://open?vault=…
const VAULT_NAME = process.env.HERMES_VAULT_NAME || path.basename(VAULT);
export { VAULT_NAME };
const DAILY_REL = 'daily-notes';
const LOOKBACK_DAYS = Number(process.env.HERMES_INBOX_DAYS || 14);
const MAX_ITEMS = 80;
const MAX_CACHE_ENTRIES = 500;
const FILE_RE = /^(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})\.md$/;
const MEETINGS_REL = '60-meetings';
const DAILY_FILE_RE = /^daily-notes\/\d{4}-\d{2}-\d{2}\.md$/;
const TASK_RE = /^(\s*)(?:[-*+]|\d+[.)])\s+\[( |x|X)\]\s+(.*)$/;
const LIST_RE = /^(\s*)(?:[-*+•]|\d+[.)])\s+(?!\[[ xX]\])(.+)$/;

// ── helpers ───────────────────────────────────────────────────────────
const cache = new Map(); // abs path -> { mtimeMs, value } (LRU bounded to MAX_CACHE_ENTRIES)
function readCached(abs, parse) {
  let st;
  try { st = fs.statSync(abs); } catch { return null; }
  const hit = cache.get(abs);
  if (hit && hit.mtimeMs === st.mtimeMs) {
    // Refresh LRU recency
    cache.delete(abs);
    cache.set(abs, hit);
    return hit.value;
  }
  const value = parse(fs.readFileSync(abs, 'utf8'));
  cache.delete(abs);
  cache.set(abs, { mtimeMs: st.mtimeMs, value });
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    cache.delete(oldestKey);
  }
  return value;
}

function localDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function addDays(iso, n) {
  const d = new Date(`${iso}T12:00:00`);
  d.setDate(d.getDate() + n);
  return localDate(d);
}

export function isInboxJob(j) {
  if (!j?.id) return false;
  const deliver = JSON.stringify(j.deliver ?? '').toLowerCase();
  const originPlat = String(j.origin?.platform ?? '').toLowerCase();
  return (
    deliver.includes('signal') ||
    /\binbox\b/.test(deliver) ||
    (deliver.includes('origin') && originPlat === 'signal')
  );
}

function signalJobs() {
  const raw = readCached(path.join(CRON_DIR, 'jobs.json'), (t) => JSON.parse(t));
  const list = Array.isArray(raw) ? raw : raw?.jobs || [];
  const out = new Map();
  for (const j of list) {
    if (!isInboxJob(j)) continue;
    out.set(j.id, { name: j.name || j.id });
  }
  return out;
}

/** The text that was delivered: the agent's final response, or a script job's stdout. */
export function deliveredText(file) {
  if (/\*\*Status:\*\*\s*silent/i.test(file.slice(0, 600))) return '';
  let body = '';
  const r = file.lastIndexOf('\n## Response\n');
  if (r >= 0) body = file.slice(r + '\n## Response\n'.length);
  else if (/\*\*Mode:\*\*\s*no_agent/i.test(file.slice(0, 600))) {
    const sep = file.indexOf('\n---\n');
    if (sep >= 0) body = file.slice(sep + 5);
  }
  body = body.trim();
  if (!body || body.startsWith('[SILENT]')) return '';
  return body;
}

const STOP = new Set(['the', 'and', 'for', 'with', 'to', 'of', 'on', 'in', 'a', 'an', 'at', 'is', 'it', 'or', 'by', 'be', 'up', 'as', 'so', 'if', 'he', 'his', 'her', 'she', 'my', 'me', 'you', 'your', 'this', 'that', 'from']);
const COMMON_WORDS = new Set([
  'call', 'email', 'send', 'write', 'review', 'check', 'update', 'follow', 'meeting', 'notes',
  'schedule', 'book', 'pay', 'buy', 'get', 'ask', 'tell', 'ping', 'text', 'reply', 'read',
  'finish', 'start', 'make', 'create', 'fix', 'clean', 'plan', 'order', 'cancel', 'confirm',
  'share', 'post', 'draft', 'edit', 'prep', 'prepare', 'submit', 'approve', 'sign', 'sync',
  'discuss', 'schedule', 'task', 'todo', 'item', 'today', 'tomorrow', 'week', 'month', 'morning',
  'afternoon', 'evening', 'urgent', 'important', 'done', 'pending', 'new', 'old', 'next', 'last',
  'first', 'final', 'quick', 'short', 'long', 'open', 'close', 'add', 'remove', 'move', 'run',
  'test', 'build', 'ship', 'deploy', 'merge', 'push', 'pull', 'report', 'summary', 'doc', 'docs',
  'note', 'file', 'link', 'page', 'site', 'app', 'work', 'home', 'team', 'client', 'project',
  'budget', 'invoice', 'rent', 'bill', 'bills', 'tax', 'taxes', 'groceries', 'dentist', 'doctor',
  'gym', 'workout', 'flight', 'hotel', 'trip', 'dinner', 'lunch', 'coffee', 'breakfast', 'mom', 'dad',
]);

/** Normalize task text for exact short-task matching (strips markdown, wikilinks, (Name) prefix, trailing — [[...]]). */
export function normalizeTaskText(s) {
  return String(s || '')
    .replace(/<!--.*?-->/g, ' ')
    .replace(/\s*[—–-]\s*\[\[[^\]]*\]\]\s*$/, '')
    .replace(/^\s*\([^)]{1,40}\)\s*/, '')
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]+)\]\]/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokens(s) {
  const clean = String(s)
    .replace(/<!--.*?-->/g, ' ')
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]+)\]\]/g, ' $1 ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, ' $1 ')
    .toLowerCase();
  return new Set(clean.split(/[^a-z0-9]+/).filter((t) => t.length > 1 && !STOP.has(t)));
}

/** Extract distinguishing tokens (proper-noun-like capitalized words not at sentence start, numbers, alphanumerics with digits). */
function distinguishingTokens(s) {
  const clean = String(s || '')
    .replace(/<!--.*?-->/g, ' ')
    .replace(/\s*[—–-]\s*\[\[[^\]]*\]\]\s*$/, '')
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]+)\]\]/g, ' $1 ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, ' $1 ')
    .replace(/[*_`~]/g, ' ');
  const out = new Set();
  const words = clean.split(/[^A-Za-z0-9]+/).filter(Boolean);
  words.forEach((w, idx) => {
    const low = w.toLowerCase();
    if (STOP.has(low)) return;
    if (/\d/.test(w)) {
      out.add(low);
      return;
    }
    // Capitalized word after index 0 (or non-common capitalized word anywhere) is likely a name/entity
    if (/^[A-Z][a-z]+$/.test(w) && (idx > 0 || !COMMON_WORDS.has(low)) && !COMMON_WORDS.has(low)) {
      out.add(low);
    }
  });
  return out;
}

function hasDistinguishingConflict(wantDist, candDist, wantToks, candToks) {
  // Reject if both sides have distinguishing tokens (e.g. names/numbers) and each has at least one
  // distinguishing token completely absent from the other side (e.g. "John" vs "Jane", "Q3" vs "Q4").
  const wantOnly = [...wantDist].filter((t) => !candToks.has(t));
  const candOnly = [...candDist].filter((t) => !wantToks.has(t));
  return wantOnly.length > 0 && candOnly.length > 0;
}

function dice(a, b) {
  if (!a.size || !b.size) return { score: 0, shared: 0 };
  let shared = 0;
  for (const t of a) if (b.has(t)) shared++;
  return { score: (2 * shared) / (a.size + b.size), shared };
}

function parseDaily(text) {
  const lines = text.split('\n');
  const tasks = [];
  lines.forEach((line, idx) => {
    const m = line.match(TASK_RE);
    if (m && m[3].trim()) {
      tasks.push({
        idx,
        line,
        checked: m[2] !== ' ',
        toks: tokens(m[3]),
        norm: normalizeTaskText(m[3]),
        dist: distinguishingTokens(m[3]),
      });
    }
  });
  return { tasks };
}

function dailyNote(date) {
  const rel = `${DAILY_REL}/${date}.md`;
  const parsed = readCached(path.join(VAULT, rel), parseDaily);
  return parsed ? { rel, ...parsed } : null;
}

// ── Meeting-note links: "… — Grayson Zulauf - Heron" → [[2026-12-09 - Grayson Zulauf - Heron]] ──
let meetingIndex = { mtimeMs: -1, names: [] };
function meetingNames() {
  const dir = path.join(VAULT, MEETINGS_REL);
  let st;
  try { st = fs.statSync(dir); } catch { return []; }
  if (st.mtimeMs !== meetingIndex.mtimeMs) {
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.md')).map((n) => n.slice(0, -3)); } catch {}
    meetingIndex = { mtimeMs: st.mtimeMs, names };
  }
  return meetingIndex.names;
}

const stripDatePrefix = (s) => String(s).replace(/^\d{4}-\d{2}-\d{2}\s+-\s+/, '');

/**
 * Resolve the trailing "— <meeting title>" of a task line to a vault note. Prefers a wikilink already
 * on the matched daily-note line; otherwise a unique 60-meetings/ file whose title matches exactly
 * (same-date file wins ties). Returns { title, target } or null.
 */
export function resolveMeetingNote(text, refLine, date) {
  const m = String(text || '').match(/\s[—–]\s+([^—–[\]]{3,120})\s*$/);
  if (!m) return null;
  const title = m[1].trim();
  const wanted = title.toLowerCase();
  for (const w of String(refLine || '').matchAll(/\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]/g)) {
    const target = w[1].trim();
    if (stripDatePrefix(target.split('/').pop()).toLowerCase() === wanted) return { title, target };
  }
  const hits = meetingNames().filter((n) => stripDatePrefix(n).toLowerCase() === wanted);
  const sameDay = hits.filter((n) => n.startsWith(`${date} - `));
  const pick = sameDay.length === 1 ? sameDay[0] : hits.length === 1 ? hits[0] : null;
  return pick ? { title, target: `${MEETINGS_REL}/${pick}` } : null;
}

/** Best matching checkbox line in each daily note from the message's date through today. */
export function findRefs(text, fromDate, today) {
  const want = tokens(text);
  const wantNorm = normalizeTaskText(text);
  const wantDist = distinguishingTokens(text);
  if (!wantNorm) return [];
  const refs = [];
  for (let d = fromDate; d <= today; d = addDays(d, 1)) {
    const note = dailyNote(d);
    if (!note) continue;
    // 1. Exact normalized match (handles short tasks like "Call Mom" or "Pay rent" with <3 tokens)
    const exactMatches = note.tasks.filter((t) => t.norm && t.norm === wantNorm);
    if (exactMatches.length === 1) {
      const best = exactMatches[0];
      refs.push({ file: note.rel, line: best.idx, text: best.line, checked: best.checked, date: d });
      continue;
    }
    if (exactMatches.length > 1) continue; // ambiguous exact duplicate in daily note
    // 2. Fuzzy token match for longer tasks (>= 3 tokens), rejecting distinguishing-token conflicts
    if (want.size < 3) continue;
    let best = null;
    let second = 0;
    for (const t of note.tasks) {
      const { score, shared } = dice(want, t.toks);
      if (shared < 3) continue;
      if (hasDistinguishingConflict(wantDist, t.dist, want, t.toks)) continue;
      if (!best || score > best.score) { second = best?.score || 0; best = { ...t, score }; }
      else if (score > second) second = score;
    }
    // Confident and unambiguous only: a wrong match would tick the wrong to-do.
    if (best && best.score >= 0.6 && best.score - second >= 0.08) {
      refs.push({ file: note.rel, line: best.idx, text: best.line, checked: best.checked, date: d });
    }
  }
  return refs;
}

function buildItem(jobId, jobName, fileName, today, st) {
  const m = fileName.match(FILE_RE);
  const abs = path.join(CRON_DIR, 'output', jobId, fileName);
  const body = readCached(abs, deliveredText);
  if (!body) return null;
  const id = `${jobId}/${fileName.replace(/\.md$/, '')}`;
  const date = m[1];
  const ts = new Date(`${date}T${m[2]}:${m[3]}:${m[4]}`).getTime();
  const local = st.checks || {};
  const tasks = [];
  body.split('\n').forEach((line, i) => {
    const t = line.match(TASK_RE);
    const l = t ? null : line.match(LIST_RE);
    if (!t && !l) return;
    const text = t ? t[3] : l[2];
    const refs = findRefs(text, date, today);
    const meeting = resolveMeetingNote(text, refs.length ? refs[refs.length - 1].text : '', date);
    if (refs.length) {
      // Live state = the most recent daily note that carries this line (rollover moves it forward).
      tasks.push({ line: i, kind: t ? 'checkbox' : 'list', source: 'vault', checked: refs[refs.length - 1].checked, refs, meeting });
    } else if (t) {
      const key = `${id}#${i}`;
      tasks.push({ line: i, kind: 'checkbox', source: 'local', checked: key in local ? !!local[key] : t[2] !== ' ', refs: [], meeting });
    }
  });
  return {
    id,
    job_id: jobId,
    job_name: jobName,
    ts,
    date,
    body,
    tasks,
    vault: VAULT_NAME,
    read: !!st.read?.[id],
    done: !!st.done?.[id],
  };
}

export function listInbox(mobileState, view = 'inbox') {
  const st = mobileState.inbox || {};
  const readBefore = Number(st.read_before || 0);
  const jobs = signalJobs();
  const today = localDate();
  const cutoff = addDays(today, -LOOKBACK_DAYS);
  const files = [];
  for (const [jobId, job] of jobs) {
    let names = [];
    try { names = fs.readdirSync(path.join(CRON_DIR, 'output', jobId)); } catch { continue; }
    for (const n of names) {
      const m = n.match(FILE_RE);
      if (m && m[1] >= cutoff) files.push({ jobId, name: job.name, file: n, key: `${m[1]}_${m[2]}${m[3]}${m[4]}` });
    }
  }
  files.sort((a, b) => (a.key < b.key ? 1 : -1));
  const items = [];
  let unread = 0;
  for (const f of files) {
    const item = buildItem(f.jobId, f.name, f.file, today, st);
    if (!item) continue;
    if (item.ts < readBefore) item.read = true;
    if (!item.done && !item.read) unread++;
    if ((view === 'done') === item.done && items.length < MAX_ITEMS) items.push(item);
  }
  return { items, unread, today };
}

/** Rebuild one item server-side (never trust client-sent paths/lines). */
export function getItem(mobileState, id) {
  const m = String(id || '').match(/^([A-Za-z0-9_-]{4,64})\/(\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2})$/);
  if (!m) return null;
  const job = signalJobs().get(m[1]);
  if (!job) return null;
  return buildItem(m[1], job.name, `${m[2]}.md`, localDate(), mobileState.inbox || {});
}

export function unreadCount(mobileState) {
  return listInbox(mobileState, 'inbox').unread;
}

let tmpCounter = 0;

function makeConflictError(msg) {
  const err = new Error(msg);
  err.statusCode = 409;
  err.code = 'CONFLICT';
  return err;
}

/**
 * Flip one checkbox line in a daily note. Verifies the line is still what the client saw (or
 * finds it uniquely if lines shifted), changes only the `[ ]`/`[x]` marker, writes via a temp
 * file outside the synced vault, detects concurrent modifications before moving into place,
 * and never rolls back stale `before` content on mismatch.
 */
export function setDailyCheckbox(ref, checked, opts = {}) {
  const rel = String(ref?.file || '');
  if (!DAILY_FILE_RE.test(rel)) throw new Error('Only daily-notes/YYYY-MM-DD.md can be edited');
  const abs = path.join(VAULT, rel);
  if (!abs.startsWith(path.join(VAULT, DAILY_REL) + path.sep)) throw new Error('Bad path');
  const beforeStat = fs.statSync(abs);
  const before = fs.readFileSync(abs, 'utf8');
  const lines = before.split('\n');
  const expected = String(ref.text ?? '');
  let idx = Number(ref.line);
  if (lines[idx] !== expected) {
    const hits = lines.reduce((acc, l, i) => (l === expected ? [...acc, i] : acc), []);
    // Also accept the line in its other state (it may have been ticked elsewhere since).
    const alt = expected.replace(/\[( |x|X)\]/, (_, c) => (c === ' ' ? '[x]' : '[ ]'));
    const altHits = lines.reduce((acc, l, i) => (l === alt ? [...acc, i] : acc), []);
    if (hits.length === 1) idx = hits[0];
    else if (!hits.length && altHits.length === 1) idx = altHits[0];
    else throw makeConflictError(`Line changed in ${rel}; refresh and try again`);
  }
  const m = lines[idx].match(TASK_RE);
  if (!m) throw new Error('Not a checkbox line');
  const updated = lines[idx].replace(/\[( |x|X)\]/, checked ? '[x]' : '[ ]');
  if (updated === lines[idx]) return { file: rel, line: idx, text: updated, changed: false };
  lines[idx] = updated;
  const after = lines.join('\n');
  const mode = beforeStat.mode & 0o777;

  // Write temp file outside the synced Obsidian vault so Obsidian Sync / iCloud never sees it.
  const tmpDir = process.env.HERMES_INBOX_TMP_DIR || os.tmpdir();
  fs.mkdirSync(tmpDir, { recursive: true });
  const suffix = `${process.pid}-${++tmpCounter}-${crypto.randomBytes(6).toString('hex')}`;
  const tmp = path.join(tmpDir, `hm-daily-${suffix}.tmp`);
  let fallbackTmp = null;
  try {
    fs.writeFileSync(tmp, after, { mode });
    // Test hook (no-op in production) so unit tests can simulate concurrent edits between read & write.
    if (typeof opts._beforeCommit === 'function') opts._beforeCommit();
    // Concurrent-modification check immediately before replacing the vault file.
    const nowStat = fs.statSync(abs);
    const nowContent = fs.readFileSync(abs, 'utf8');
    if (nowStat.mtimeMs !== beforeStat.mtimeMs || nowContent !== before) {
      throw makeConflictError(`${rel} was modified concurrently; refresh and try again`);
    }
    try {
      fs.renameSync(tmp, abs);
    } catch (err) {
      if (err?.code !== 'EXDEV') throw err;
      // Cross-device fallback: copy to a hidden temp path in the target dir, rename atomically,
      // and clean up in finally if anything fails.
      fallbackTmp = path.join(path.dirname(abs), `.hm-tmp-${suffix}`);
      fs.copyFileSync(tmp, fallbackTmp);
      fs.chmodSync(fallbackTmp, mode);
      const recheckStat = fs.statSync(abs);
      const recheckContent = fs.readFileSync(abs, 'utf8');
      if (recheckStat.mtimeMs !== beforeStat.mtimeMs || recheckContent !== before) {
        throw makeConflictError(`${rel} was modified concurrently; refresh and try again`);
      }
      fs.renameSync(fallbackTmp, abs);
      fallbackTmp = null;
    }
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
    if (fallbackTmp) {
      try { fs.unlinkSync(fallbackTmp); } catch {}
    }
  }
  cache.delete(abs);
  return { file: rel, line: idx, text: updated, changed: true };
}
