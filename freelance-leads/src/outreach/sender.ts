import type { Actor, Env } from '../env.ts';
import { checkOutbound } from '../ai/guard.ts';
import { newMessageId } from '../email/mime.ts';
import { deliver, outboundConfigured } from '../email/transport.ts';
import { submitForm } from '../forms/forms.ts';
import { audit } from '../lib/audit.ts';
import { HttpError } from '../lib/http.ts';
import type { Settings } from '../lib/settings.ts';
import { newId, nowIso, safeJson, utcDay } from '../lib/util.ts';
import { allowedHosts, FOOTER_MARK, getDraft, getLead, publicBaseUrl, type DraftRow } from './drafts.ts';
import { isSuppressed } from './suppression.ts';
import { STOPPED, transitionLead } from './workflow.ts';

/** Owner (dashboard or Telegram) or auto rules approve a draft, which queues it. Idempotent. */
export async function approveDraft(env: Env, s: Settings, draftId: string, actor: Actor, by: 'owner' | 'auto', editedBody?: string, editedSubject?: string): Promise<{ queued: boolean; message: string }> {
  const d = await getDraft(env, draftId);
  if (d.status === 'queued' || d.status === 'sent' || d.status === 'sending') return { queued: false, message: `Draft is already ${d.status}` };
  if (d.status !== 'draft' && d.status !== 'approved') throw new HttpError(409, `Draft is ${d.status} and cannot be approved`);
  if (d.channel === 'manual') throw new HttpError(409, 'Manual drafts are copied and submitted by you; mark them sent manually');
  const lead = await getLead(env, d.lead_id);
  if (lead.status === 'opted_out') throw new HttpError(409, 'Lead opted out');
  if (STOPPED.has(lead.status) && !(d.kind === 'reply' && lead.status === 'handoff')) throw new HttpError(409, `Lead is ${lead.status}`);

  let body = editedBody ?? d.body;
  const subject = editedSubject ?? d.subject ?? '';
  if (!body.includes(FOOTER_MARK)) throw new HttpError(400, 'The opt-out line was removed; it must stay in the message');
  const check = checkOutbound(body, await allowedHosts(env, lead, await publicBaseUrl(env)));
  if (check.blocking.length) throw new HttpError(400, `Cannot approve: ${check.blocking.join('; ')}`);
  if (by === 'auto' && !check.ok) throw new HttpError(409, 'Needs owner review');
  body = body.slice(0, 20_000);

  const now = nowIso();
  const res = await env.DB.prepare("UPDATE drafts SET status='queued', body=?, subject=?, approved_by=?, approved_at=?, updated_at=? WHERE id=? AND status IN ('draft','approved')")
    .bind(body, subject, by, now, now, d.id)
    .run();
  if ((res.meta.changes ?? 0) !== 1) return { queued: false, message: 'Draft was already processed' };
  // UNIQUE(draft_id) makes this idempotent even under repeated button presses.
  await env.DB.prepare(
    `INSERT INTO messages (id, lead_id, draft_id, direction, channel, to_addr, subject, body_text, status, created_at, next_attempt_at, in_reply_to)
     VALUES (?,?,?,'out',?,?,?,?,'queued',?,?,?) ON CONFLICT(draft_id) DO NOTHING`,
  )
    .bind(newId('msg'), d.lead_id, d.id, d.channel, d.to_address, subject, body, now, now, d.in_reply_to)
    .run();
  await audit(env, actor, 'draft.approved', 'draft', d.id, { by, edited: editedBody !== undefined, review_notes: check.review });
  if (['draft_ready', 'approved', 'failed', 'sent', 'replied', 'interested'].includes(lead.status) && d.kind === 'initial') {
    await transitionLead(env, lead.id, 'queued', actor, 'draft approved');
  }
  return { queued: true, message: s.automation.dry_run ? 'Queued (dry-run: nothing will actually be sent)' : 'Queued for sending' };
}

export async function rejectDraft(env: Env, draftId: string, actor: Actor, reason = ''): Promise<boolean> {
  const now = nowIso();
  const res = await env.DB.prepare("UPDATE drafts SET status='rejected', updated_at=? WHERE id=? AND status IN ('draft','approved','blocked')").bind(now, draftId).run();
  const ok = (res.meta.changes ?? 0) === 1;
  if (ok) await audit(env, actor, 'draft.rejected', 'draft', draftId, { reason });
  return ok;
}

