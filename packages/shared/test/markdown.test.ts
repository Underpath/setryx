import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMarkdown, safeHref, type MdBlock, type MdInline } from '../src/index.ts';

const t = (text: string): MdInline => ({ type: 'text', text });
const br: MdInline = { type: 'br' };
const p = (...children: MdInline[]): MdBlock => ({ type: 'p', children });
/** The inline content of a one-paragraph document. */
const inline = (src: string) => {
  const blocks = parseMarkdown(src);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]!.type, 'p');
  return (blocks[0] as Extract<MdBlock, { type: 'p' }>).children;
};
/** Every link in a document, wherever it is. */
function links(blocks: MdBlock[]): string[] {
  const out: string[] = [];
  const walk = (ns: MdInline[]) => ns.forEach((n) => {
    if (n.type === 'link') out.push(n.href);
    if ('children' in n) walk(n.children);
  });
  for (const b of blocks) (b.type === 'p' ? [b.children] : b.items).forEach(walk);
  return out;
}

test('plain-text cues keep their lines and paragraphs', () => {
  assert.deepEqual(parseMarkdown('Brace your core\nDrive through the heels'), [p(t('Brace your core'), br, t('Drive through the heels'))]);
  assert.deepEqual(parseMarkdown('One\n\n\nTwo\r\nThree'), [p(t('One')), p(t('Two'), br, t('Three'))]);
  assert.deepEqual(parseMarkdown(''), []);
  assert.deepEqual(parseMarkdown('  \n \n'), []);
  // Things that look a bit like Markdown but aren't stay as typed.
  assert.deepEqual(inline('Tempo 3-1-1-0, 2 * 10 reps, RIR 2'), [t('Tempo 3-1-1-0, 2 * 10 reps, RIR 2')]);
  assert.deepEqual(inline('# not a heading'), [t('# not a heading')]);
  assert.deepEqual(inline('snake_case_name stays'), [t('snake_case_name stays')]);
  assert.deepEqual(inline('a ** b ** c'), [t('a ** b ** c')]);
  assert.deepEqual(inline('unclosed *star and `tick'), [t('unclosed *star and `tick')]);
});

test('bold, italic and code', () => {
  assert.deepEqual(inline('Keep **elbows in** and *slow*'), [
    t('Keep '), { type: 'strong', children: [t('elbows in')] }, t(' and '), { type: 'em', children: [t('slow')] },
  ]);
  assert.deepEqual(inline('__bold__ _it_'), [{ type: 'strong', children: [t('bold')] }, t(' '), { type: 'em', children: [t('it')] }]);
  assert.deepEqual(inline('*a **b***'), [{ type: 'em', children: [t('a '), { type: 'strong', children: [t('b')] }] }]);
  assert.deepEqual(inline('***both***'), [{ type: 'strong', children: [{ type: 'em', children: [t('both')] }] }]);
  assert.deepEqual(inline('Use `3-1-1-0` tempo'), [t('Use '), { type: 'code', text: '3-1-1-0' }, t(' tempo')]);
  assert.deepEqual(inline('`` a`b ``'), [{ type: 'code', text: 'a`b' }]);
  assert.deepEqual(inline('`**not bold**`'), [{ type: 'code', text: '**not bold**' }]);
  assert.deepEqual(inline('\\*not italic\\*'), [t('*not italic*')]);
});

test('bulleted and numbered lists', () => {
  assert.deepEqual(parseMarkdown('Setup:\n- feet flat\n* chest **up**\n+ breathe'), [
    p(t('Setup:')),
    { type: 'ul', items: [[t('feet flat')], [t('chest '), { type: 'strong', children: [t('up')] }], [t('breathe')]] },
  ]);
  assert.deepEqual(parseMarkdown('3. brace\n4) lower\n   slowly\nThen rest'), [
    { type: 'ol', start: 3, items: [[t('brace')], [t('lower'), br, t('slowly')]] },
    p(t('Then rest')),
  ]);
  // A change of list kind starts a new list; a blank line ends one.
  assert.deepEqual(parseMarkdown('- a\n1. b\n\n- c').map((b) => b.type), ['ul', 'ol', 'ul']);
  // *italic* at the start of a line isn't a bullet.
  assert.deepEqual(parseMarkdown('*slow* down'), [p({ type: 'em', children: [t('slow')] }, t(' down'))]);
});

test('links: http and https only', () => {
  assert.deepEqual(inline('[Video](https://example.com/squat?t=1) here'), [
    { type: 'link', href: 'https://example.com/squat?t=1', children: [t('Video')] }, t(' here'),
  ]);
  assert.deepEqual(inline('See https://example.com/a_(b). Then'), [
    t('See '), { type: 'link', href: 'https://example.com/a_(b)', children: [t('https://example.com/a_(b)')] }, t('. Then'),
  ]);
  assert.deepEqual(inline('<http://example.com>'), [{ type: 'link', href: 'http://example.com/', children: [t('http://example.com')] }]);
  assert.deepEqual(links(parseMarkdown('[**bold** link](https://e.com)')), ['https://e.com/']);
  // No links inside link text.
  assert.deepEqual(links(parseMarkdown('[see https://a.com](https://b.com)')), ['https://b.com/']);
});

test('javascript: and other unsafe links stay text', () => {
  for (const src of [
    '[x](javascript:alert(1))',
    '[x](JavaScript:alert(1))',
    '[x]( javascript:alert(1))',
    '[x](java\tscript:alert(1))',
    '[x](data:text/html,<script>alert(1)</script>)',
    '[x](vbscript:msgbox)',
    '[x](//evil.com)',
    '[x](/relative)',
    '[x](mailto:a@b.c)',
    '<javascript:alert(1)>',
    'javascript:alert(1)',
    '[x](https:alert(1))',
  ]) {
    const blocks = parseMarkdown(src);
    assert.deepEqual(links(blocks), [], src);
  }
  assert.deepEqual(inline('[x](javascript:alert(1))'), [t('[x](javascript:alert(1))')]);
  assert.equal(safeHref('javascript:alert(1)'), null);
  assert.equal(safeHref(' https://ok.com '), 'https://ok.com/');
  assert.equal(safeHref('https://'), null);
});

test('raw HTML is plain text', () => {
  assert.deepEqual(inline('<script>alert(1)</script>'), [t('<script>alert(1)</script>')]);
  assert.deepEqual(inline('<img src=x onerror=alert(1)> **hi**'), [t('<img src=x onerror=alert(1)> '), { type: 'strong', children: [t('hi')] }]);
  assert.deepEqual(inline('<a href="javascript:alert(1)">x</a>'), [t('<a href="javascript:alert(1)">x</a>')]);
  // Nothing in the tree carries markup: text is text, and only checked hrefs are kept.
  const tree = JSON.stringify(parseMarkdown('- <b>x</b>\n\n[<i>y</i>](https://e.com/"onmouseover="alert(1))'));
  assert.match(tree, /"text":"<b>x<\/b>"/);
  assert.deepEqual(links(parseMarkdown('[y](https://e.com/"onmouseover="alert(1))')), ['https://e.com/%22onmouseover=%22alert(1)']);
});

test('never throws on odd input', () => {
  for (const src of ['*', '**', '***', '_', '`', '[', '[]()', '[](https://a.com)', '\\', 'a\\', '**a*', '*a**', '[a](', '1.', '- ', '-', '__a_', '((((', 'x'.repeat(2000)]) {
    assert.doesNotThrow(() => parseMarkdown(src), src);
  }
  assert.deepEqual(parseMarkdown('- '), [p(t('-'))]);
});
