// A small Markdown subset for short notes such as form cues: paragraphs, line
// breaks, **bold**, *italic*, `code`, bulleted and numbered lists, and
// http(s) links. It returns a tree, not HTML, so the web app renders it as
// React elements and raw HTML in the text only ever shows as text.

export type MdInline =
  | { type: 'text'; text: string }
  | { type: 'br' }
  | { type: 'strong'; children: MdInline[] }
  | { type: 'em'; children: MdInline[] }
  | { type: 'code'; text: string }
  | { type: 'link'; href: string; children: MdInline[] };

export type MdBlock =
  | { type: 'p'; children: MdInline[] }
  | { type: 'ul'; items: MdInline[][] }
  | { type: 'ol'; start: number; items: MdInline[][] };

const BULLET = /^\s*[-*+]\s+(\S.*)$/;
const NUMBERED = /^\s*(\d{1,9})[.)]\s+(\S.*)$/;

/** Parses the Markdown subset into blocks. Never throws. */
export function parseMarkdown(src: string): MdBlock[] {
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  const blocks: MdBlock[] = [];
  let para: string[] = [];
  // The open list: its kind, and each item's lines.
  // (Cast, so TypeScript doesn't narrow it to null: endList() changes it.)
  let list = null as { type: 'ul' | 'ol'; start: number; items: string[][] } | null;

  const endPara = () => {
    if (para.length) blocks.push({ type: 'p', children: parseLines(para) });
    para = [];
  };
  const endList = () => {
    if (list) {
      const items = list.items.map(parseLines);
      blocks.push(list.type === 'ul' ? { type: 'ul', items } : { type: 'ol', start: list.start, items });
    }
    list = null;
  };

  for (const line of lines) {
    if (!line.trim()) {
      endPara();
      endList();
      continue;
    }
    const bullet = BULLET.exec(line);
    const numbered = bullet ? null : NUMBERED.exec(line);
    if (bullet || numbered) {
      const type = bullet ? 'ul' : 'ol';
      endPara();
      if (list?.type !== type) {
        endList();
        list = { type, start: numbered ? Number(numbered[1]) : 1, items: [] };
      }
      list.items.push([(bullet ? bullet[1] : numbered![2])!]);
      continue;
    }
    // An indented line right after a list item carries on that item.
    if (list && /^\s/.test(line)) {
      list.items.at(-1)!.push(line);
      continue;
    }
    endList();
    para.push(line);
  }
  endPara();
  endList();
  return blocks;
}

/** Inline content of several lines, a line break between each. */
function parseLines(lines: string[]): MdInline[] {
  const out: MdInline[] = [];
  lines.forEach((l, i) => {
    if (i) out.push({ type: 'br' });
    out.push(...parseInline(l.trim()));
  });
  return out;
}

