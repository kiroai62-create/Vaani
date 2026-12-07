import { b64decode } from '../lib/crypto.ts';
import { decodeEntities, htmlToText, normalizeEmail } from '../lib/util.ts';

export interface ParsedEmail {
  headers: Record<string, string>;
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  from: string | null;
  subject: string;
  text: string;          // full decoded plain text
  newText: string;       // text with quoted history removed
  isBounce: boolean;
  bouncedRecipient: string | null;
  autoReply: boolean;
}

function splitHeadersBody(raw: string): [string, string] {
  const i = raw.search(/\r?\n\r?\n/);
  if (i < 0) return [raw, ''];
  const m = raw.slice(i).match(/^\r?\n\r?\n/)!;
  return [raw.slice(0, i), raw.slice(i + m[0].length)];
}

export function parseHeaders(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  const unfolded = block.replace(/\r?\n[ \t]+/g, ' ');
  for (const line of unfolded.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    const v = line.slice(i + 1).trim();
    out[k] = out[k] ? `${out[k]}, ${v}` : v;
  }
  return out;
}

function decodeBytes(bytes: Uint8Array, charset: string): string {
  try {
    return new TextDecoder(charset || 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

function decodeQP(s: string): Uint8Array {
  const clean = s.replace(/=\r?\n/g, '');
  const out: number[] = [];
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (c === '=' && /^[0-9A-F]{2}$/i.test(clean.slice(i + 1, i + 3))) {
      out.push(parseInt(clean.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const code = clean.charCodeAt(i);
      if (code < 128) out.push(code);
      else out.push(...new TextEncoder().encode(c));
    }
  }
  return new Uint8Array(out);
}

export function decodeEncodedWords(v: string): string {
  return v.replace(/=\?([^?]+)\?([BQ])\?([^?]*)\?=/gi, (_m, cs: string, enc: string, data: string) => {
    try {
      const bytes = enc.toUpperCase() === 'B' ? b64decode(data) : decodeQP(data.replace(/_/g, ' '));
      return decodeBytes(bytes, cs);
    } catch {
      return data;
    }
  });
}

function param(h: string, name: string): string {
  const m = h.match(new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]*))`, 'i'));
  return m ? (m[1] ?? m[2] ?? '') : '';
}

interface Part {
  contentType: string;
  text: string;
}

function decodePart(headers: Record<string, string>, body: string, depth = 0): Part[] {
  const ct = headers['content-type'] || 'text/plain';
  const type = ct.split(';')[0].trim().toLowerCase();
  if (type.startsWith('multipart/') && depth < 5) {
    const boundary = param(ct, 'boundary');
    if (!boundary) return [];
    const parts = body.split(new RegExp(`\\r?\\n?--${boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:--)?\\s*\\r?\\n?`));
    const out: Part[] = [];
    for (const p of parts) {
      if (!p.trim()) continue;
      const [h, b] = splitHeadersBody(p);
      out.push(...decodePart(parseHeaders(h), b, depth + 1));
    }
    return out;
  }
  const cte = (headers['content-transfer-encoding'] || '').toLowerCase();
  const charset = param(ct, 'charset') || 'utf-8';
  let text: string;
  if (cte === 'base64') {
    try {
      text = decodeBytes(b64decode(body.replace(/\s+/g, '')), charset);
    } catch {
      text = '';
    }
  } else if (cte === 'quoted-printable') {
    text = decodeBytes(decodeQP(body), charset);
  } else {
    text = body;
  }
  return [{ contentType: type, text }];
}

export function stripQuoted(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  for (const line of lines) {
    if (/^On .{5,200}wrote:\s*$/i.test(line) || /^-{2,}\s*Original Message\s*-{2,}/i.test(line) || /^From:\s.+/i.test(line) && out.length > 0) break;
    if (/^\s*>/.test(line)) continue;
    out.push(line);
  }
  return out.join('\n').trim();
}

function extractAddress(v: string | undefined): string | null {
  if (!v) return null;
  const m = v.match(/<([^>]+)>/);
  return normalizeEmail(m ? m[1] : v);
}

function ids(v: string | undefined): string[] {
  return v ? [...v.matchAll(/<[^<>\s]+>/g)].map((m) => m[0]) : [];
}

export function parseRawEmail(raw: string): ParsedEmail {
  const [hb, body] = splitHeadersBody(raw.slice(0, 1_000_000));
  const headers = parseHeaders(hb);
  const parts = decodePart(headers, body);
  const plain = parts.find((p) => p.contentType === 'text/plain');
  const htmlPart = parts.find((p) => p.contentType === 'text/html');
  const text = (plain?.text ?? (htmlPart ? htmlToText(htmlPart.text) : '')).trim();
  const ct = (headers['content-type'] || '').toLowerCase();
  const from = extractAddress(headers['from']);
  const isBounce =
    ct.includes('multipart/report') && ct.includes('delivery-status')
      ? true
      : /^(mailer-daemon|postmaster)@/i.test(from || '') && /undeliver|delivery status|failure|returned/i.test(headers['subject'] || '');
  let bouncedRecipient: string | null = null;
  if (isBounce) {
    const all = parts.map((p) => p.text).join('\n');
    const m = all.match(/Final-Recipient:\s*rfc822;\s*<?([^\s>]+)>?/i) || all.match(/Original-Recipient:\s*rfc822;\s*<?([^\s>]+)>?/i);
    bouncedRecipient = m ? normalizeEmail(m[1]) : null;
  }
  const autoReply = /auto-replied|auto-generated/i.test(headers['auto-submitted'] || '') || /^(auto|out of office|automatic reply)/i.test(headers['subject'] || '');
  const inReplyTo = ids(headers['in-reply-to'])[0] ?? null;
  return {
    headers,
    messageId: ids(headers['message-id'])[0] ?? null,
    inReplyTo,
    references: ids(headers['references']),
    from,
    subject: decodeEntities(decodeEncodedWords(headers['subject'] || '')).slice(0, 300),
    text: text.slice(0, 50_000),
    newText: stripQuoted(text).slice(0, 20_000),
    isBounce,
    bouncedRecipient,
    autoReply,
  };
}

/** For bounces: Message-IDs of the original message, found in the returned headers. */
export function originalIdsFromBounce(raw: string): string[] {
  return [...raw.matchAll(/^Message-ID:\s*(<[^<>\s]+>)/gim)].map((m) => m[1]);
}
