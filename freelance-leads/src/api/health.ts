import type { Env } from '../env.ts';
import { providerPausedUntil, usageToday } from '../ai/provider.ts';
import { outboundConfigured } from '../email/transport.ts';
import { listSecretsMasked } from '../lib/secrets.ts';
import { getState, type Settings } from '../lib/settings.ts';

export interface HealthItem {
  name: string;
  ok: boolean;
  optional?: boolean;
  detail: string;
}

export async function healthReport(env: Env, s: Settings): Promise<{ items: HealthItem[] }> {
  const items: HealthItem[] = [];
  const secrets = await listSecretsMasked(env).catch(() => []);
  const sec = (n: string) => secrets.find((x) => x.name === n) as { configured: boolean; last_test_ok?: boolean | null; last_test_msg?: string } | undefined;

  items.push({ name: 'Database (D1)', ok: true, detail: 'reachable' });
  items.push({ name: 'Encryption key', ok: !!env.SECRETS_ENCRYPTION_KEY, detail: env.SECRETS_ENCRYPTION_KEY ? 'set' : 'SECRETS_ENCRYPTION_KEY missing: dashboard credentials cannot be stored' });
  items.push({ name: 'Signing key', ok: !!env.SESSION_SIGNING_KEY, detail: env.SESSION_SIGNING_KEY ? 'set' : 'SESSION_SIGNING_KEY missing: unsubscribe links disabled' });
  items.push({ name: 'Telegram bot token', ok: !!env.TELEGRAM_BOT_TOKEN, detail: env.TELEGRAM_BOT_TOKEN ? 'set' : 'missing' });
  items.push({ name: 'Telegram owner ID', ok: /^\d+$/.test(env.TELEGRAM_OWNER_ID || ''), detail: /^\d+$/.test(env.TELEGRAM_OWNER_ID || '') ? 'set' : 'TELEGRAM_OWNER_ID not set' });
  items.push({ name: 'Telegram webhook secret', ok: (env.TELEGRAM_WEBHOOK_SECRET || '').length >= 16, detail: (env.TELEGRAM_WEBHOOK_SECRET || '').length >= 16 ? 'set' : 'missing or too short' });

  const g = sec('groq_api_key');
  const gPaused = await providerPausedUntil(env, 'groq');
  const gUse = await usageToday(env, 'groq');
  items.push({
    name: 'Groq',
    ok: !!g?.configured && g.last_test_ok !== false && !gPaused,
    optional: s.ai.primary !== 'groq' && s.ai.fallback !== 'groq',
    detail: !g?.configured ? 'API key not set' : gPaused ? `paused until ${gPaused}` : `${gUse.requests}/${s.ai.daily_budget_groq} requests today${g.last_test_ok === null || g.last_test_ok === undefined ? ' · not tested' : g.last_test_ok ? ' · test ok' : ' · last test failed'}`,
  });
  const wPaused = await providerPausedUntil(env, 'workers_ai');
  const wUse = await usageToday(env, 'workers_ai');
  items.push({
    name: 'Workers AI',
    ok: !!env.AI && !wPaused,
    optional: s.ai.primary !== 'workers_ai' && s.ai.fallback !== 'workers_ai',
    detail: !env.AI ? 'AI binding missing' : wPaused ? `paused until ${wPaused}` : `${wUse.requests}/${s.ai.daily_budget_workers_ai} requests today`,
  });

  const ob = outboundConfigured(s);
  const obSecret = s.email.provider === 'smtp' ? sec('smtp_password') : s.email.provider === 'resend' ? sec('resend_api_key') : undefined;
  items.push({
    name: 'Outbound email',
    ok: ob.ok && !!obSecret?.configured,
    detail: !ob.ok ? ob.reason! : !obSecret?.configured ? 'credential not set' : `${s.email.provider}${obSecret.last_test_ok === true ? ' · test ok' : obSecret.last_test_ok === false ? ` · last test failed: ${obSecret.last_test_msg ?? ''}` : ' · not tested'}`,
  });
  const lastInbound = await env.DB.prepare("SELECT MAX(received_at) AS at FROM messages WHERE direction='in'").first<{ at: string | null }>();
  items.push({
    name: 'Inbound replies',
    ok: s.email.inbound_mode !== 'none' && !!s.email.inbound_address,
    detail: s.email.inbound_mode === 'none' ? 'NOT CONFIGURED: replies are not being monitored' : `${s.email.inbound_address} via Cloudflare Email Routing · last received: ${lastInbound?.at ?? 'never'}`,
  });
  items.push({
    name: 'Owner email notifications',
    ok: (!!env.OWNER_MAIL && !!env.NOTIFY_FROM) || ob.ok,
    detail: env.OWNER_MAIL && env.NOTIFY_FROM ? `send_email binding → ${env.OWNER_EMAIL}` : ob.ok ? `via outbound provider → ${env.OWNER_EMAIL}` : 'no channel configured',
  });
  items.push({
    name: 'Cloudflare Access',
    ok: !!(env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD),
    optional: true,
    detail: env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD ? `JWT validation on (${env.ACCESS_TEAM_DOMAIN})` : 'not configured (Telegram login links still work)',
  });
  const tick = await getState<{ at: string } | null>(env, 'last_tick', null);
  items.push({ name: 'Scheduler', ok: !!tick && Date.now() - Date.parse(tick.at) < 40 * 60_000, detail: tick ? `last tick ${tick.at}` : 'has not run yet' });
  items.push({
    name: 'Automation',
    ok: true,
    detail: `${s.automation.global_pause ? 'PAUSED' : 'running'} · mode ${s.automation.mode} · ${s.automation.dry_run ? 'DRY-RUN (nothing is sent)' : 'LIVE'}`,
  });
  return { items };
}