export async function sentToday(env: Env): Promise<number> {
  const day = utcDay();
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE direction='out' AND status IN ('sent','dry_run','sending') AND substr(COALESCE(sent_at, created_at),1,10)=?").bind(day).first<{ n: number }>();
  return r?.n ?? 0;
}

interface QueuedMsg {
  id: string;
  lead_id: string;
  draft_id: string;
  channel: string;
  to_addr: string | null;
  subject: string | null;
  body_text: string;
  attempts: number;
  in_reply_to: string | null;
}

export interface SendRunResult {
  processed: number;
  sent: number;
  dryRun: number;
  failed: number;
  deferred: number;
  skipped: string | null;
}

function inWindow(s: Settings, now: Date): boolean {
  const h = now.getUTCHours();
  const a = s.schedule.send_window_start_utc;
  const b = s.schedule.send_window_end_utc;
  return a <= b ? h >= a && h < b : h >= a || h < b;
}

/** Process a small batch of queued messages. Safe to run concurrently (claims rows atomically). */
export async function processSendQueue(env: Env, s: Settings, now = new Date(), opts: { ignoreWindow?: boolean } = {}): Promise<SendRunResult> {
  const out: SendRunResult = { processed: 0, sent: 0, dryRun: 0, failed: 0, deferred: 0, skipped: null };
  if (s.automation.global_pause) return { ...out, skipped: 'global pause is on' };
  if (!opts.ignoreWindow && !inWindow(s, now)) return { ...out, skipped: 'outside send window' };

  // Recover rows stuck in 'sending' (Worker evicted mid-send). Outcome is
  // unknown, so we do NOT retry automatically: that could double-send.
  const stale = new Date(now.getTime() - 10 * 60_000).toISOString();
  await env.DB.prepare("UPDATE messages SET status='failed', last_error='send outcome unknown (worker interrupted); not retried to avoid duplicates' WHERE direction='out' AND status='sending' AND COALESCE(next_attempt_at, created_at) < ?").bind(stale).run();

  let remaining = Math.max(0, s.limits.daily_sends - (await sentToday(env)));
  if (remaining === 0) return { ...out, skipped: `daily cap of ${s.limits.daily_sends} reached` };
  const limit = Math.min(remaining, s.limits.per_run_sends);
  const { results } = await env.DB.prepare("SELECT * FROM messages WHERE direction='out' AND status='queued' AND COALESCE(next_attempt_at,'') <= ? ORDER BY created_at LIMIT ?")
    .bind(now.toISOString(), limit)
    .all<QueuedMsg>();

  for (const m of results) {
    const claim = await env.DB.prepare("UPDATE messages SET status='sending', next_attempt_at=? WHERE id=? AND status='queued'").bind(now.toISOString(), m.id).run();
    if ((claim.meta.changes ?? 0) !== 1) continue;
    out.processed++;
    const r = await sendOne(env, s, m, now);
    if (r === 'sent') out.sent++;
    else if (r === 'dry_run') out.dryRun++;
    else if (r === 'deferred') out.deferred++;
    else out.failed++;
    remaining--;
    if (remaining <= 0) break;
  }
  return out;
}

async function fail(env: Env, m: QueuedMsg, reason: string, permanent: boolean, s: Settings, now: Date): Promise<'failed' | 'deferred'> {
  const attempts = m.attempts + 1;
  if (!permanent && attempts < s.limits.send_retry_max) {
    const next = new Date(now.getTime() + 15 * 60_000 * 2 ** (attempts - 1)).toISOString();
    await env.DB.prepare("UPDATE messages SET status='queued', attempts=?, last_error=?, next_attempt_at=? WHERE id=?").bind(attempts, reason.slice(0, 300), next, m.id).run();
    await audit(env, 'system', 'send.retry_scheduled', 'message', m.id, { attempts, reason, next });
    return 'deferred';
  }
  await env.DB.batch([
    env.DB.prepare("UPDATE messages SET status='failed', attempts=?, last_error=? WHERE id=?").bind(attempts, reason.slice(0, 300), m.id),
    env.DB.prepare("UPDATE drafts SET status='failed', updated_at=? WHERE id=?").bind(nowIso(), m.draft_id),
  ]);
  await audit(env, 'system', 'send.failed', 'message', m.id, { attempts, reason });
  const lead = await getLead(env, m.lead_id).catch(() => null);
  if (lead && lead.status === 'queued') await transitionLead(env, lead.id, 'failed', 'system', reason.slice(0, 200)).catch(() => undefined);
  return 'failed';
}

