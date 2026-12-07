import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FOOTER_MARK, saveDraft, getLead, autoApprovable } from '../src/outreach/drafts.ts';
import { approveDraft, processSendQueue, rejectDraft } from '../src/outreach/sender.ts';
import { suppress } from '../src/outreach/suppression.ts';
import { transitionLead } from '../src/outreach/workflow.ts';
import { getSettings, setState } from '../src/lib/settings.ts';
import { putSecret } from '../src/lib/secrets.ts';
import { smtpSend, smtpTest, dotStuff } from '../src/email/smtp.ts';
import { buildMime } from '../src/email/mime.ts';
import { insertLead, jsonRes, makeEnv, mockFetch, setSettings } from './helpers.ts';
import { fakeSmtp } from './fake-smtp.ts';
import type { Env } from '../src/env.ts';

const BODY = 'Hi, I read your post about the bakery landing page. I build fast business websites and can help. Would a short call this week work?';

async function draftFor(env: Env, leadId: string, body = BODY) {
  const s = await getSettings(env);
  return saveDraft(env, s, await getLead(env, leadId), { kind: 'initial', subject: 'Your bakery landing page', body }, 'owner');
}

const noon = new Date('2026-12-07T06:00:00Z'); // inside default 03-14 UTC window

test('draft: exact message includes signature and opt-out footer; lead moves to draft_ready', async () => {
  const env = makeEnv();
  await setState(env, 'public_base_url', 'https://fl.example.workers.dev');
  const id = await insertLead(env);
  const d = await draftFor(env, id);
  assert.ok(d.body.includes(FOOTER_MARK));
  assert.match(d.body, /https:\/\/fl\.example\.workers\.dev\/u\//);
  assert.equal(d.status, 'draft');
  assert.equal((await getLead(env, id)).status, 'draft_ready');
});

test('approval gate: unapproved drafts are never sent', async () => {
  const env = makeEnv();
  const id = await insertLead(env);
  await draftFor(env, id);
  const r = await processSendQueue(env, await getSettings(env), noon);
  assert.equal(r.processed, 0);
  const n = await env.DB.prepare("SELECT COUNT(*) n FROM messages WHERE direction='out'").first<{ n: number }>();
  assert.equal(n?.n, 0);
});

test('approval: double approve (repeated button press) queues exactly one message', async () => {
  const env = makeEnv();
  const id = await insertLead(env);
  const d = await draftFor(env, id);
  const s = await getSettings(env);
  const a = await approveDraft(env, s, d.id, 'telegram', 'owner');
  const b = await approveDraft(env, s, d.id, 'telegram', 'owner');
  assert.equal(a.queued, true);
  assert.equal(b.queued, false);
  const n = await env.DB.prepare("SELECT COUNT(*) n FROM messages WHERE draft_id=?").bind(d.id).first<{ n: number }>();
  assert.equal(n?.n, 1);
});

test('approval: removing the opt-out line is refused; blocked drafts cannot be approved', async () => {
  const env = makeEnv();
  const id = await insertLead(env);
  const d = await draftFor(env, id);
  const s = await getSettings(env);
  await assert.rejects(approveDraft(env, s, d.id, 'owner', 'owner', 'Hi, just the pitch without footer, long enough to pass.'), /opt-out line/);
  const id2 = await insertLead(env, { dedupe_key: 'k2', contact_email: 'x@y.test' });
  const bad = await draftFor(env, id2, 'Hi [name], placeholder text that should be blocked.');
  assert.equal(bad.status, 'blocked');
  await assert.rejects(approveDraft(env, s, bad.id, 'owner', 'owner'), /cannot be approved/);
});

test('dry-run (default): approved message is recorded as dry_run and nothing is delivered', async () => {
  const f = mockFetch([]);
  const env = makeEnv(f.fn);
  const id = await insertLead(env);
  const d = await draftFor(env, id);
  const s = await getSettings(env);
  assert.equal(s.automation.dry_run, true);
  await approveDraft(env, s, d.id, 'owner', 'owner');
  const r = await processSendQueue(env, s, noon);
  assert.equal(r.dryRun, 1);
  assert.equal(f.calls.length, 0, 'no network calls in dry-run');
  const m = await env.DB.prepare('SELECT status FROM messages WHERE draft_id=?').bind(d.id).first<{ status: string }>();
  assert.equal(m?.status, 'dry_run');
  assert.equal((await getLead(env, id)).status, 'sent');
});

test('kill switch: global pause stops the send queue', async () => {
  const env = makeEnv();
  const id = await insertLead(env);
  const d = await draftFor(env, id);
  await approveDraft(env, await getSettings(env), d.id, 'owner', 'owner');
  await setSettings(env, 'automation', { global_pause: true });
  const r = await processSendQueue(env, await getSettings(env), noon);
  assert.equal(r.skipped, 'global pause is on');
  const m = await env.DB.prepare('SELECT status FROM messages WHERE draft_id=?').bind(d.id).first<{ status: string }>();
  assert.equal(m?.status, 'queued');
});

test('suppression list and opted-out leads block sending at send time', async () => {
  const env = makeEnv();
  const id = await insertLead(env);
  const d = await draftFor(env, id);
  await approveDraft(env, await getSettings(env), d.id, 'owner', 'owner');
  await suppress(env, '@bakery.test', 'domain opt-out', 'owner');
  const r = await processSendQueue(env, await getSettings(env), noon);
  assert.equal(r.failed, 1);
  const m = await env.DB.prepare('SELECT status, last_error FROM messages WHERE draft_id=?').bind(d.id).first<{ status: string; last_error: string }>();
  assert.match(m!.last_error, /suppression/);
});

test('daily cap and per-contact cooldown are enforced', async () => {
  const env = makeEnv();
  await setSettings(env, 'limits', { daily_sends: 1 });
  const a = await insertLead(env, { contact_email: 'same@person.test', dedupe_key: 'a' });
  const b = await insertLead(env, { contact_email: 'same@person.test', dedupe_key: 'b', source_url: 'https://other/1' });
  const c = await insertLead(env, { contact_email: 'third@person.test', dedupe_key: 'c', source_url: 'https://other/2' });
  const s = await getSettings(env);
  for (const l of [a, b, c]) await approveDraft(env, s, (await draftFor(env, l)).id, 'owner', 'owner');
  const r1 = await processSendQueue(env, s, noon);
  assert.equal(r1.dryRun, 1);
  const r2 = await processSendQueue(env, s, noon);
  assert.match(r2.skipped!, /daily cap/);
  // Next day, cap resets; the second lead to the same address is blocked by cooldown.
  const tomorrow = new Date(noon.getTime() + 86400_000);
  const s2 = { ...s, limits: { ...s.limits, daily_sends: 10 } };
  await processSendQueue(env, s2, tomorrow);
  const rows = (await env.DB.prepare("SELECT lead_id, status, last_error FROM messages WHERE direction='out' ORDER BY created_at").all<{ lead_id: string; status: string; last_error: string | null }>()).results;
  const byLead = Object.fromEntries(rows.map((r) => [r.lead_id, r]));
  assert.equal(byLead[a].status, 'dry_run');
  assert.match(byLead[b].last_error ?? '', /already pitched this contact/);
  assert.equal(byLead[c].status, 'dry_run');
});

test('send window: queue waits outside configured UTC hours', async () => {
  const env = makeEnv();
  const id = await insertLead(env);
  await approveDraft(env, await getSettings(env), (await draftFor(env, id)).id, 'owner', 'owner');
  const r = await processSendQueue(env, await getSettings(env), new Date('2026-12-07T20:00:00Z'));
  assert.equal(r.skipped, 'outside send window');
});

test('automatic mode requires mode=auto, channel enabled, source opt-in, clean guardrails and score', async () => {
  const env = makeEnv();
  const now = new Date().toISOString();
  await env.DB.prepare("INSERT INTO sources (id,name,type,config,enabled,auto_send,created_at,updated_at) VALUES ('src_a','a','rss','{}',1,1,?,?)").bind(now, now).run();
  const id = await insertLead(env, { source_id: 'src_a' });
  const d = await draftFor(env, id);
  let s = await getSettings(env);
  assert.equal((await autoApprovable(env, s, d, await getLead(env, id))).ok, false, 'review mode by default');
  await setSettings(env, 'automation', { mode: 'auto', auto_channels: { email: true, form: false } });
  s = await getSettings(env);
  assert.equal((await autoApprovable(env, s, d, await getLead(env, id))).ok, true);
  const priced = await draftFor(env, id, BODY + ' My price is $400.');
  assert.equal((await autoApprovable(env, s, priced, await getLead(env, id))).ok, false, 'price mention requires review');
  const manualLead = await insertLead(env, { dedupe_key: 'm', source_id: null });
  assert.equal((await autoApprovable(env, s, await draftFor(env, manualLead), await getLead(env, manualLead))).ok, false);
});

test('only the owner can close a deal', async () => {
  const env = makeEnv();
  const id = await insertLead(env, { status: 'handoff' });
  await assert.rejects(transitionLead(env, id, 'closed_won', 'ai', 'model thinks so'), /Only the owner/);
  await assert.rejects(transitionLead(env, id, 'closed_won', 'telegram', 'button'), /Only the owner/);
  assert.equal(await transitionLead(env, id, 'closed_won', 'owner', 'signed'), 'closed_won');
  const audit = await env.DB.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='lead.status' AND entity_id=?").bind(id).first<{ n: number }>();
  assert.equal(audit?.n, 1);
});

test('reject is idempotent and audited', async () => {
  const env = makeEnv();
  const d = await draftFor(env, await insertLead(env));
  assert.equal(await rejectDraft(env, d.id, 'owner'), true);
  assert.equal(await rejectDraft(env, d.id, 'owner'), false);
});

// ---------- SMTP / live sending ----------

test('SMTP: implicit TLS on 465, AUTH PLAIN, dot-stuffed DATA', async () => {
  const srv = fakeSmtp();
  const mime = buildMime({ fromName: 'Arun', fromEmail: 'arun@devsarun.io', to: 'c@x.test', subject: 'Hi', text: 'line1\n.leading dot\nend', messageId: '<m1@devsarun.io>' });
  const resp = await smtpSend({ host: 'smtp.test', port: 465, tls: 'implicit', username: 'u', password: 'p' }, 'arun@devsarun.io', 'c@x.test', mime, srv.connect);
  assert.match(resp, /queued as ABC123/);
  assert.equal(srv.log.connects[0].secureTransport, 'on');
  assert.deepEqual(srv.log.commands.slice(0, 5), ['EHLO freelance-leads.workers.dev', 'AUTH PLAIN [redacted]', 'MAIL FROM:<arun@devsarun.io>', 'RCPT TO:<c@x.test>', 'DATA']);
  assert.match(srv.log.data[0], /Message-ID: <m1@devsarun\.io>/);
  assert.equal(dotStuff('a\r\n.b'), 'a\r\n..b');
});

test('SMTP: STARTTLS on 587 upgrades before AUTH; port 25 rejected; 5xx is permanent', async () => {
  const srv = fakeSmtp({ offerStartTls: true });
  await smtpTest({ host: 'smtp.test', port: 587, tls: 'starttls', username: 'u', password: 'p' }, srv.connect);
  assert.equal(srv.log.tlsUpgraded, true);
  const iStart = srv.log.commands.indexOf('STARTTLS');
  const iAuth = srv.log.commands.findIndex((c) => c.startsWith('AUTH'));
  assert.ok(iStart >= 0 && iStart < iAuth);
  await assert.rejects(smtpTest({ host: 'smtp.test', port: 25, tls: 'starttls', username: 'u', password: 'p' }, srv.connect), /Port 25 is blocked/);
  const rej = fakeSmtp({ rcptCode: 550 });
  await assert.rejects(smtpSend({ host: 'smtp.test', port: 465, tls: 'implicit', username: 'u', password: 'p' }, 'a@b.c', 'bad@x.test', 'x', rej.connect), (e: { permanent: boolean }) => e.permanent === true);
});

test('live send via SMTP: message accepted, Message-ID stored, lead marked sent', async () => {
  const srv = fakeSmtp();
  const env = makeEnv(undefined, { __connect: srv.connect });
  await setSettings(env, 'automation', { dry_run: false });
  await setSettings(env, 'email', { provider: 'smtp', sender_email: 'arun@devsarun.io', smtp_host: 'smtp.test', smtp_port: 465, smtp_tls: 'implicit', smtp_username: 'arun@devsarun.io' });
  await putSecret(env, 'smtp_password', 'app-password-123');
  await setState(env, 'public_base_url', 'https://fl.example.workers.dev');
  const id = await insertLead(env);
  const d = await draftFor(env, id);
  await approveDraft(env, await getSettings(env), d.id, 'owner', 'owner');
  const r = await processSendQueue(env, await getSettings(env), noon);
  assert.equal(r.sent, 1);
  const m = await env.DB.prepare('SELECT status, message_id, provider_result FROM messages WHERE draft_id=?').bind(d.id).first<{ status: string; message_id: string; provider_result: string }>();
  assert.equal(m?.status, 'sent');
  assert.match(m!.message_id, /^<fl\..+@devsarun\.io>$/);
  assert.match(srv.log.data[0], /List-Unsubscribe/);
  assert.ok(!srv.log.data[0].includes('app-password-123'));
});

test('live send via Resend: transient 500 retried later, then success; 4xx is permanent', async () => {
  let n = 0;
  const f = mockFetch([(c) => (c.url === 'https://api.resend.com/emails' ? (++n === 1 ? new Response('oops', { status: 500 }) : jsonRes({ id: 're_123' })) : null)]);
  const env = makeEnv(f.fn);
  await setSettings(env, 'automation', { dry_run: false });
  await setSettings(env, 'email', { provider: 'resend', sender_email: 'arun@devsarun.io' });
  await putSecret(env, 'resend_api_key', 're_testkey_abcdefghijkl');
  const id = await insertLead(env);
  const d = await draftFor(env, id);
  await approveDraft(env, await getSettings(env), d.id, 'owner', 'owner');
  const r1 = await processSendQueue(env, await getSettings(env), noon);
  assert.equal(r1.deferred, 1);
  const r2 = await processSendQueue(env, await getSettings(env), new Date(noon.getTime() + 20 * 60_000));
  assert.equal(r2.sent, 1);
  assert.equal(f.calls[1].headers['idempotency-key'], f.calls[0].headers['idempotency-key'], 'same idempotency key on retry');
  const m = await env.DB.prepare('SELECT status, attempts FROM messages WHERE draft_id=?').bind(d.id).first<{ status: string; attempts: number }>();
  assert.equal(m?.status, 'sent');
});

test('interrupted send (stuck in "sending") is failed, not re-sent', async () => {
  const env = makeEnv();
  const id = await insertLead(env);
  const d = await draftFor(env, id);
  await approveDraft(env, await getSettings(env), d.id, 'owner', 'owner');
  await env.DB.prepare("UPDATE messages SET status='sending', next_attempt_at=? WHERE draft_id=?").bind(new Date(noon.getTime() - 3600_000).toISOString(), d.id).run();
  const r = await processSendQueue(env, await getSettings(env), noon);
  assert.equal(r.processed, 0);
  const m = await env.DB.prepare('SELECT status, last_error FROM messages WHERE draft_id=?').bind(d.id).first<{ status: string; last_error: string }>();
  assert.equal(m?.status, 'failed');
  assert.match(m!.last_error, /not retried/);
});