/** Only http and https links are made; anything else stays text. */
export function safeHref(raw: string): string | null {
  const s = raw.trim();
  if (!/^https?:\/\//i.test(s)) return null;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

const PUNCT = /[!-/:-@[-`{-~]/;
const SPACE = /\s/;
const WORD = /[\p{L}\p{N}]/u;

function parseInline(s: string, inLink = false): MdInline[] {
  const out: MdInline[] = [];
  let text = '';
  const push = (n: MdInline) => {
    if (text) out.push({ type: 'text', text });
    text = '';
    out.push(n);
  };

  let i = 0;
  while (i < s.length) {
    const c = s[i]!;

    if (c === '\\' && i + 1 < s.length && PUNCT.test(s[i + 1]!)) {
      text += s[i + 1];
      i += 2;
      continue;
    }

    if (c === '`') {
      const code = codeSpan(s, i);
      if (code) {
        push({ type: 'code', text: code.text });
        i = code.end;
      } else {
        const run = runLength(s, i);
        text += s.slice(i, i + run);
        i += run;
      }
      continue;
    }

    if (c === '*' || c === '_') {
      const run = runLength(s, i);
      const em = emphasis(s, i, run);
      if (em) {
        push({ type: em.width === 2 ? 'strong' : 'em', children: parseInline(s.slice(em.from, em.to), inLink) });
        i = em.end;
      } else {
        text += s.slice(i, i + run);
        i += run;
      }
      continue;
    }

    if (!inLink && c === '[') {
      const link = bracketLink(s, i);
      if (link) {
        push({ type: 'link', href: link.href, children: parseInline(link.label, true) });
        i = link.end;
        continue;
      }
    }

    if (!inLink && c === '<') {
      const m = /^<(https?:\/\/[^\s<>]+)>/i.exec(s.slice(i));
      const href = m && safeHref(m[1]!);
      if (m && href) {
        push({ type: 'link', href, children: [{ type: 'text', text: m[1]! }] });
        i += m[0].length;
        continue;
      }
    }

    if (!inLink && (c === 'h' || c === 'H') && (i === 0 || !WORD.test(s[i - 1]!))) {
      const url = bareUrl(s, i);
      if (url) {
        push({ type: 'link', href: url.href, children: [{ type: 'text', text: url.text }] });
        i += url.text.length;
        continue;
      }
    }

    text += c;
    i++;
  }
  if (text) out.push({ type: 'text', text });
  return out;
}

function runLength(s: string, i: number): number {
  let j = i;
  while (s[j] === s[i]) j++;
  return j - i;
}

/** A `code` span starting at i: its text and where it ends. */
function codeSpan(s: string, i: number): { text: string; end: number } | null {
  const run = runLength(s, i);
  const fence = '`'.repeat(run);
  let j = s.indexOf(fence, i + run);
  while (j !== -1 && runLength(s, j) !== run) j = s.indexOf(fence, j + runLength(s, j));
  if (j === -1) return null;
  let text = s.slice(i + run, j);
  if (text.length > 2 && text.startsWith(' ') && text.endsWith(' ') && text.trim()) text = text.slice(1, -1);
  return { text, end: j + run };
}

/**
 * Emphasis opened by the delimiter run at i: ** for bold, * for italic (or _).
 * Returns the content's range and where the closing delimiter ends.
 */
function emphasis(s: string, i: number, run: number): { width: 1 | 2; from: number; to: number; end: number } | null {
  const ch = s[i]!;
  const width: 1 | 2 = run >= 2 ? 2 : 1;
  // The opener is the start of the run; the rest of it belongs to the content, so ***a*** nests.
  const from = i + width;
  const after = s[from];
  if (after === undefined || SPACE.test(after)) return null;
  if (ch === '_' && i > 0 && WORD.test(s[i - 1]!)) return null; // snake_case stays as it is

  let j = from;
  while (j < s.length) {
    const c = s[j]!;
    if (c === '\\') { j += 2; continue; }
    if (c === '`') {
      const code = codeSpan(s, j);
      j = code ? code.end : j + runLength(s, j);
      continue;
    }
    if (c === ch) {
      const r = runLength(s, j);
      const before = s[j - 1]!;
      const next = s[j + r];
      const closes =
        j > from && !SPACE.test(before) &&
        (width === 2 ? r >= 2 : r !== 2) &&
        !(ch === '_' && next !== undefined && WORD.test(next));
      if (closes) {
        // In a run like *** the closer is its last delimiters, so `*a **b***` nests.
        const close = r > width ? j + r - width : j;
        return { width, from, to: close, end: close + width };
      }
      j += r;
      continue;
    }
    j++;
  }
  return null;
}

/** [label](http…) at i. Links to anything but http(s) aren't made. */
function bracketLink(s: string, i: number): { label: string; href: string; end: number } | null {
  let depth = 0;
  let j = i;
  for (; j < s.length; j++) {
    const c = s[j];
    if (c === '\\') { j++; continue; }
    if (c === '[') depth++;
    else if (c === ']' && --depth === 0) break;
  }
  if (j >= s.length || s[j + 1] !== '(') return null;
  const label = s.slice(i + 1, j);
  let k = j + 2;
  let parens = 0;
  for (; k < s.length; k++) {
    const c = s[k]!;
    if (SPACE.test(c)) return null;
    if (c === '(') parens++;
    else if (c === ')') {
      if (parens === 0) break;
      parens--;
    }
  }
  if (k >= s.length || !label.trim()) return null;
  const href = safeHref(s.slice(j + 2, k));
  return href ? { label, href, end: k + 1 } : null;
}

/** A bare http(s) address at i, without trailing punctuation that ends the sentence. */
function bareUrl(s: string, i: number): { text: string; href: string } | null {
  const m = /^https?:\/\/[^\s<>]+/i.exec(s.slice(i));
  if (!m) return null;
  let text = m[0];
  for (;;) {
    const last = text.at(-1)!;
    if (/[.,;:!?'"*_]/.test(last)) text = text.slice(0, -1);
    else if (last === ')' && (text.match(/\(/g)?.length ?? 0) < (text.match(/\)/g)?.length ?? 0)) text = text.slice(0, -1);
    else break;
  }
  const href = safeHref(text);
  return href && /^https?:\/\/\w/i.test(text) ? { text, href } : null;
}
