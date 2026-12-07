import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.ts';
import { acquireLock, releaseLock, runTick, jobFollowups } from '../src/jobs/scheduler.ts';
import { createSession } from '../src/auth/session.ts';
import { getSecret, listSecretsMasked, putSecret, reencryptAll } from '../src/lib/secrets.ts';
import { getSettings, setState } from '../src/lib/settings.ts';
import { b64encode } from '../src/lib/crypto.ts';
import { saveDraft, getLead } from '../src/outreach/drafts.ts';
import { approveDraft } from '../src/outreach/sender.ts';
import { groqRoute, insertLead, makeEnv, mockFetch, OWNER_ID, setSettings, telegramRoute } from './helpers.ts';
import type { Env } from '../src/env.ts';

const ctx = () => {
  const pending: Promise<unknown>[] = [];
  return { waitUntil: (p: Promise<unknown>) => pending.push(p), done: () => Promise.all(pending) };
};

async function call(env: Env, path: string, init: RequestInit & { bearer?: string } = {}) {
  const headers = new Headers(init.headers);
  if (init.bearer) headers.set('authorization', `Bearer ${init.bearer}`);
  const c = ctx();
  const res = await worker.fetch(new Request('https://fl.example.workers.dev' + path, { ...init, headers }), env, c);
  await c.done();
  return res;
}

// ---------- secrets ----------
test('secrets: encrypted at rest, masked in listings, AAD-bound, rotation works', async () => {
  const env = makeEnv();
  const masked = await putSecret(env, 'groq_api_key', 'gsk_supersecretvalue_9f2c');
  assert.match(masked, /••••9f2c$/);
  const row = await env.DB.prepare("SELECT ciphertext FROM secrets WHERE name='groq_api_key'").first<{ ciphertext: string }>();
  assert.ok(!row!.ciphertext.includes('supersecret'));
  assert.equal(await getSecret(env, 'groq_api_key'), 'gsk_supersecretvalue_9f2c');
  const list = JSON.stringify(await listSecretsMasked(env));
  assert.ok(!list.includes('supersecretvalue'), 'listing never contains plaintext');
  // Swapping ciphertext into another secret's row must fail (AAD = name).
  const r = await env.DB.prepare("SELECT ciphertext, iv, key_version, masked FROM secrets WHERE name='groq_api_key'").first<Record<string, string>>();
  await env.DB.prepare("INSERT INTO secrets (name, ciphertext, iv, key_version, masked, updated_at) VALUES ('smtp_password',?,?,?,?,?)").bind(r!.ciphertext, r!.iv, r!.key_version, r!.masked, new Date().toISOString()).run();
  await assert.rejects(getSecret(env, 'smtp_password'));
  // Rotation: old key moves to PREVIOUS, new key becomes current, then re-encrypt.
  const oldKey = env.SECRETS_ENCRYPTION_KEY!;
  env.SECRETS_ENCRYPTION_KEY = b64encode(new Uint8Array(32).fill(9));
  env.SECRETS_ENCRYPTION_KEY_PREVIOUS = oldKey;
  assert.equal(await getSecret(env, 'groq_api_key'), 'gsk_supersecretvalue_9f2c');
  const re = await reencryptAll(env);
  assert.equal(re.reencrypted, 1);
  assert.deepEqual(re.failed, ['smtp_password']);
  delete env.SECRETS_ENCRYPTION_KEY_PREVIOUS;
  assert.equal(await getSecret(env, 'groq_api_key'), 'gsk_supersecretvalue_9f2c');
});

// ---------- scheduler ----------
test('locks: only one holder at a time; expired lock can be taken over', async () => {
  const env = makeEnv();
  const t0 = new Date('2026-12-07T05:00:00Z');
  const a = await acquireLock(env, 'send', 10, t0);
  assert.ok(a);
  assert.equal(await acquireLock(env, 'send', 10, t0), null);
  assert.ok(await acquireLock(env, 'send', 10, new Date(t0.getTime() + 11 * 60_000)), 'stale lock taken over');
  await releaseLock(env, 'send', a!);
});

test('runTick twice in a row never sends the same message twice', async () => {
  const env = makeEnv(mockFetch([telegramRoute()]).fn);
  const id = await insertLead(env);
  const s = await getSettings(env);
  const d = await saveDraft(env, s, await getLead(env, id), { kind: 'initial', subject: 'Hello', body: 'Hi, I read your post about the bakery landing page and can help build it. Short call?' }, 'owner');
  await approveDraft(env, s, d.id, 'owner', 'owner');
  const t = new Date('2026-12-07T06:00:00Z');
  await runTick(env, t);
  await runTick(env, new Date(t.getTime() + 15 * 60_000));
  const rows = (await env.DB.prepare("SELECT status FROM messages WHERE direction='out'").all<{ status: string }>()).results;
  assert.deepEqual(rows.map((r) => r.status), ['dry_run']);
  const runs = await env.DB.prepare("SELECT COUNT(*) n FROM job_runs WHERE job='send'").first<{ n: number }>();
  assert.equal(runs?.n, 2);
});

