import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateInitData, validateWebhookSecret } from '../src/auth/telegram.ts';
import { authenticate, consumeLoginToken, createSession, issueLoginToken, COOKIE_NAME } from '../src/auth/session.ts';
import { verifyAccessJwt } from '../src/auth/access.ts';
import { b64urlEncode, hmacSha256, toHex } from '../src/lib/crypto.ts';
import { makeEnv, OWNER_ID, TEST_BOT_TOKEN } from './helpers.ts';

async function signInitData(fields: Record<string, string>, botToken = TEST_BOT_TOKEN): Promise<string> {
  const dcs = Object.entries(fields).map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = await hmacSha256('WebAppData', botToken);
  const hash = toHex(await hmacSha256(secret, dcs));
  const p = new URLSearchParams(fields);
  p.set('hash', hash);
  return p.toString();
}

const now = () => Math.floor(Date.now() / 1000);

test('initData: valid owner signature passes', async () => {
  const d = await signInitData({ auth_date: String(now()), query_id: 'AAA', user: JSON.stringify({ id: Number(OWNER_ID), first_name: 'Arun' }) });
  const r = await validateInitData(d, TEST_BOT_TOKEN, OWNER_ID);
  assert.equal(r.ok, true);
  assert.equal(r.userId, OWNER_ID);
});

test('initData: tampered field fails signature', async () => {
  const d = await signInitData({ auth_date: String(now()), user: JSON.stringify({ id: 999 }) });
  const tampered = d.replace(encodeURIComponent('"id":999'), encodeURIComponent(`"id":${OWNER_ID}`));
  const r = await validateInitData(tampered, TEST_BOT_TOKEN, OWNER_ID);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'bad signature');
});

test('initData: signed with a different bot token fails', async () => {
  const d = await signInitData({ auth_date: String(now()), user: JSON.stringify({ id: Number(OWNER_ID) }) }, '999:other-token-other-token-other-token');
  assert.equal((await validateInitData(d, TEST_BOT_TOKEN, OWNER_ID)).ok, false);
});

test('initData: expired auth_date is rejected (freshness)', async () => {
  const d = await signInitData({ auth_date: String(now() - 7200), user: JSON.stringify({ id: Number(OWNER_ID) }) });
  const r = await validateInitData(d, TEST_BOT_TOKEN, OWNER_ID, { maxAgeSec: 3600 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'initData expired');
});

test('initData: a validly signed non-owner is rejected', async () => {
  const d = await signInitData({ auth_date: String(now()), user: JSON.stringify({ id: 1111 }) });
  const r = await validateInitData(d, TEST_BOT_TOKEN, OWNER_ID);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'not the owner');
});

test('initData: missing hash / garbage is rejected', async () => {
  assert.equal((await validateInitData('user=%7B%22id%22%3A424242%7D', TEST_BOT_TOKEN, OWNER_ID)).ok, false);
  assert.equal((await validateInitData('', TEST_BOT_TOKEN, OWNER_ID)).ok, false);
});

test('webhook secret: constant-time match, rejects missing/short', () => {
  assert.equal(validateWebhookSecret('webhook_secret_value_1234567890', 'webhook_secret_value_1234567890'), true);
  assert.equal(validateWebhookSecret('wrong', 'webhook_secret_value_1234567890'), false);
  assert.equal(validateWebhookSecret(null, 'webhook_secret_value_1234567890'), false);
  assert.equal(validateWebhookSecret('short', 'short'), false);
});

test('authenticate: bearer mini-app session works; random token fails', async () => {
  const env = makeEnv();
  const { token } = await createSession(env, 'miniapp');
  const ok = await authenticate(new Request('https://w.example/api/overview', { headers: { Authorization: `Bearer ${token}` } }), env);
  assert.equal(ok.ok, true);
  const bad = await authenticate(new Request('https://w.example/api/overview', { headers: { Authorization: `Bearer ${'a'.repeat(64)}` } }), env);
  assert.equal(bad.ok, false);
});