async function block(env: Env, m: QueuedMsg, reason: string): Promise<'failed'> {
  await env.DB.batch([
    env.DB.prepare("UPDATE messages SET status='failed', last_error=? WHERE id=?").bind(`blocked: ${reason}`, m.id),
    env.DB.prepare("UPDATE drafts SET status='blocked', updated_at=? WHERE id=?").bind(nowIso(), m.draft_id),
  ]);
  await audit(env, 'system', 'send.blocked', 'message', m.id, { reason });
  return 'failed';
}

async function sendOne(env: Env, s: Settings, m: QueuedMsg, now: Date): Promise<'sent' | 'dry_run' | 'failed' | 'deferred'> {
  const lead = await getLead(env, m.lead_id).catch(() => null);
  const d: DraftRow | null = await getDraft(env, m.draft_id).catch(() => null);
  if (!lead || !d) return block(env, m, 'lead or draft deleted');
  if (d.status !== 'queued' || !d.approved_by) return block(env, m, 'draft is not approved');
  if (lead.status === 'opted_out') return block(env, m, 'lead opted out');
  const replyOk = d.kind === 'reply' && ['replied', 'interested', 'handoff'].includes(lead.status);
  if (STOPPED.has(lead.status) && !replyOk) return block(env, m, `lead is ${lead.status}`);
  if (d.kind === 'followup') {
    const inbound = await env.DB.prepare("SELECT id FROM messages WHERE lead_id=? AND direction='in' LIMIT 1").bind(lead.id).first();
    if (inbound) return block(env, m, 'lead already replied; follow-up cancelled');
  }

  if (m.channel === 'email') {
    if (!m.to_addr) return block(env, m, 'no recipient');
    if (await isSuppressed(env, m.to_addr)) return block(env, m, 'recipient is on the suppression list');
    if (d.kind === 'initial') {
      const since = new Date(now.getTime() - s.limits.contact_cooldown_days * 86400_000).toISOString();
      const prior = await env.DB.prepare("SELECT id FROM messages WHERE direction='out' AND lower(to_addr)=lower(?) AND status IN ('sent','dry_run') AND lead_id<>? AND sent_at > ? LIMIT 1")
        .bind(m.to_addr, lead.id, since)
        .first();
      if (prior) return block(env, m, `already pitched this contact within ${s.limits.contact_cooldown_days} days`);
    }
    if (s.automation.dry_run) return markSent(env, m, d, 'dry_run', 'dry-run: not sent', null);
    const conf = outboundConfigured(s);
    if (!conf.ok) return fail(env, m, conf.reason!, true, s, now);
    const messageId = newMessageId(s.email.sender_email);
    const references = m.in_reply_to ? await threadReferences(env, lead.id, m.in_reply_to) : null;
    const base = await publicBaseUrl(env);
    const unsubUrl = base && m.body_text.includes(`${base}/u/`) ? m.body_text.match(new RegExp(`${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/u/[A-Za-z0-9._-]+`))?.[0] : undefined;
    const r = await deliver(
      env,
      s,
      {
        fromName: s.email.sender_name,
        fromEmail: s.email.sender_email,
        to: m.to_addr,
        replyTo: s.email.inbound_mode !== 'none' && s.email.inbound_address ? s.email.inbound_address : s.email.reply_to || undefined,
        subject: m.subject || '(no subject)',
        text: m.body_text,
        messageId,
        inReplyTo: m.in_reply_to,
        references,
        listUnsubscribeUrl: unsubUrl,
        listUnsubscribeMailto: s.email.inbound_mode !== 'none' && s.email.inbound_address ? s.email.inbound_address : undefined,
      },
      m.id,
    );
    if (!r.accepted) return fail(env, m, r.detail, !!r.permanent, s, now);
    return markSent(env, m, d, 'sent', r.detail, messageId);
  }

  if (m.channel === 'form') {
    const src = lead.source_id ? await env.DB.prepare('SELECT form_policy FROM sources WHERE id=?').bind(lead.source_id).first<{ form_policy: string }>() : null;
    if (s.automation.dry_run) return markSent(env, m, d, 'dry_run', 'dry-run: form not submitted', null);
    const r = await submitForm(env, src?.form_policy ?? '{}', lead.form_info, {
      owner_name: env.OWNER_NAME,
      sender_email: s.email.sender_email || env.OWNER_EMAIL,
      subject: m.subject ?? '',
      body: m.body_text,
      listing_url: lead.source_url ?? '',
    });
    await audit(env, 'system', 'form.submit_attempt', 'message', m.id, { detail: r.detail, evidence: r.evidence, submitted_text_chars: m.body_text.length });
    // Form submissions are never retried automatically (risk of duplicates).
    if (!r.submitted) return fail(env, m, r.detail, true, s, now);
    if (!r.confirmed) {
      await env.DB.prepare("UPDATE messages SET status='failed', provider_result=?, last_error=?, attempts=attempts+1 WHERE id=?").bind(JSON.stringify(r.evidence), r.detail, m.id).run();
      return 'failed';
    }
    return markSent(env, m, d, 'sent', JSON.stringify(r.evidence), null);
  }
  return block(env, m, `unsupported channel ${m.channel}`);
}

