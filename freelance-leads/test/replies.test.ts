import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRawEmail } from '../src/email/inbound.ts';
import { handleInboundEmail } from '../src/outreach/replies.ts';
import { unsubscribeToken, verifyUnsubscribeToken, isSuppressed } from '../src/outreach/suppression.ts';
import { getLead } from '../src/outreach/drafts.ts';
import { getSettings } from '../src/lib/settings.ts';
import { putSecret } from '../src/lib/secrets.ts';
import { groqRoute, insertLead, makeEnv, mockFetch, telegramRoute } from './helpers.ts';
import type { Env } from '../src/env.ts';

async function seedSent(env: Env, leadId: string, messageId = '<fl.out1@devsarun.io>', to = 'client@bakery.test') {
  const now = new Date().toISOString();
  await env.DB.prepare("INSERT INTO drafts (id, lead_id, kind, channel, to_address, subject, body, status, created_at, updated_at) VALUES ('drf_1', ?, 'followup', 'email', ?, 's', 'b', 'queued', ?, ?)").bind(leadId, to, now, now).run();
  await env.DB.prepare("INSERT INTO messages (id, lead_id, direction, channel, message_id, to_addr, subject, body_text, status, created_at, sent_at) VALUES ('msg_out1', ?, 'out', 'email', ?, ?, 'Your bakery landing page', 'pitch', 'sent', ?, ?)").bind(leadId, messageId, to, now, now).run();
  await env.DB.prepare("INSERT INTO messages (id, lead_id, draft_id, direction, channel, to_addr, subject, body_text, status, created_at) VALUES ('msg_q', ?, 'drf_1', 'out', 'email', ?, 'follow', 'b', 'queued', ?)").bind(leadId, to, now).run();
}

function rawEmail(opts: { from?: string; inReplyTo?: string; body: string; subject?: string; extraHeaders?: string; contentType?: string }) {
  const headers = [
    `From: Client <${opts.from ?? 'client@bakery.test'}>`,
    'To: replies@devsarun.io',
    `Subject: ${opts.subject ?? 'Re: Your bakery landing page'}`,
    `Message-ID: <in.${Math.random().toString(16).slice(2)}@mail.test>`,
    opts.inReplyTo ? `In-Reply-To: ${opts.inReplyTo}` : '',
    opts.extraHeaders ?? '',
    'MIME-Version: 1.0',
    `Content-Type: ${opts.contentType ?? 'text/plain; charset=utf-8'}`,
  ].filter(Boolean);
  return headers.join('\r\n') + '\r\n\r\n' + opts.body;
}

test('parseRawEmail: multipart/alternative with quoted-printable and base64, quoted history stripped', () => {
  const raw = [
    'From: "J" <j@x.test>', 'Subject: =?UTF-8?B?UmU6IEhlbGxv?=', 'Message-ID: <a@b>', 'In-Reply-To: <fl.1@devsarun.io>', 'References: <fl.0@devsarun.io> <fl.1@devsarun.io>',
    'Content-Type: multipart/alternative; boundary="XX"', '', '--XX', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable', '',
    'Yes, interested =E2=9C=85 what=\r\n is next?', '', 'On Mon, Arun wrote:', '> old pitch', '--XX', 'Content-Type: text/html', 'Content-Transfer-Encoding: base64', '', btoa('<p>html</p>'), '--XX--',
  ].join('\r\n');
  const p = parseRawEmail(raw);
  assert.equal(p.subject, 'Re: Hello');
  assert.equal(p.inReplyTo, '<fl.1@devsarun.io>');
  assert.deepEqual(p.references, ['<fl.0@devsarun.io>', '<fl.1@devsarun.io>']);
  assert.equal(p.newText, 'Yes, interested ✅ what is next?');
  assert.equal(p.from, 'j@x.test');
});

test('opt-out reply: suppressed, lead opted_out, pending follow-up cancelled, NO AI call', async () => {
  const f = mockFetch([telegramRoute()]);
  const env = makeEnv(f.fn);
  const id = await insertLead(env, { status: 'sent' });
  await seedSent(env, id);
  const r = await handleInboundEmail(env, await getSettings(env), rawEmail({ inReplyTo: '<fl.out1@devsarun.io>', body: 'Please remove me from your list.' }));
  assert.equal(r.kind, 'reply');
  assert.equal((await getLead(env, id)).status, 'opted_out');
  assert.equal(await isSuppressed(env, 'client@bakery.test'), true);
  const q = await env.DB.prepare("SELECT status FROM messages WHERE id='msg_q'").first<{ status: string }>();
  assert.equal(q?.status, 'failed');
  assert.equal(f.calls.filter((c) => c.url.includes('groq')).length, 0);
});

