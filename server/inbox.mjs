// Inbox: everything Hermes sent you on Signal (cron deliveries), with checkboxes wired to the
// real daily-note lines they came from. Checking a box here flips `- [ ]` ↔ `- [x]` on that line.
//
// Source of truth for messages: ~/.hermes/cron/output/<job_id>/<YYYY-MM-DD_HH-MM-SS>.md for jobs
// whose `deliver` targets Signal. Nothing is copied or cached to disk; read/done flags live in
// mobile-state.json under `inbox`.

import fs from 'node:fs';
import path from 'node:path';

const HOME = process.env.HOME || '';
const CRON_DIR = process.env.HERMES_CRON_DIR || path.join(HOME, '.hermes', 'cron');
const VAULT = process.env.HERMES_VAULT || path.join(HOME, 'Obsidian', 'tmattimore');
const DAILY_REL = 'daily-notes';
const LOOKBACK_DAYS = Number(process.env.HERMES_INBOX_DAYS || 14);
const MAX_ITEMS = 80;
const FILE_RE = /^(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})\.md$/;
const DAILY_FILE_RE = /^daily-notes\/\d{4}-\d{2}-\d{2}\.md$/;
const TASK_RE = /^(\s*)(?:[-*+]|\d+[.)])\s+\[( |x|X)\]\s+(.*)$/;
const LIST_RE = /^(\s*)(?:[-*+•]|\d+[.)])\s+(?!\[[ xX]\])(.+)$/;

// ── helpers ───────────────────────────────────────────────────────────
const cache = new Map(); // abs path -> { mtimeMs, value }
function readCached(abs, parse) {
  let st;
  try { st = fs.statSync(abs); } catch { return null; }
  const hit = cache.get(abs);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit.value;
  const value = parse(fs.readFileSync(abs, 'utf8'));
  cache.set(abs, { mtimeMs: st.mtimeMs, value });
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

function signalJobs() {
  const raw = readCached(path.join(CRON_DIR, 'jobs.json'), (t) => JSON.parse(t));
  const list = Array.isArray(raw) ? raw : raw?.jobs || [];
  const out = new Map();
  for (const j of list) {
    if (!j?.id) continue;
    if (!JSON.stringify(j.deliver ?? '').toLowerCase().includes('signal')) continue;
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
function tokens(s) {
  const clean = String(s)
    .replace(/<!--.*?-->/g, ' ')
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]+)\]\]/g, ' $1 ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, ' $1 ')
    .toLowerCase();
  return new Set(clean.split(/[^a-z0-9]+/).filter((t) => t.length > 1 && !STOP.has(t)));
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
    if (m && m[3].trim()) tasks.push({ idx, line, checked: m[2] !== ' ', toks: tokens(m[3]) });
  });
  return { tasks };
}

function dailyNote(date) {
  const rel = `${DAILY_REL}/${date}.md`;
  const parsed = readCached(path.join(VAULT, rel), parseDaily);
  return parsed ? { rel, ...parsed } : null;
}

/** Best matching checkbox line in each daily note from the message's date through today. */
function findRefs(text, fromDate, today) {
  const want = tokens(text);
  if (want.size < 3) return [];
  const refs = [];
  for (let d = fromDate; d <= today; d = addDays(d, 1)) {
    const note = dailyNote(d);
    if (!note) continue;
    let best = null;
    let second = 0;
    for (const t of note.tasks) {
      const { score, shared } = dice(want, t.toks);
      if (shared < 3) continue;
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
    if (refs.length) {
      // Live state = the most recent daily note that carries this line (rollover moves it forward).
      tasks.push({ line: i, kind: t ? 'checkbox' : 'list', source: 'vault', checked: refs[refs.length - 1].checked, refs });
    } else if (t) {
      const key = `${id}#${i}`;
      tasks.push({ line: i, kind: 'checkbox', source: 'local', checked: key in local ? !!local[key] : t[2] !== ' ', refs: [] });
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

/**
 * Flip one checkbox line in a daily note. Verifies the line is still what the client saw (or
 * finds it uniquely if lines shifted), changes only the `[ ]`/`[x]` marker, writes atomically,
 * and re-reads to confirm nothing else moved.
 */
export function setDailyCheckbox(ref, checked) {
  const rel = String(ref?.file || '');
  if (!DAILY_FILE_RE.test(rel)) throw new Error('Only daily-notes/YYYY-MM-DD.md can be edited');
  const abs = path.join(VAULT, rel);
  if (!abs.startsWith(path.join(VAULT, DAILY_REL) + path.sep)) throw new Error('Bad path');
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
    else throw new Error(`Line changed in ${rel}; refresh and try again`);
  }
  const m = lines[idx].match(TASK_RE);
  if (!m) throw new Error('Not a checkbox line');
  const updated = lines[idx].replace(/\[( |x|X)\]/, checked ? '[x]' : '[ ]');
  if (updated === lines[idx]) return { file: rel, line: idx, text: updated, changed: false };
  lines[idx] = updated;
  const after = lines.join('\n');
  const mode = fs.statSync(abs).mode & 0o777;
  const tmp = `${abs}.hm-tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, after, { mode });
  fs.renameSync(tmp, abs);
  const disk = fs.readFileSync(abs, 'utf8').split('\n');
  const ok = disk.length === lines.length && disk.every((l, i) => (i === idx ? l === updated : l === before.split('\n')[i]));
  if (!ok) {
    fs.writeFileSync(abs, before, { mode });
    throw new Error(`Write verification failed for ${rel}; restored`);
  }
  cache.delete(abs);
  return { file: rel, line: idx, text: updated, changed: true };
}