test('runTick while paused skips outreach jobs and records it', async () => {
  const env = makeEnv(mockFetch([telegramRoute()]).fn);
  await setSettings(env, 'automation', { global_pause: true });
  const out = await runTick(env, new Date('2026-12-07T06:00:00Z'));
  assert.equal((out.send as Record<string, unknown>).skipped, 'global pause is on');
  assert.equal((out.discovery as Record<string, unknown>).skipped, 'global pause');
});

test('follow-ups: created after N days without reply, never after a reply, capped', async () => {
  const f = mockFetch([telegramRoute(), groqRoute(() => ({ subject: 'Following up', body: 'Hi again, just checking whether the bakery landing page is still open. Happy to help.', projects_used: [] }))]);
  const env = makeEnv(f.fn);
  await putSecret(env, 'groq_api_key', 'gsk_testkey_1234567890abcdef');
  const old = new Date(Date.now() - 6 * 86400_000).toISOString();
  const a = await insertLead(env, { status: 'sent', dedupe_key: 'a' });
  const b = await insertLead(env, { status: 'sent', dedupe_key: 'b', contact_email: 'b@b.test' });
  for (const [lead, mid] of [[a, '<a@x>'], [b, '<b@x>']]) {
    await env.DB.prepare("INSERT INTO messages (id, lead_id, direction, channel, message_id, to_addr, body_text, status, created_at, sent_at) VALUES (?, ?, 'out','email',?, 'x@x.test','pitch','sent',?,?)").bind('msg_' + lead.slice(5), lead, mid, old, old).run();
  }
  await env.DB.prepare("INSERT INTO messages (id, lead_id, direction, channel, message_id, from_addr, body_text, status, created_at, received_at) VALUES ('msg_in', ?, 'in','email','<r@x>','b@b.test','thanks','received',?,?)").bind(b, old, old).run();
  const s = await getSettings(env);
  const r = await jobFollowups(env, s, new Date());
  assert.equal(r.created, 1);
  const drafts = (await env.DB.prepare("SELECT lead_id FROM drafts WHERE kind='followup'").all<{ lead_id: string }>()).results;
  assert.deepEqual(drafts.map((d) => d.lead_id), [a]);
  const again = await jobFollowups(env, s, new Date());
  assert.equal(again.created, 0, 'open follow-up draft prevents duplicates');
});

