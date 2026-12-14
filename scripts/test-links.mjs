// Extracts escapeHtml + renderMarkdown from public/app.js and checks link rendering.
// node scripts/test-links.mjs
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const grab = (name) => {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`missing ${name}`);
  let depth = 0, i = src.indexOf('{', start);
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) break;
  }
  return src.slice(start, i + 1);
};
const block = (startMarker, endMarker) => {
  const a = src.indexOf(startMarker);
  const b = src.indexOf(endMarker, a);
  if (a < 0 || b < 0) throw new Error(`missing block ${startMarker}`);
  return src.slice(a, b);
};
// Obsidian helpers live between the escapeHtml and renderMarkdown definitions.
const obsidianHelpers = block('// ── Obsidian deep links', 'function renderMarkdown(')
  .replace(/localStorage\.getItem\('hm_obsidian_vault'\)/, 'null')
  .replace(/localStorage\.setItem\([^)]*\);/, '');
const renderMarkdown = new Function(`${grab('escapeHtml')}\n${obsidianHelpers}\n${grab('renderMarkdown')}\nreturn renderMarkdown;`)();

const anchors = (html) => [...html.matchAll(/<a\b[^>]*?\bhref="([^"]*)"[^>]*>(.*?)<\/a>/g)].map((m) => [m[1], m[2]]);
const cases = [
  ['[Apple](https://developer.apple.com/register) for details.', [['https://developer.apple.com/register', 'Apple']]],
  ['Bare: https://hermes-agent.nousresearch.com/mobile and more', [['https://hermes-agent.nousresearch.com/mobile', 'https://hermes-agent.nousresearch.com/mobile']]],
  ['Go to www.example.com.', [['https://www.example.com', 'www.example.com']]],
  ['Query: https://example.com/a_b_c?x=1&y=2.', [['https://example.com/a_b_c?x=1&amp;y=2', 'https://example.com/a_b_c?x=1&amp;y=2']]],
  ['Angle <https://example.com/angle>', [['https://example.com/angle', 'https://example.com/angle']]],
  ['**Bold: https://example.com/bold**', [['https://example.com/bold', 'https://example.com/bold']]],
  ['In parens (https://example.com/paren).', [['https://example.com/paren', 'https://example.com/paren']]],
  ['Wiki https://en.wikipedia.org/wiki/Foo_(bar) ok', [['https://en.wikipedia.org/wiki/Foo_(bar)', 'https://en.wikipedia.org/wiki/Foo_(bar)']]],
  ['Code `https://example.com/code`', [['https://example.com/code', '<code>https://example.com/code</code>']]],
  ['- list https://example.com/list', [['https://example.com/list', 'https://example.com/list']]],
  ['| A | B |\n|---|---|\n| [t](https://example.com/t) | https://example.com/cell |', [['https://example.com/t', 't'], ['https://example.com/cell', 'https://example.com/cell']]],
  ['```\nhttps://example.com/in-fence\n```', []],
  ['No links: javascript:alert(1) and ftp://x', []],
  ['[evil](javascript:alert(1))', []],
  ['"https://example.com/quoted"', [['https://example.com/quoted', 'https://example.com/quoted']]],
  // Obsidian
  ['See [[2026-12-09 - Grayson Zulauf - Heron]] for notes', [['obsidian://open?vault=tmattimore&amp;file=2026-12-09%20-%20Grayson%20Zulauf%20-%20Heron', '2026-12-09 - Grayson Zulauf - Heron']]],
  ['Plan: [[20-areas/Planning/2026-W50|2026-W50]]', [['obsidian://open?vault=tmattimore&amp;file=20-areas%2FPlanning%2F2026-W50', '2026-W50']]],
  ['Goals [[20-areas/Planning/2026-W50#🎯 Top 3 Weekly Goals]]', [['obsidian://open?vault=tmattimore&amp;file=20-areas%2FPlanning%2F2026-W50%23%F0%9F%8E%AF%20Top%203%20Weekly%20Goals', '2026-W50']]],
  ['Q&A [[Notes & Ideas]]', [['obsidian://open?vault=tmattimore&amp;file=Notes%20%26%20Ideas', 'Notes &amp; Ideas']]],
  ['Updated: obsidian://open?vault=tmattimore&file=20-areas%2FJob%20Search%2FMarket%20%26%20Interview%20Signal%20Log', [['obsidian://open?vault=tmattimore&amp;file=20-areas%2FJob%20Search%2FMarket%20%26%20Interview%20Signal%20Log', '📝 Market &amp; Interview Signal Log']]],
  ['`[[not a link in code]]`', []],
  ['[[evil"><script>x</script>]]', [['obsidian://open?vault=tmattimore&amp;file=evil%22%3E%3Cscript%3Ex%3C%2Fscript%3E', 'script&gt;']]],
  ['[**bold**](https://example.com/bold-label)', [['https://example.com/bold-label', '<strong>bold</strong>']]],
  ['See [Foo](https://en.wikipedia.org/wiki/Foo_(bar)) for info', [['https://en.wikipedia.org/wiki/Foo_(bar)', 'Foo']]],
  ['Email mailto:boss@example.com or [call](tel:+15551234567)', [['mailto:boss@example.com', 'mailto:boss@example.com'], ['tel:+15551234567', 'call']]],
];

let fail = 0;
for (const [md, want] of cases) {
  const got = anchors(renderMarkdown(md));
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) fail++;
  console.log(ok ? 'PASS' : 'FAIL', JSON.stringify(md).slice(0, 60), ok ? '' : `\n   got  ${JSON.stringify(got)}\n   want ${JSON.stringify(want)}`);
}

// Table rendering checks: no-outer-pipe tables, single-dash separator, alignment, inline code with | in a cell
const check = (name, cond, detail = '') => {
  if (!cond) fail++;
  console.log(cond ? 'PASS' : 'FAIL', name, cond ? '' : detail);
};

const noOuterHtml = renderMarkdown('Col A | Col B | Col C\n- | :-: | -:\nleft | mid | right');
check(
  'no-outer-pipe table + single-dash sep + alignment',
  noOuterHtml.includes('<table>') &&
    noOuterHtml.includes('<th>Col A</th>') &&
    noOuterHtml.includes('<th style="text-align:center">Col B</th>') &&
    noOuterHtml.includes('<th style="text-align:right">Col C</th>') &&
    noOuterHtml.includes('<td style="text-align:center">mid</td>') &&
    noOuterHtml.includes('<td style="text-align:right">right</td>'),
  noOuterHtml,
);

const pipeInCodeHtml = renderMarkdown('| Expr | Result |\n| --- | --- |\n| `a | b` | **ok** |');
check(
  'inline code with | in table cell stays inside one <td>',
  pipeInCodeHtml.includes('<td><code>a | b</code></td><td><strong>ok</strong></td>'),
  pipeInCodeHtml,
);

const olHtml = renderMarkdown('1. **One.** a\n\n2. **Two.** b\n3. three\n\n10. **Ten.** c').replace(/\n/g, '');
check(
  'numbered items split by blank lines keep their numbers',
  olHtml.includes('<ol><li><strong>One.</strong> a</li></ol>') &&
    olHtml.includes('<ol start="2"><li><strong>Two.</strong> b</li><li>three</li></ol>') &&
    olHtml.includes('<ol start="10"><li><strong>Ten.</strong> c</li></ol>'),
  olHtml,
);

console.log(fail ? `${fail} failed` : 'all passed');
process.exit(fail ? 1 : 0);
