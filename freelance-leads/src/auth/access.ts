import { b64urlDecode } from '../lib/crypto.ts';

// Validates the Cloudflare Access JWT (Cf-Access-Jwt-Assertion header).
// Keys come from https://<team>.cloudflareaccess.com/cdn-cgi/access/certs

interface Jwk {
  kid: string;
  kty: string;
  n: string;
  e: string;
  alg?: string;
}

let cache: { team: string; at: number; keys: Jwk[] } | null = null;

async function getKeys(team: string, fetcher: typeof fetch): Promise<Jwk[]> {
  if (cache && cache.team === team && Date.now() - cache.at < 10 * 60_000) return cache.keys;
  const res = await fetcher(`https://${team}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`Access certs fetch failed: ${res.status}`);
  const body = (await res.json()) as { keys?: Jwk[] };
  cache = { team, at: Date.now(), keys: body.keys ?? [] };
  return cache.keys;
}

export interface AccessResult {
  ok: boolean;
  email?: string;
  reason?: string;
}

export async function verifyAccessJwt(
  token: string | null,
  team: string | undefined,
  aud: string | undefined,
  ownerEmail: string,
  opts: { fetcher?: typeof fetch; nowSec?: number; keys?: Jwk[] } = {},
): Promise<AccessResult> {
  if (!team || !aud) return { ok: false, reason: 'Access not configured' };
  if (!token) return { ok: false, reason: 'no Access token' };
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed token' };
  let header: { kid?: string; alg?: string };
  let payload: { aud?: string | string[]; exp?: number; nbf?: number; iss?: string; email?: string };
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
  } catch {
    return { ok: false, reason: 'malformed token' };
  }
  if (header.alg !== 'RS256') return { ok: false, reason: 'unexpected alg' };
  const keys = opts.keys ?? (await getKeys(team, opts.fetcher ?? fetch));
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) return { ok: false, reason: 'unknown key id' };
  const key = await crypto.subtle.importKey(
    'jwk',
    { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    b64urlDecode(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  );
  if (!valid) return { ok: false, reason: 'bad signature' };
  const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!auds.includes(aud)) return { ok: false, reason: 'wrong audience' };
  if (!payload.exp || payload.exp < now) return { ok: false, reason: 'expired' };
  if (payload.nbf && payload.nbf > now + 60) return { ok: false, reason: 'not yet valid' };
  if (payload.iss && payload.iss !== `https://${team}`) return { ok: false, reason: 'wrong issuer' };
  if ((payload.email || '').toLowerCase() !== ownerEmail.toLowerCase()) return { ok: false, reason: 'not the owner' };
  return { ok: true, email: payload.email };
}
