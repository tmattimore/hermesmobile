// Tests setDailyCheckbox against a scratch vault (never the real one).
//   node scripts/test-inbox-write.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const vault = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'hm-vault-'));
process.env.HERMES_VAULT = vault;
const { setDailyCheckbox } = await import('../server/inbox.mjs');

fs.mkdirSync(path.join(vault, 'daily-notes'));
const rel = 'daily-notes/2026-12-09.md';
const abs = path.join(vault, rel);
const original = [
  '---', 'date: x', '---', '## To Do',
  '- [ ] Alpha task one',
  '- [x] Beta task done',
  '1. [ ] numbered top three',
  '- [ ] Alpha task one', // duplicate on purpose
  '- plain bullet',
  '',
].join('\n');
fs.writeFileSync(abs, original);

let fail = 0;
const check = (name, cond) => { console.log(cond ? 'PASS' : 'FAIL', name); if (!cond) fail++; };
const lines = () => fs.readFileSync(abs, 'utf8').split('\n');

// 1. check a line at its expected index; nothing else changes
let r = setDailyCheckbox({ file: rel, line: 4, text: '- [ ] Alpha task one' }, true);
let l = lines();
check('flip line 4 to [x]', l[4] === '- [x] Alpha task one' && r.changed);
check('other lines untouched', l.filter((_, i) => i !== 4).join('\n') === original.split('\n').filter((_, i) => i !== 4).join('\n'));

// 2. idempotent
r = setDailyCheckbox({ file: rel, line: 4, text: '- [x] Alpha task one' }, true);
check('no-op when already checked', !r.changed);

// 3. numbered list item, uncheck a checked item
setDailyCheckbox({ file: rel, line: 6, text: '1. [ ] numbered top three' }, true);
setDailyCheckbox({ file: rel, line: 5, text: '- [x] Beta task done' }, false);
l = lines();
check('numbered item checked', l[6] === '1. [x] numbered top three');
check('beta unchecked', l[5] === '- [ ] Beta task done');

// 4. line moved (a line inserted above) → found by unique text
fs.writeFileSync(abs, ['NEW LINE', ...lines()].join('\n'));
r = setDailyCheckbox({ file: rel, line: 5, text: '- [ ] Beta task done' }, true);
check('relocated by unique text', lines()[6] === '- [x] Beta task done' && r.line === 6);

// 5. ambiguous duplicate after a shift → refuse rather than guess
fs.writeFileSync(abs, ['- [ ] Alpha task one', ...lines()].join('\n'));
let threw = false;
try { setDailyCheckbox({ file: rel, line: 0, text: '- [ ] Alpha task one' }, true); } catch { threw = true; }
// line 0 matches exactly, so this one is allowed; now target a stale index with duplicate text
check('exact index match allowed', !threw && lines()[0] === '- [x] Alpha task one');
threw = false;
fs.writeFileSync(abs, ['- [ ] Dup item', 'x', '- [ ] Dup item', ''].join('\n'));
const before = fs.readFileSync(abs, 'utf8');
try { setDailyCheckbox({ file: rel, line: 1, text: '- [ ] Dup item' }, true); } catch { threw = true; }
check('ambiguous duplicate at stale index refused, file unchanged', threw && fs.readFileSync(abs, 'utf8') === before);
fs.writeFileSync(abs, original);

// 6. non-checkbox line refused
threw = false;
const plainIdx = lines().indexOf('- plain bullet');
try { setDailyCheckbox({ file: rel, line: plainIdx, text: '- plain bullet' }, true); } catch { threw = true; }
check('plain bullet refused', threw);

// 7. path traversal / other folders refused
for (const bad of ['../secret.md', 'daily-journal/2026-12-09.md', 'daily-notes/../x.md', '/etc/passwd']) {
  threw = false;
  try { setDailyCheckbox({ file: bad, line: 0, text: '' }, true); } catch { threw = true; }
  check(`refuse path ${bad}`, threw);
}

// 8. file mode preserved
fs.chmodSync(abs, 0o640);
setDailyCheckbox({ file: rel, line: 4, text: '- [ ] Alpha task one' }, true);
check('mode preserved', (fs.statSync(abs).mode & 0o777) === 0o640);
check('no temp files left', fs.readdirSync(path.join(vault, 'daily-notes')).length === 1);

// 9. concurrent edit between read and write → throws 409, keeps concurrent edit, leaves no temp files in vault
fs.writeFileSync(abs, original);
const concurrentEdit = original + '- [ ] Added concurrently in Obsidian\n';
threw = false;
let errCode = null;
try {
  setDailyCheckbox(
    { file: rel, line: 4, text: '- [ ] Alpha task one' },
    true,
    {
      _beforeCommit: () => {
        fs.writeFileSync(abs, concurrentEdit);
      },
    },
  );
} catch (e) {
  threw = true;
  errCode = e?.statusCode || e?.code;
}
check('concurrent edit aborts with conflict', threw && (errCode === 409 || errCode === 'CONFLICT'));
check('concurrent edit preserved (never rolled back to stale before)', fs.readFileSync(abs, 'utf8') === concurrentEdit);
check('no temp files left in vault dir after conflict', fs.readdirSync(path.join(vault, 'daily-notes')).length === 1);

fs.rmSync(vault, { recursive: true, force: true });
console.log(fail ? `${fail} failed` : 'all passed');
process.exit(fail ? 1 : 0);
