import type { Actor, Env } from '../env.ts';
import { audit } from '../lib/audit.ts';
import { b64urlDecode, b64urlEncode, hmacSha256, timingSafeEqual } from '../lib/crypto.ts';
import { emailDomain, normalizeEmail, nowIso } from '../lib/util.ts';

export async function isSuppressed(env: Env, email: string): Promise<boolean> {
  const e = normalizeEmail(email);
  if (!e) return true; // unknown/invalid addresses are never contacted
  const row = await env.DB.prepare('SELECT address FROM suppression WHERE address IN (?, ?)').bind(e, '@' + emailDomain(e)).first();
  return !!row;
}

export async function suppress(env: Env, address: string, reason: string, actor: Actor): Promise<void> {
  const a = address.startsWith('@') ? address.toLowerCase() : normalizeEmail(address);
  if (!a) return;
  await env.DB.prepare('INSERT INTO suppression (address, reason, created_at) VALUES (?,?,?) ON CONFLICT(address) DO NOTHING').bind(a, reason.slice(0, 200), nowIso()).run();
  await audit(env, actor, 'suppression.add', 'suppression', a, { reason });
}

/** Stop everything for this lead: cancel pending drafts/queued messages. */
export async function haltLeadOutreach(env: Env, leadId: string, reason: string): Promise<void> {
  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare("UPDATE drafts SET status='superseded', updated_at=? WHERE lead_id=? AND status IN ('draft','approved','queued')").bind(now, leadId),
    env.DB.prepare("UPDATE messages SET status='failed', last_error=? WHERE lead_id=? AND direction='out' AND status='queued'").bind(`cancelled: ${reason}`, leadId),
    env.DB.prepare('UPDATE leads SET next_action=NULL, next_action_at=NULL, updated_at=? WHERE id=?').bind(now, leadId),
  ]);
}

// Signed unsubscribe tokens: base64url(leadId|email).base64url(hmac)
function signingKey(env: Env): string {
  if (!env.SESSION_SIGNING_KEY || env.SESSION_SIGNING_KEY.length < 32) throw new Error('SESSION_SIGNING_KEY not configured');
  return env.SESSION_SIGNING_KEY;
}

export async function unsubscribeToken(env: Env, leadId: string, email: string): Promise<string> {
  const payload = b64urlEncode(new TextEncoder().encode(`${leadId}|${email.toLowerCase()}`));
  const sig = b64urlEncode((await hmacSha256(signingKey(env), 'unsub:' + payload)).slice(0, 18));
  return `${payload}.${sig}`;
}

export async function verifyUnsubscribeToken(env: Env, token: string): Promise<{ leadId: string; email: string } | null> {
  if (!/^[A-Za-z0-9_-]{4,400}\.[A-Za-z0-9_-]{10,40}$/.test(token)) return null;
  const [payload, sig] = token.split('.');
  const expected = b64urlEncode((await hmacSha256(signingKey(env), 'unsub:' + payload)).slice(0, 18));
  if (!timingSafeEqual(expected, sig)) return null;
  const [leadId, email] = new TextDecoder().decode(b64urlDecode(payload)).split('|');
  return leadId && email ? { leadId, email } : null;
}