test('authenticate: a browser cookie cannot be used as a mini-app bearer', async () => {
  const env = makeEnv();
  const { token } = await createSession(env, 'browser');
  const r = await authenticate(new Request('https://w.example/api/overview', { headers: { Authorization: `Bearer ${token}` } }), env);
  assert.equal(r.ok, false);
});

test('authenticate: cookie session requires CSRF header and same origin for writes', async () => {
  const env = makeEnv();
  const { token } = await createSession(env, 'browser');
  const cookie = `${COOKIE_NAME}=${token}`;
  const get = await authenticate(new Request('https://w.example/api/overview', { headers: { cookie } }), env);
  assert.equal(get.ok, true);
  const noHeader = await authenticate(new Request('https://w.example/api/pause', { method: 'POST', headers: { cookie, origin: 'https://w.example' } }), env);
  assert.equal(noHeader.ok, false);
  const crossOrigin = await authenticate(new Request('https://w.example/api/pause', { method: 'POST', headers: { cookie, origin: 'https://evil.example', 'x-requested-with': 'fl-dashboard' } }), env);
  assert.equal(crossOrigin.ok, false);
  const good = await authenticate(new Request('https://w.example/api/pause', { method: 'POST', headers: { cookie, origin: 'https://w.example', 'x-requested-with': 'fl-dashboard' } }), env);
  assert.equal(good.ok, true);
});

test('login links are single-use', async () => {
  const env = makeEnv();
  const t = await issueLoginToken(env);
  assert.equal(await consumeLoginToken(env, t), true);
  assert.equal(await consumeLoginToken(env, t), false);
  assert.equal(await consumeLoginToken(env, 'f'.repeat(64)), false);
});

test('unauthenticated request gets 401 and the owner Telegram ID header is not trusted', async () => {
  const env = makeEnv();
  const r = await authenticate(new Request('https://w.example/api/overview', { headers: { 'x-telegram-user-id': OWNER_ID } }), env);
  assert.equal(r.ok, false);
  assert.equal(r.status, 401);
});

// --- Cloudflare Access JWT ---
async function makeJwt(payload: Record<string, unknown>) {
  const kp = (await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey('jwk', kp.publicKey)) as JsonWebKey;
  const header = b64urlEncode(new TextEncoder().encode(JSON.stringify({ alg: 'RS256', kid: 'k1' })));
  const body = b64urlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', kp.privateKey, new TextEncoder().encode(`${header}.${body}`)));
  return { token: `${header}.${body}.${b64urlEncode(sig)}`, keys: [{ kid: 'k1', kty: 'RSA', n: jwk.n!, e: jwk.e! }] };
}

test('Access JWT: valid owner token accepted; wrong aud/email/expired rejected', async () => {
  const team = 'arun.cloudflareaccess.com';
  const base = { aud: ['aud123'], email: 'itsdevsarun@gmail.com', exp: now() + 600, iss: `https://${team}` };
  const good = await makeJwt(base);
  assert.equal((await verifyAccessJwt(good.token, team, 'aud123', 'itsdevsarun@gmail.com', { keys: good.keys })).ok, true);
  const wrongAud = await makeJwt({ ...base, aud: ['other'] });
  assert.equal((await verifyAccessJwt(wrongAud.token, team, 'aud123', 'itsdevsarun@gmail.com', { keys: wrongAud.keys })).ok, false);
  const wrongEmail = await makeJwt({ ...base, email: 'someone@else.com' });
  assert.equal((await verifyAccessJwt(wrongEmail.token, team, 'aud123', 'itsdevsarun@gmail.com', { keys: wrongEmail.keys })).ok, false);
  const expired = await makeJwt({ ...base, exp: now() - 10 });
  assert.equal((await verifyAccessJwt(expired.token, team, 'aud123', 'itsdevsarun@gmail.com', { keys: expired.keys })).ok, false);
  // Signed by a different key than the one published.
  const other = await makeJwt(base);
  assert.equal((await verifyAccessJwt(good.token, team, 'aud123', 'itsdevsarun@gmail.com', { keys: other.keys })).ok, false);
});
