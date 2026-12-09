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
const renderMarkdown = new Function(`${grab('escapeHtml')}\n${grab('renderMarkdown')}\nreturn renderMarkdown;`)();

const anchors = (html) => [...html.matchAll(/<a href="([^"]*)"[^>]*>(.*?)<\/a>/g)].map((m) => [m[1], m[2]]);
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
];

let fail = 0;
for (const [md, want] of cases) {
  const got = anchors(renderMarkdown(md));
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) fail++;
  console.log(ok ? 'PASS' : 'FAIL', JSON.stringify(md).slice(0, 60), ok ? '' : `\n   got  ${JSON.stringify(got)}\n   want ${JSON.stringify(want)}`);
}
console.log(fail ? `${fail} failed` : 'all passed');
process.exit(fail ? 1 : 0);