// ---------- HTTP surface ----------
test('HTTP: API requires auth; security headers set; no secrets in error bodies', async () => {
  const env = makeEnv();
  const r = await call(env, '/api/overview');
  assert.equal(r.status, 401);
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.match(r.headers.get('content-security-policy')!, /default-src 'self'/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  const dash = await call(env, '/');
  assert.equal(dash.status, 401, 'dashboard HTML not served to anonymous visitors');
});

test('HTTP: Mini App bearer session can read overview and settings', async () => {
  const env = makeEnv();
  const { token } = await createSession(env, 'miniapp');
  const r = await call(env, '/api/overview', { bearer: token });
  assert.equal(r.status, 200);
  const body = (await r.json()) as { automation: { dry_run: boolean } };
  assert.equal(body.automation.dry_run, true);
});

test('HTTP: going live and enabling auto mode require explicit confirmation', async () => {
  const env = makeEnv();
  const { token } = await createSession(env, 'miniapp');
  const put = (body: unknown) => call(env, '/api/settings/automation', { method: 'PUT', bearer: token, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  assert.equal((await put({ dry_run: false })).status, 400);
  assert.equal((await put({ mode: 'auto' })).status, 400);
  assert.equal((await put({ dry_run: false, confirm_live: true })).status, 200);
  assert.equal((await put({ unknown_key: 1 })).status, 400);
  assert.equal((await put({ mode: 'yolo' })).status, 400);
});

test('HTTP: secret values are write-only (never returned)', async () => {
  const env = makeEnv();
  const { token } = await createSession(env, 'miniapp');
  await call(env, '/api/secrets/groq_api_key', { method: 'PUT', bearer: token, body: JSON.stringify({ value: 'gsk_writeonly_value_abcd' }) });
  const r = await call(env, '/api/integrations', { bearer: token });
  const text = await r.text();
  assert.ok(!text.includes('gsk_writeonly_value'), 'decrypted secret never sent to browser');
  assert.match(text, /••••abcd/);
});

test('HTTP: Telegram webhook rejects missing/wrong secret; accepts owner command once (dedupe)', async () => {
  const f = mockFetch([telegramRoute()]);
  const env = makeEnv(f.fn);
  const update = { update_id: 77, message: { message_id: 1, from: { id: Number(OWNER_ID) }, chat: { id: Number(OWNER_ID), type: 'private' }, text: '/pause' } };
  const bad = await call(env, '/telegram/webhook', { method: 'POST', body: JSON.stringify(update), headers: { 'x-telegram-bot-api-secret-token': 'nope' } });
  assert.equal(bad.status, 403);
  const hdr = { 'x-telegram-bot-api-secret-token': env.TELEGRAM_WEBHOOK_SECRET! };
  assert.equal((await call(env, '/telegram/webhook', { method: 'POST', body: JSON.stringify(update), headers: hdr })).status, 200);
  assert.equal((await getSettings(env)).automation.global_pause, true);
  await call(env, '/telegram/webhook', { method: 'POST', body: JSON.stringify(update), headers: hdr });
  assert.equal(f.calls.filter((c) => c.url.endsWith('/sendMessage')).length, 1, 'duplicate update ignored');
});

test('HTTP: Telegram commands from a non-owner are refused', async () => {
  const f = mockFetch([telegramRoute()]);
  const env = makeEnv(f.fn);
  const hdr = { 'x-telegram-bot-api-secret-token': env.TELEGRAM_WEBHOOK_SECRET! };
  await call(env, '/telegram/webhook', { method: 'POST', headers: hdr, body: JSON.stringify({ update_id: 5, message: { message_id: 1, from: { id: 999 }, chat: { id: 999, type: 'private' }, text: '/pause' } }) });
  assert.equal((await getSettings(env)).automation.global_pause, false);
  assert.match(f.calls[0].body, /private bot/);
  // Callback button pressed by a stranger:
  await call(env, '/telegram/webhook', { method: 'POST', headers: hdr, body: JSON.stringify({ update_id: 6, callback_query: { id: 'cb1', from: { id: 999 }, data: 'cf:drf_x' } }) });
  assert.match(f.calls[1].body, /Not allowed/);
});

test('HTTP: Telegram approve button needs a confirm step; repeated presses queue once', async () => {
  const f = mockFetch([telegramRoute()]);
  const env = makeEnv(f.fn);
  const id = await insertLead(env);
  const s = await getSettings(env);
  const d = await saveDraft(env, s, await getLead(env, id), { kind: 'initial', subject: 'Hello', body: 'Hi, I read your post about the bakery landing page and can help build it. Short call?' }, 'owner');
  const hdr = { 'x-telegram-bot-api-secret-token': env.TELEGRAM_WEBHOOK_SECRET! };
  const press = (uid: number, cb: string, data: string) => call(env, '/telegram/webhook', { method: 'POST', headers: hdr, body: JSON.stringify({ update_id: uid, callback_query: { id: cb, from: { id: Number(OWNER_ID) }, data, message: { message_id: 1, chat: { id: Number(OWNER_ID) } } } }) });
  await press(10, 'c1', `ap:${d.id}`);
  let n = await env.DB.prepare('SELECT COUNT(*) n FROM messages').first<{ n: number }>();
  assert.equal(n?.n, 0, 'preview only, nothing queued yet');
  await press(11, 'c2', `cf:${d.id}`);
  await press(12, 'c3', `cf:${d.id}`);
  n = await env.DB.prepare('SELECT COUNT(*) n FROM messages').first<{ n: number }>();
  assert.equal(n?.n, 1);
});

test('HTTP: one-click unsubscribe link suppresses the address', async () => {
  const env = makeEnv(mockFetch([telegramRoute()]).fn);
  await setState(env, 'public_base_url', 'https://fl.example.workers.dev');
  const id = await insertLead(env, { status: 'sent' });
  const s = await getSettings(env);
  const d = await saveDraft(env, s, await getLead(env, id), { kind: 'followup', subject: 'x', body: 'Hi again about the bakery landing page, still happy to help if useful.' }, 'owner');
  const link = d.body.match(/https:\/\/fl\.example\.workers\.dev(\/u\/[A-Za-z0-9._-]+)/)![1];
  assert.equal((await call(env, link)).status, 200);
  assert.equal((await getLead(env, id)).status, 'sent', 'GET only shows a confirmation page');
  assert.equal((await call(env, link, { method: 'POST', body: 'List-Unsubscribe=One-Click' })).status, 200);
  assert.equal((await getLead(env, id)).status, 'opted_out');
});
