import type { Env } from './env.ts';
import { handleApi } from './api/router.ts';
import { validateInitData, validateWebhookSecret } from './auth/telegram.ts';
import { authenticate, clearCookie, consumeLoginToken, COOKIE_NAME, createSession, destroySession, sessionCookie } from './auth/session.ts';
import { runTick } from './jobs/scheduler.ts';
import { audit } from './lib/audit.ts';
import { clientIp, getCookie, html, HttpError, json, readJson, withSecurityHeaders } from './lib/http.ts';
import { rateLimit } from './lib/ratelimit.ts';
import { getSettings, getState, setState } from './lib/settings.ts';
import { escapeHtml } from './lib/util.ts';
import { handleInboundEmail } from './outreach/replies.ts';
import { haltLeadOutreach, suppress, verifyUnsubscribeToken } from './outreach/suppression.ts';
import { transitionLead } from './outreach/workflow.ts';
import { handleUpdate } from './telegram/bot.ts';

interface Ctx {
  waitUntil(p: Promise<unknown>): void;
}

function page(title: string, body: string, status = 200): Response {
  return html(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><link rel="stylesheet" href="/styles.css"></head><body class="plain"><main class="card narrow">${body}</main></body></html>`,
    status,
  );
}

async function rememberBaseUrl(env: Env, origin: string) {
  if (!origin.startsWith('https://')) return;
  const cur = await getState<string | null>(env, 'public_base_url', null);
  if (cur !== origin) await setState(env, 'public_base_url', origin);
}

function safeLog(where: string, e: unknown) {
  // Error messages from our code never include credentials; still trim.
  const msg = e instanceof Error ? e.message : String(e);
  console.error(`[${where}]`, msg.replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot[redacted]').slice(0, 500));
}

async function serveAsset(req: Request, env: Env, path: string): Promise<Response> {
  if (!env.ASSETS) return new Response('Assets binding missing', { status: 500 });
  const u = new URL(req.url);
  u.pathname = path;
  return env.ASSETS.fetch(new Request(u.toString(), { method: 'GET', headers: req.headers }));
}

async function route(req: Request, env: Env, ctx: Ctx): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const ip = clientIp(req);

  // ---- Telegram webhook (secret header, never cookies) ----
  if (path === '/telegram/webhook') {
    if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
    if (!validateWebhookSecret(req.headers.get('x-telegram-bot-api-secret-token'), env.TELEGRAM_WEBHOOK_SECRET)) return new Response('Forbidden', { status: 403 });
    const update = await readJson(req, 100_000);
    await rememberBaseUrl(env, url.origin);
    ctx.waitUntil(handleUpdate(env, update as never, url.origin).catch((e) => safeLog('telegram', e)));
    return new Response('ok');
  }

  // ---- Mini App login: exchange validated initData for a short session ----
  if (path === '/api/auth/telegram' && req.method === 'POST') {
    if (!(await rateLimit(env, `tgauth:${ip}`, 20, 600))) throw new HttpError(429, 'Too many attempts');
    const b = await readJson(req, 10_000);
    const r = await validateInitData(String(b.initData ?? ''), env.TELEGRAM_BOT_TOKEN ?? '', env.TELEGRAM_OWNER_ID, { maxAgeSec: 3600 });
    if (!r.ok) {
      await audit(env, 'system', 'auth.miniapp_denied', null, null, { reason: r.reason, ip });
      throw new HttpError(401, r.reason === 'not the owner' ? 'This dashboard is private.' : 'Telegram sign-in failed. Reopen the Mini App.');
    }
    await rememberBaseUrl(env, url.origin);
    const sess = await createSession(env, 'miniapp');
    return json({ token: sess.token, expiresAt: sess.expiresAt });
  }

  // ---- Browser one-time login links (GET shows a button so link previews cannot consume it) ----
  if (path === '/auth/link') {
    if (!(await rateLimit(env, `link:${ip}`, 20, 600))) throw new HttpError(429, 'Too many attempts');
    if (req.method === 'GET') {
      const t = (url.searchParams.get('t') || '').replace(/[^0-9a-f]/g, '').slice(0, 64);
      return page('Sign in', `<h1>Sign in to your lead dashboard</h1><p>This one-time link was issued by your Telegram bot.</p><form method="post" action="/auth/link"><input type="hidden" name="t" value="${t}"><button class="btn primary" type="submit">Sign in on this browser</button></form>`);
    }
    if (req.method === 'POST') {
      const form = await req.formData().catch(() => null);
      const t = String(form?.get('t') ?? '');
      if (req.headers.get('origin') !== url.origin) throw new HttpError(403, 'Cross-origin login blocked');
      if (!(await consumeLoginToken(env, t))) {
        await audit(env, 'system', 'auth.link_rejected', null, null, { ip });
        return page('Link expired', '<h1>Link invalid or expired</h1><p>Send /login to your bot for a new link.</p>', 401);
      }
      const sess = await createSession(env, 'browser');
      await audit(env, 'owner', 'auth.browser_login', null, null, { ip });
      return new Response(null, { status: 303, headers: { Location: '/', 'Set-Cookie': sessionCookie(sess.token, sess.expiresAt) } });
    }
  }

  if (path === '/api/auth/logout' && req.method === 'POST') {
    const c = getCookie(req, COOKIE_NAME);
    if (c) await destroySession(env, c);
    const authz = req.headers.get('authorization');
    if (authz?.startsWith('Bearer ')) await destroySession(env, authz.slice(7));
    return json({ ok: true }, 200, { 'Set-Cookie': clearCookie() });
  }

  // ---- Public unsubscribe (GET confirm page, POST performs; supports RFC 8058 one-click) ----
  const um = path.match(/^\/u\/([A-Za-z0-9._-]{10,500})$/);
  if (um) {
    if (!(await rateLimit(env, `unsub:${ip}`, 30, 600))) throw new HttpError(429, 'Too many requests');
    const tok = await verifyUnsubscribeToken(env, um[1]).catch(() => null);
    if (!tok) return page('Unsubscribe', '<h1>Link not valid</h1><p>Reply "unsubscribe" to the email instead and you will not be contacted again.</p>', 400);
    if (req.method === 'GET') {
      return page('Unsubscribe', `<h1>Stop emails from ${escapeHtml(env.OWNER_NAME)}?</h1><p>${escapeHtml(tok.email)} will not be contacted again.</p><form method="post"><button class="btn primary" type="submit">Unsubscribe</button></form>`);
    }
    if (req.method === 'POST') {
      await suppress(env, tok.email, 'unsubscribe link', 'inbound');
      const lead = await env.DB.prepare('SELECT id, status FROM leads WHERE id=?').bind(tok.leadId).first<{ id: string; status: string }>();
      if (lead) {
        await haltLeadOutreach(env, lead.id, 'unsubscribe link');
        if (lead.status !== 'opted_out') await transitionLead(env, lead.id, 'opted_out', 'inbound', 'unsubscribe link').catch(() => undefined);
      }
      return page('Unsubscribed', `<h1>Done</h1><p>You will not receive further emails from ${escapeHtml(env.OWNER_NAME)}.</p>`);
    }
  }

  // ---- Authenticated API ----
  if (path.startsWith('/api/')) {
    if (!(await rateLimit(env, `api:${ip}`, 600, 300))) throw new HttpError(429, 'Rate limit exceeded');
    const auth = await authenticate(req, env);
    if (!auth.ok) throw new HttpError(auth.status ?? 401, auth.reason ?? 'Unauthorized');
    await rememberBaseUrl(env, url.origin);
    const res = await handleApi(req, env, url);
    return res ?? json({ error: 'Not found' }, 404);
  }

  // ---- Static assets (contain no data) ----
  if (/^\/(app\.js|styles\.css|favicon\.svg)$/.test(path)) return serveAsset(req, env, path);

  // ---- Mini App shell: public HTML; it authenticates with initData before loading any data ----
  if (path === '/tg' || path.startsWith('/tg/')) return serveAsset(req, env, '/index.html');

  // ---- Browser dashboard: only served to an authenticated owner ----
  if (path === '/' || path === '/index.html') {
    const auth = await authenticate(req, env);
    if (auth.ok) return serveAsset(req, env, '/index.html');
    return page(
      'Private dashboard',
      `<h1>Private dashboard</h1><p>Sign in by sending <code>/login</code> to your Telegram bot and opening the one-time link on this browser, or open the dashboard from the bot's menu button.</p>${env.ACCESS_TEAM_DOMAIN ? '<p>Cloudflare Access is configured; if you came through Access and still see this, your Access email does not match OWNER_EMAIL.</p>' : ''}`,
      401,
    );
  }
  return new Response('Not found', { status: 404 });
}

