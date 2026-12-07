import { b64encode } from '../lib/crypto.ts';
import { randomHex } from '../lib/util.ts';

export interface OutgoingEmail {
  fromName: string;
  fromEmail: string;
  to: string;
  replyTo?: string;
  subject: string;
  text: string;
  messageId: string;          // with angle brackets
  inReplyTo?: string | null;
  references?: string | null;
  listUnsubscribeUrl?: string;
  listUnsubscribeMailto?: string;
  date?: Date;
}

/** Reject CR/LF so header values can never inject extra headers. */
export function headerSafe(v: string): string {
  return v.replace(/[\r\n]+/g, ' ').trim();
}

function encodeWord(v: string): string {
  const s = headerSafe(v);
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  return `=?UTF-8?B?${b64encode(new TextEncoder().encode(s))}?=`;
}

function addr(name: string, email: string): string {
  const n = headerSafe(name).replace(/"/g, "'");
  return n ? `${encodeWord(n) === n ? `"${n}"` : encodeWord(n)} <${headerSafe(email)}>` : `<${headerSafe(email)}>`;
}

export function newMessageId(fromEmail: string): string {
  const domain = fromEmail.split('@')[1] || 'localhost';
  return `<fl.${Date.now().toString(36)}.${randomHex(8)}@${headerSafe(domain)}>`;
}

function wrap76(s: string): string {
  return s.replace(/.{1,76}/g, '$&\r\n').trimEnd();
}

export function buildMime(m: OutgoingEmail): string {
  const h: string[] = [];
  h.push(`From: ${addr(m.fromName, m.fromEmail)}`);
  h.push(`To: <${headerSafe(m.to)}>`);
  if (m.replyTo) h.push(`Reply-To: <${headerSafe(m.replyTo)}>`);
  h.push(`Subject: ${encodeWord(m.subject)}`);
  h.push(`Date: ${(m.date ?? new Date()).toUTCString().replace('GMT', '+0000')}`);
  h.push(`Message-ID: ${headerSafe(m.messageId)}`);
  if (m.inReplyTo) h.push(`In-Reply-To: ${headerSafe(m.inReplyTo)}`);
  if (m.references) h.push(`References: ${headerSafe(m.references)}`);
  const lu: string[] = [];
  if (m.listUnsubscribeMailto) lu.push(`<mailto:${headerSafe(m.listUnsubscribeMailto)}?subject=unsubscribe>`);
  if (m.listUnsubscribeUrl) lu.push(`<${headerSafe(m.listUnsubscribeUrl)}>`);
  if (lu.length) h.push(`List-Unsubscribe: ${lu.join(', ')}`);
  if (m.listUnsubscribeUrl) h.push('List-Unsubscribe-Post: List-Unsubscribe=One-Click');
  h.push('MIME-Version: 1.0');
  h.push('Content-Type: text/plain; charset=UTF-8');
  h.push('Content-Transfer-Encoding: base64');
  const body = wrap76(b64encode(new TextEncoder().encode(m.text.replace(/\r?\n/g, '\r\n'))));
  return h.join('\r\n') + '\r\n\r\n' + body + '\r\n';
}
