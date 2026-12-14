// Extracts inboxReplyActions from public/app.js and checks it against real cron lines.
// node scripts/test-reply-actions.mjs
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const start = src.indexOf('function inboxReplyActions(');
let depth = 0, i = src.indexOf('{', start);
for (; i < src.length; i++) {
  if (src[i] === '{') depth++;
  else if (src[i] === '}' && --depth === 0) break;
}
const inboxReplyActions = new Function(`${src.slice(start, i + 1)}\nreturn inboxReplyActions;`)();

const xBody = [
  '**X Signal — Morning Mon 14**', '', "**What's blowing up**", '1. **DeepSeek Flash.** text', '', '**By topic**',
  '2. **Ask for 10x.** text', '3. **401(k) blackout.** text', '', '**Coming up**', '4. **Fed day.** text', '',
  'Reply "more on 2, 5" for threads + top replies.', '<!-- xsignal-map: 1=C3,2=C7 -->',
].join('\n');

const sum = (a) => (a ? (a.pick ? `pick[${a.pick.numbers.join(',')}] "${a.pick.prefix}"` : a.buttons.map((b) => `${b.fill ? 'fill' : 'send'}:${b.label}=>${b.text}`).join(' | ')) : null);
const cases = [
  // [line, body, expected summary]
  ['Reply "more on 2, 5" for threads + top replies.', xBody, 'pick[1,2,3,4] "more on"'],
  ['Reply 2 for more.', xBody, 'pick[1,2,3,4] ""'],
  ['Reply here to add, drop, reword, or check items. I will update today\'s daily note section `## Meeting action items` to match.', '', 'fill:Add=>Add:  | fill:Drop=>Drop:  | fill:Reword=>Reword:  | fill:Check=>Check: '],
  ['- Two link-fix candidates: Amplitude and Thinking Machines both point at dead Greenhouse boards — say the word and I\'ll repoint them.', '', 'send:Yes — repoint them=>Yes, go ahead and repoint them.'],
  ['Amplitude and TML rows carry dead links — say "fix the links" and I\'ll swap them to the working Ashby URLs.', '', 'send:Fix the links=>fix the links'],
  ['Tomorrow\'s watch will auto-add it; say "add it" if you want it now.', '', 'send:Add it=>add it'],
  ['Want future runs to treat cron-closed rows as neutral signal? Say the word and I\'ll bake it into the job.', '', 'send:Yes — bake it into the job=>Yes, go ahead and bake it into the job.'],
  ['Coverage note: JPMorgan has no machine-readable public board — say the word if you want them checked by hand.', '', /^send:Yes, do it=>Yes, go ahead: /],
  ['Reply yes or no.', '', 'send:Yes=>Yes | send:No=>No'],
  ['Reply Y/N to confirm.', '', 'send:Yes=>Yes | send:No=>No'],
  ['Reply "A" or "B" to choose.', '', 'send:A=>A | send:B=>B'],
  // Not addressed to Hermes → no buttons
  ['3. **Gigs — reply yes to Dennis: Wed Dec 16, 2p at the SF office.** Overnight email is hanging.', xBody, null],
  ['Reply to Thibaut (Gigs) this morning on co-founder Dennis\'s Head of Ops call.', '', null],
  ['• Hadrian — reply to Alex Han\'s still-unanswered Dec 4 sync request.', '', null],
  ['• Thibaut (Gigs): reply on Dennis\'s Thu noon call (hard 12:25 stop before Emma/Sela, or counter Fri/Mon)', '', null],
  ['• Mariana — Juan nudged yesterday for Wed/Thu SF; awaiting reply', '', null],
  ['Juan still owes his Dec 10 reply (tracker nudges Dec 17).', '', null],
  ['- Miller (Intersection): send your cell number (asked Dec 9).', '', null],
  ['Today\'s one thing: run your 9am Sela Fermi practice, then reply to Juan (Mariana) and send Alex Han\'s Hadrian resume.', xBody, null],
  ['Reply 2 times to Dennis before Friday.', xBody, null],
  ['Needs review: 12 carried (PI — still almost certainly dead, say the word and I\'ll close it, plus 4 no-link rows).', '', 'send:Yes — close it=>Yes, go ahead and close it.'],
];

let fail = 0;
for (const [line, body, want] of cases) {
  const got = sum(inboxReplyActions(line, body));
  const ok = want instanceof RegExp ? want.test(got || '') : got === want;
  if (!ok) fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${JSON.stringify(line.slice(0, 60))}${ok ? '' : `\n     got:  ${got}\n     want: ${want}`}`);
}
console.log(fail ? `${fail} failed` : 'all passed');
process.exit(fail ? 1 : 0);