async function threadReferences(env: Env, leadId: string, inReplyTo: string): Promise<string> {
  const { results } = await env.DB.prepare('SELECT message_id FROM messages WHERE lead_id=? AND message_id IS NOT NULL ORDER BY created_at LIMIT 20').bind(leadId).all<{ message_id: string }>();
  const ids = results.map((r) => r.message_id);
  if (!ids.includes(inReplyTo)) ids.push(inReplyTo);
  return ids.join(' ');
}

async function markSent(env: Env, m: QueuedMsg, d: DraftRow, status: 'sent' | 'dry_run', detail: string, messageId: string | null): Promise<'sent' | 'dry_run'> {
  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare('UPDATE messages SET status=?, sent_at=?, provider_result=?, message_id=?, attempts=attempts+1, last_error=NULL WHERE id=?').bind(status, now, detail.slice(0, 500), messageId, m.id),
    env.DB.prepare("UPDATE drafts SET status='sent', updated_at=? WHERE id=?").bind(now, d.id),
  ]);
  if (d.kind === 'followup') await env.DB.prepare('UPDATE leads SET followups_sent = followups_sent + 1, updated_at=? WHERE id=?').bind(now, m.lead_id).run();
  if (status === 'dry_run') {
    const lead = await getLead(env, m.lead_id);
    const flags = safeJson<string[]>(lead.flags, []);
    if (!flags.includes('dry_run_only')) await env.DB.prepare('UPDATE leads SET flags=? WHERE id=?').bind(JSON.stringify([...flags, 'dry_run_only']), m.lead_id).run();
  }
  await audit(env, 'system', status === 'sent' ? 'send.accepted' : 'send.dry_run', 'message', m.id, { channel: m.channel, to: m.to_addr, detail });
  const lead = await getLead(env, m.lead_id);
  if (['queued', 'draft_ready', 'failed'].includes(lead.status) && d.kind !== 'reply') await transitionLead(env, lead.id, 'sent', 'system', status);
  return status;
}

/** Mark a manual (copy/paste) draft as submitted by the owner. */
export async function markManualSent(env: Env, draftId: string): Promise<void> {
  const d = await getDraft(env, draftId);
  if (d.channel !== 'manual' && d.channel !== 'form') throw new HttpError(409, 'Only manual or form drafts can be marked as submitted manually');
  if (d.status === 'sent') return;
  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare("UPDATE drafts SET status='sent', approved_by='owner', approved_at=?, updated_at=? WHERE id=?").bind(now, now, d.id),
    env.DB.prepare(
      `INSERT INTO messages (id, lead_id, draft_id, direction, channel, to_addr, subject, body_text, status, created_at, sent_at, provider_result)
       VALUES (?,?,?,'out',?,?,?,?,'sent',?,?,'submitted manually by owner') ON CONFLICT(draft_id) DO NOTHING`,
    ).bind(newId('msg'), d.lead_id, d.id, d.channel, d.to_address, d.subject, d.body, now, now),
  ]);
  await audit(env, 'owner', 'draft.manual_sent', 'draft', d.id, {});
  const lead = await getLead(env, d.lead_id);
  if (['draft_ready', 'queued', 'failed', 'qualified'].includes(lead.status)) await transitionLead(env, lead.id, 'sent', 'owner', 'manual submission');
}