test('interested reply: matched by In-Reply-To, follow-ups stopped, handoff created, Telegram notified', async () => {
  const f = mockFetch([
    telegramRoute(),
    groqRoute((u) => (u.includes('Classify the inbound reply')
      ? { classification: 'interested', confidence: 0.9, summary: 'Wants to start', questions_asked: [], budget_mentioned: '', timeline_mentioned: '', mentions_binding_terms: false, suggested_questions: [] }
      : { requirements: 'Landing page', budget: '', timeline: '', conversation_summary: 'Client wants to proceed', unresolved_questions: ['Pages?'], suggested_next_action: 'Book a call' })),
  ]);
  const env = makeEnv(f.fn);
  await putSecret(env, 'groq_api_key', 'gsk_testkey_1234567890abcdef');
  const id = await insertLead(env, { status: 'sent' });
  await seedSent(env, id);
  await handleInboundEmail(env, await getSettings(env), rawEmail({ inReplyTo: '<fl.out1@devsarun.io>', body: 'Yes! Let us talk.' }));
  const lead = await getLead(env, id);
  assert.equal(lead.status, 'handoff');
  const h = await env.DB.prepare('SELECT summary, notified_telegram FROM handoffs WHERE lead_id=?').bind(id).first<{ summary: string; notified_telegram: number }>();
  const sum = JSON.parse(h!.summary);
  assert.equal(sum.label, 'Interested / Ready for human discussion');
  assert.equal(sum.budget, '', 'budget not invented');
  assert.equal(h!.notified_telegram, 1);
  const tgMsg = f.calls.find((c) => c.url.endsWith('/sendMessage'))!;
  assert.match(tgMsg.body, /Interested \/ Ready for human discussion/);
  assert.doesNotMatch(tgMsg.body, /Deal closed/i);
  const fu = await env.DB.prepare("SELECT status FROM drafts WHERE id='drf_1'").first<{ status: string }>();
  assert.equal(fu?.status, 'superseded');
});

test('reply matched by sender address when headers are missing; unknown sender stored as unmatched', async () => {
  const f = mockFetch([telegramRoute(), groqRoute(() => ({ classification: 'not_interested', confidence: 0.9, summary: 'no' }))]);
  const env = makeEnv(f.fn);
  await putSecret(env, 'groq_api_key', 'gsk_testkey_1234567890abcdef');
  const id = await insertLead(env, { status: 'sent' });
  await seedSent(env, id);
  await handleInboundEmail(env, await getSettings(env), rawEmail({ body: 'No thanks, we hired someone.' }));
  assert.equal((await getLead(env, id)).status, 'not_interested');
  const r = await handleInboundEmail(env, await getSettings(env), rawEmail({ from: 'stranger@else.test', body: 'who are you' }));
  assert.equal(r.kind, 'unmatched');
});

test('duplicate delivery of the same Message-ID is ignored', async () => {
  const env = makeEnv(mockFetch([telegramRoute()]).fn);
  const id = await insertLead(env, { status: 'sent' });
  await seedSent(env, id);
  const raw = rawEmail({ inReplyTo: '<fl.out1@devsarun.io>', body: 'stop' });
  await handleInboundEmail(env, await getSettings(env), raw);
  const again = await handleInboundEmail(env, await getSettings(env), raw);
  assert.equal(again.kind, 'duplicate');
});

test('bounce: original message marked bounced and recipient suppressed', async () => {
  const env = makeEnv(mockFetch([telegramRoute()]).fn);
  const id = await insertLead(env, { status: 'sent' });
  await seedSent(env, id);
  const raw = [
    'From: MAILER-DAEMON@mx.test', 'Subject: Undelivered Mail Returned to Sender', 'Message-ID: <b1@mx.test>',
    'Content-Type: multipart/report; report-type=delivery-status; boundary="B"', '', '--B', 'Content-Type: text/plain', '', 'Delivery failed', '--B',
    'Content-Type: message/delivery-status', '', 'Final-Recipient: rfc822; client@bakery.test', 'Status: 5.1.1', '--B', 'Content-Type: text/rfc822-headers', '', 'Message-ID: <fl.out1@devsarun.io>', '--B--',
  ].join('\r\n');
  const r = await handleInboundEmail(env, await getSettings(env), raw);
  assert.equal(r.kind, 'bounce');
  const m = await env.DB.prepare("SELECT status FROM messages WHERE id='msg_out1'").first<{ status: string }>();
  assert.equal(m?.status, 'bounced');
  assert.equal(await isSuppressed(env, 'client@bakery.test'), true);
});

test('unsubscribe token: valid round-trip, tampering rejected', async () => {
  const env = makeEnv();
  const t = await unsubscribeToken(env, 'lead_abc', 'Client@Bakery.test');
  assert.deepEqual(await verifyUnsubscribeToken(env, t), { leadId: 'lead_abc', email: 'client@bakery.test' });
  const [p, s] = t.split('.');
  const forged = btoa('lead_abc|victim@x.test').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  assert.equal(await verifyUnsubscribeToken(env, `${forged}.${s}`), null);
  assert.equal(await verifyUnsubscribeToken(env, `${p}.AAAAAAAAAAAAAAAAAAAAAAAA`), null);
});
