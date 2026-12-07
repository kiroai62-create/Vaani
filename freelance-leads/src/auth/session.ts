import type { Env } from '../env.ts';
import { sha256Hex } from '../lib/crypto.ts';
import { getCookie } from '../lib/http.ts';
import { nowIso, randomHex } from '../lib/util.ts';
import { verifyAccessJwt } from './access.ts';

export const COOKIE_NAME = '__Host-fl_sid';
const BROWSER_TTL_H = 24 * 7;
const MINIAPP_TTL_H = 12;
const LOGIN_LINK_TTL_MIN = 10;

export async function createSession(env: Env, kind: 'browser' | 'miniapp'): Promise<{ token: string; expiresAt: string }> {
  const token = randomHex(32);
  const ttlH = kind === 'browser' ? BROWSER_TTL_H : MINIAPP_TTL_H;
  const expiresAt = new Date(Date.now() + ttlH * 3600_000).toISOString();
  await env.DB.prepare('INSERT INTO sessions (id_hash, kind, created_at, expires_at) VALUES (?,?,?,?)')
    .bind(await sha256Hex(token), kind, nowIso(), expiresAt)
    .run();
  return { token, expiresAt };
}

export async function checkSession(env: Env, token: string, kind: 'browser' | 'miniapp'): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(token)) return false;
  const row = await env.DB.prepare('SELECT kind, expires_at FROM sessions WHERE id_hash = ?')
    .bind(await sha256Hex(token))
    .first<{ kind: string; expires_at: string }>();
  return !!row && row.kind === kind && row.expires_at > nowIso();
}

export async function destroySession(env: Env, token: string): Promise<void> {
  await env.DB.prepare('DELETE FROM sessions WHERE id_hash = ?').bind(await sha256Hex(token)).run();
}

export async function revokeAllSessions(env: Env): Promise<void> {
  await env.DB.prepare('DELETE FROM sessions').run();
}

export function sessionCookie(token: string, expiresAt: string): string {
  return `${COOKIE_NAME}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Expires=${new Date(expiresAt).toUTCString()}`;
}

export function clearCookie(): string {
  return `${COOKIE_NAME}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`;
}

// ---- One-time login links (issued via Telegram /login) ----

export async function issueLoginToken(env: Env): Promise<string> {
  const token = randomHex(32);
  const expires = new Date(Date.now() + LOGIN_LINK_TTL_MIN * 60_000).toISOString();
  await env.DB.prepare('INSERT INTO login_tokens (token_hash, expires_at) VALUES (?,?)').bind(await sha256Hex(token), expires).run();
  return token;
}

/** Atomically consume a login token. Returns true once per token. */
export async function consumeLoginToken(env: Env, token: string): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(token)) return false;
  const res = await env.DB.prepare('UPDATE login_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?')
    .bind(nowIso(), await sha256Hex(token), nowIso())
    .run();
  return (res.meta.changes ?? 0) === 1;
}

// ---- Request authentication ----

export interface AuthResult {
  ok: boolean;
  via?: 'miniapp' | 'browser' | 'access';
  status?: number;
  reason?: string;
}

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export async function authenticate(req: Request, env: Env): Promise<AuthResult> {
  const url = new URL(req.url);

  // 1) Mini App bearer session (obtained by exchanging validated initData).
  const authz = req.headers.get('authorization');
  if (authz?.startsWith('Bearer ')) {
    const ok = await checkSession(env, authz.slice(7).trim(), 'miniapp');
    return ok ? { ok: true, via: 'miniapp' } : { ok: false, status: 401, reason: 'invalid session' };
  }

  // Cookie and Access auth are ambient credentials, so enforce CSRF checks.
  if (UNSAFE.has(req.method)) {
    const origin = req.headers.get('origin');
    if (origin !== url.origin) return { ok: false, status: 403, reason: 'cross-origin request blocked' };
    if (req.headers.get('x-requested-with') !== 'fl-dashboard') return { ok: false, status: 403, reason: 'missing CSRF header' };
  }

  // 2) Browser session cookie (from a Telegram-issued one-time login link).
  const cookie = getCookie(req, COOKIE_NAME);
  if (cookie && (await checkSession(env, cookie, 'browser'))) return { ok: true, via: 'browser' };

  // 3) Cloudflare Access JWT, when configured.
  if (env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD) {
    const r = await verifyAccessJwt(req.headers.get('cf-access-jwt-assertion'), env.ACCESS_TEAM_DOMAIN, env.ACCESS_AUD, env.OWNER_EMAIL, {
      fetcher: env.__fetch,
    });
    if (r.ok) return { ok: true, via: 'access' };
  }
  return { ok: false, status: 401, reason: 'not signed in' };
}
