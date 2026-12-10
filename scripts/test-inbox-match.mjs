// Unit tests for inbox task matching (findRefs / normalizeTaskText) against a scratch vault.
//   node scripts/test-inbox-match.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'hm-match-'));
const vault = path.join(root, 'vault');
const cronDir = path.join(root, 'cron');
fs.mkdirSync(path.join(vault, 'daily-notes'), { recursive: true });
fs.mkdirSync(cronDir, { recursive: true });

process.env.HERMES_VAULT = vault;
process.env.HERMES_CRON_DIR = cronDir;

const { findRefs, normalizeTaskText } = await import('../server/inbox.mjs');

const date = '2026-12-09';
const dailyPath = path.join(vault, 'daily-notes', `${date}.md`);
fs.writeFileSync(
  dailyPath,
  [
    '## Today',
    '- [ ] Call Mom',
    '- [ ] Pay rent — [[Finance]]',
    '- [ ] Send Q3 update to Jane',
    '- [ ] Review quarterly roadmap draft with engineering leadership',
    '- [ ] Prepare board deck for Series B investors',
    '',
  ].join('\n'),
);

let fail = 0;
const check = (name, cond, detail = '') => {
  if (!cond) fail++;
  console.log(cond ? 'PASS' : 'FAIL', name, cond ? '' : detail);
};

// 1. Short exact match (<3 tokens) after normalization
const callMomRefs = findRefs('**Call Mom**', date, date);
check('short task exact match ("**Call Mom**")', callMomRefs.length === 1 && callMomRefs[0].line === 1, JSON.stringify(callMomRefs));

const payRentRefs = findRefs('(Tim) Pay rent', date, date);
check('short task exact match stripping (Name) prefix & trailing — [[...]]', payRentRefs.length === 1 && payRentRefs[0].line === 2, JSON.stringify(payRentRefs));

check('normalizeTaskText strips prefix, wikilinks, markdown', normalizeTaskText('(Alice) **Pay rent** — [[Finance]]') === 'pay rent');

// 2. Distinguishing token conflict ("John" vs "Jane") must be rejected
const johnRefs = findRefs('Send Q3 update to John', date, date);
check('John vs Jane conflict rejected', johnRefs.length === 0, JSON.stringify(johnRefs));

// Same person matches
const janeRefs = findRefs('Send Q3 update to Jane', date, date);
check('same person (Jane) matches', janeRefs.length === 1 && janeRefs[0].line === 3, JSON.stringify(janeRefs));

// Number conflict ("Q4" vs "Q3") rejected
const q4Refs = findRefs('Send Q4 update to Jane', date, date);
check('number conflict (Q4 vs Q3) rejected', q4Refs.length === 0, JSON.stringify(q4Refs));

// 3. Normal fuzzy match accepted
const roadmapRefs = findRefs('Review the quarterly roadmap draft with engineering', date, date);
check('normal fuzzy match accepted', roadmapRefs.length === 1 && roadmapRefs[0].line === 4, JSON.stringify(roadmapRefs));

// 4. Unrelated task does not match
const unrelatedRefs = findRefs('Buy milk and eggs from grocery store', date, date);
check('unrelated task rejected', unrelatedRefs.length === 0, JSON.stringify(unrelatedRefs));

// 5. Meeting-note resolution for "— <meeting title>" suffixes
const { resolveMeetingNote } = await import('../server/inbox.mjs');
fs.mkdirSync(path.join(vault, '60-meetings'), { recursive: true });
for (const n of ['2026-12-09 - Grayson Zulauf - Heron', '2026-12-08 - Weekly Sync', '2026-12-09 - Weekly Sync', '2026-12-01 - Dup', '2026-12-02 - Dup']) {
  fs.writeFileSync(path.join(vault, '60-meetings', `${n}.md`), '# x\n');
}
let mt = resolveMeetingNote('(Thomas) Send blurb — Grayson Zulauf - Heron', '', date);
check('meeting: unique title resolves', mt?.target === '60-meetings/2026-12-09 - Grayson Zulauf - Heron', JSON.stringify(mt));
mt = resolveMeetingNote('Prep — Weekly Sync', '', '2026-12-08');
check('meeting: same-day file wins among duplicates', mt?.target === '60-meetings/2026-12-08 - Weekly Sync', JSON.stringify(mt));
mt = resolveMeetingNote('Prep — Dup', '', date);
check('meeting: ambiguous title (no same-day) → null', mt === null, JSON.stringify(mt));
mt = resolveMeetingNote('Send blurb — Nonexistent Meeting', '', date);
check('meeting: unknown title → null', mt === null, JSON.stringify(mt));
mt = resolveMeetingNote('Send blurb — Grayson Zulauf - Heron', '- [ ] Send blurb — [[2026-12-09 - Grayson Zulauf - Heron]]', date);
check('meeting: prefers wikilink already on the daily-note line', mt?.target === '2026-12-09 - Grayson Zulauf - Heron', JSON.stringify(mt));

fs.rmSync(root, { recursive: true, force: true });
console.log(fail ? `${fail} failed` : 'all passed');
process.exit(fail ? 1 : 0);
