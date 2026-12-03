import { useMemo, type ReactNode } from 'react';
import { parseMarkdown, type MdBlock, type MdInline } from '@setryx/shared';

/**
 * Short notes (form cues) written in a small Markdown subset. Rendered as React
 * elements, so any HTML in the text shows as text; links are http(s) only and
 * open in a new tab.
 */
export function Markdown({ text, className }: { text: string; className?: string }) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  return <div className={`md${className ? ` ${className}` : ''}`}>{blocks.map(block)}</div>;
}

function block(b: MdBlock, key: number): ReactNode {
  switch (b.type) {
    case 'p':
      return <p key={key}>{inlines(b.children)}</p>;
    case 'ul':
      return <ul key={key}>{b.items.map((it, i) => <li key={i}>{inlines(it)}</li>)}</ul>;
    case 'ol':
      return <ol key={key} start={b.start === 1 ? undefined : b.start}>{b.items.map((it, i) => <li key={i}>{inlines(it)}</li>)}</ol>;
  }
}

function inlines(ns: MdInline[]): ReactNode[] {
  return ns.map(inline);
}

function inline(n: MdInline, key: number): ReactNode {
  switch (n.type) {
    case 'text':
      return n.text;
    case 'br':
      return <br key={key} />;
    case 'strong':
      return <strong key={key}>{inlines(n.children)}</strong>;
    case 'em':
      return <em key={key}>{inlines(n.children)}</em>;
    case 'code':
      return <code key={key}>{n.text}</code>;
    case 'link':
      return <a key={key} href={n.href} target="_blank" rel="noopener noreferrer nofollow">{inlines(n.children)}</a>;
  }
}