export default {
  async fetch(req: Request, env: Env, ctx: Ctx): Promise<Response> {
    const path = new URL(req.url).pathname;
    let res: Response;
    try {
      res = await route(req, env, ctx);
    } catch (e) {
      if (e instanceof HttpError) res = json({ error: e.publicMessage }, e.status);
      else {
        safeLog('fetch', e);
        res = json({ error: 'Internal error. Check Audit & diagnostics.' }, 500);
      }
    }
    return withSecurityHeaders(res, path);
  },

  async scheduled(_controller: unknown, env: Env, ctx: Ctx): Promise<void> {
    ctx.waitUntil(
      runTick(env).catch((e) => safeLog('scheduled', e)),
    );
  },

  // Cloudflare Email Routing → this Worker (inbound replies).
  async email(message: { raw: ReadableStream; rawSize: number; from: string; to: string; setReject(r: string): void; forward(to: string): Promise<void> }, env: Env, _ctx: Ctx): Promise<void> {
    if (message.rawSize > 2_000_000) {
      message.setReject('Message too large');
      return;
    }
    const raw = await new Response(message.raw).text();
    const s = await getSettings(env);
    try {
      const r = await handleInboundEmail(env, s, raw);
      console.log('[email] inbound', r.kind);
    } catch (e) {
      safeLog('email', e);
    }
    if (s.email.forward_inbound_to) {
      // Forwarding requires a verified Email Routing destination address.
      await message.forward(s.email.forward_inbound_to).catch((e: unknown) => safeLog('email-forward', e));
    }
  },
};
