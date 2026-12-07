import { decodeEntities, htmlToText } from '../lib/util.ts';

export interface FeedItem {
  title: string;
  link: string;
  description: string;
  published: string | null; // ISO
  guid: string;
  author: string;
}

function tag(block: string, name: string): string {
  const re = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, 'i');
  const m = block.match(re);
  if (!m) return '';
  let v = m[1].trim();
  const cdata = v.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
  if (cdata) v = cdata[1];
  return v;
}

function attr(block: string, tagName: string, attrName: string, filter?: (tagText: string) => boolean): string {
  const re = new RegExp(`<${tagName}\\b[^>]*>`, 'gi');
  for (const m of block.matchAll(re)) {
    if (filter && !filter(m[0])) continue;
    const a = m[0].match(new RegExp(`${attrName}\\s*=\\s*"([^"]*)"|${attrName}\\s*=\\s*'([^']*)'`, 'i'));
    if (a) return decodeEntities(a[1] ?? a[2] ?? '');
  }
  return '';
}

function toIso(s: string): string | null {
  if (!s) return null;
  const t = Date.parse(s.trim());
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** Parse RSS 2.0, RSS 1.0 (RDF) or Atom. Never executes or follows anything. */
export function parseFeed(xml: string, maxItems = 50): FeedItem[] {
  const text = xml.slice(0, 2_000_000);
  const items: FeedItem[] = [];
  const isAtom = /<feed[\s>]/i.test(text) && /<entry[\s>]/i.test(text);
  const blockRe = isAtom ? /<entry\b[\s\S]*?<\/entry>/gi : /<item\b[\s\S]*?<\/item>/gi;
  for (const m of text.matchAll(blockRe)) {
    const b = m[0];
    let link = '';
    if (isAtom) {
      link = attr(b, 'link', 'href', (t) => !/rel\s*=\s*["'](?!alternate)/i.test(t)) || attr(b, 'link', 'href');
    } else {
      link = decodeEntities(htmlToText(tag(b, 'link'))) || attr(b, 'item', 'rdf:about');
    }
    const rawDesc = isAtom ? tag(b, 'content') || tag(b, 'summary') : tag(b, 'content:encoded') || tag(b, 'description');
    const description = htmlToText(decodeEntities(rawDesc)).slice(0, 8000);
    const title = htmlToText(decodeEntities(tag(b, 'title'))).slice(0, 300);
    const published = toIso(isAtom ? tag(b, 'published') || tag(b, 'updated') : tag(b, 'pubDate') || tag(b, 'dc:date'));
    const guid = htmlToText(tag(b, isAtom ? 'id' : 'guid')) || link;
    const author = htmlToText(decodeEntities(isAtom ? tag(tag(b, 'author'), 'name') : tag(b, 'author') || tag(b, 'dc:creator'))).slice(0, 200);
    if (!title && !link) continue;
    items.push({ title, link: link.trim(), description, published, guid, author });
    if (items.length >= maxItems) break;
  }
  return items;
}
