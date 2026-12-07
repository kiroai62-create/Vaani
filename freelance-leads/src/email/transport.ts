import type { Env } from '../env.ts';
import { getSecret } from '../lib/secrets.ts';
import type { Settings } from '../lib/settings.ts';
import { withTimeout } from '../lib/util.ts';
import { buildMime, newMessageId, type OutgoingEmail } from './mime.ts';
import { smtpSend, smtpTest, SmtpError, type SmtpConfig } from './smtp.ts';

export interface SendResult {
  accepted: boolean;       // provider accepted for delivery (NOT proof of inbox delivery)
  permanent?: boolean;     // failure that should not be retried
  detail: string;
}

export function outboundConfigured(s: Settings): { ok: boolean; reason?: string } {
  if (s.email.provider === 'none') return { ok: false, reason: 'No outbound email provider selected' };
  if (!s.email.sender_email) return { ok: false, reason: 'Sender email not set' };
  if (s.email.provider === 'smtp' && (!s.email.smtp_host || !s.email.smtp_username)) return { ok: false, reason: 'SMTP host/username not set' };
  return { ok: true };
}

async function smtpConfig(env: Env, s: Settings): Promise<SmtpConfig> {
  const password = await getSecret(env, 'smtp_password');
  if (!password) throw new SmtpError('SMTP password not configured');
  return { host: s.email.smtp_host, port: s.email.smtp_port, tls: s.email.smtp_tls, username: s.email.smtp_username, password };
}

async function sendResend(env: Env, m: OutgoingEmail, idempotencyKey: string): Promise<SendResult> {
  const key = await getSecret(env, 'resend_api_key');
  if (!key) return { accepted: false, permanent: true, detail: 'Resend API key not configured' };
  const headers: Record<string, string> = {};
  if (m.inReplyTo) headers['In-Reply-To'] = m.inReplyTo;
  if (m.references) headers['References'] = m.references;
  headers['Message-ID'] = m.messageId;
  if (m.listUnsubscribeUrl) {
    headers['List-Unsubscribe'] = `<${m.listUnsubscribeUrl}>`;
    headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
  }
  const f = env.__fetch ?? fetch;
  const res = await withTimeout(
    f('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify({
        from: `${m.fromName} <${m.fromEmail}>`,
        to: [m.to],
        subject: m.subject,
        text: m.text,
        reply_to: m.replyTo ? [m.replyTo] : undefined,
        headers,
      }),
    }),
    20_000,
    'Resend request',
  );
  const body = await res.text();
  if (res.ok) return { accepted: true, detail: `resend accepted ${body.slice(0, 120)}` };
  return { accepted: false, permanent: res.status >= 400 && res.status < 500 && res.status !== 429, detail: `Resend HTTP ${res.status}: ${body.slice(0, 200)}` };
}

/** Send via the configured provider. Callers must already have checked dry-run, pause and approval gates. */
export async function deliver(env: Env, s: Settings, m: OutgoingEmail, idempotencyKey: string): Promise<SendResult> {
  const conf = outboundConfigured(s);
  if (!conf.ok) return { accepted: false, permanent: true, detail: conf.reason! };
  try {
    if (s.email.provider === 'smtp') {
      const detail = await smtpSend(await smtpConfig(env, s), m.fromEmail, m.to, buildMime(m), env.__connect);
      return { accepted: true, detail: `smtp accepted: ${detail}` };
    }
    return await sendResend(env, m, idempotencyKey);
  } catch (e) {
    const err = e as SmtpError;
    return { accepted: false, permanent: !!err.permanent, detail: String(err.message || e).slice(0, 300) };
  }
}

export async function testOutbound(env: Env, s: Settings): Promise<{ ok: boolean; message: string }> {
  const conf = outboundConfigured(s);
  if (!conf.ok) return { ok: false, message: conf.reason! };
  try {
    if (s.email.provider === 'smtp') return { ok: true, message: await smtpTest(await smtpConfig(env, s), env.__connect) };
    const key = await getSecret(env, 'resend_api_key');
    if (!key) return { ok: false, message: 'Resend API key not configured' };
    const f = env.__fetch ?? fetch;
    const res = await f('https://api.resend.com/domains', { headers: { Authorization: `Bearer ${key}` } });
    return res.ok ? { ok: true, message: 'Resend API key accepted' } : { ok: false, message: `Resend HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, message: (e as Error).message.slice(0, 300) };
  }
}

/**
 * Notify the owner by email. Prefers the Cloudflare `send_email` binding
 * (free, to a verified destination). Falls back to the outbound provider.
 * Owner notifications are internal, so they are sent even in dry-run mode.
 */
export async function notifyOwnerEmail(env: Env, s: Settings, subject: string, text: string): Promise<{ ok: boolean; detail: string }> {
  if (env.OWNER_MAIL && env.NOTIFY_FROM) {
    try {
      const mime = buildMime({ fromName: 'Lead assistant', fromEmail: env.NOTIFY_FROM, to: env.OWNER_EMAIL, subject, text, messageId: newMessageId(env.NOTIFY_FROM) });
      const { EmailMessage } = (await import('cloudflare:email')) as unknown as { EmailMessage: new (f: string, t: string, raw: string) => unknown };
      await env.OWNER_MAIL.send(new EmailMessage(env.NOTIFY_FROM, env.OWNER_EMAIL, mime));
      return { ok: true, detail: 'sent via Cloudflare send_email binding' };
    } catch (e) {
      // fall through to provider
      const msg = (e as Error).message;
      if (outboundConfigured(s).ok) {
        const r = await deliver(env, s, ownerMsg(env, s, subject, text), 'owner-' + Date.now());
        return { ok: r.accepted, detail: `binding failed (${msg.slice(0, 100)}); provider: ${r.detail}` };
      }
      return { ok: false, detail: `send_email binding failed: ${msg.slice(0, 200)}` };
    }
  }
  if (!outboundConfigured(s).ok) return { ok: false, detail: 'No owner email channel configured (send_email binding or outbound provider)' };
  const r = await deliver(env, s, ownerMsg(env, s, subject, text), 'owner-' + Date.now());
  return { ok: r.accepted, detail: r.detail };
}

function ownerMsg(env: Env, s: Settings, subject: string, text: string): OutgoingEmail {
  return { fromName: 'Lead assistant', fromEmail: s.email.sender_email, to: env.OWNER_EMAIL, subject, text, messageId: newMessageId(s.email.sender_email) };
}
