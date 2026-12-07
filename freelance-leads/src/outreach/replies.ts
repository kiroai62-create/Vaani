import type { Env } from '../env.ts';
import { checkOutbound, isOptOut } from '../ai/guard.ts';
import { AiUnavailable } from '../ai/provider.ts';
import { classifyReply, draftReply, handoffSummary, type ReplyAnalysis } from '../ai/tasks.ts';
import { notifyOwnerEmail } from '../email/transport.ts';
import { originalIdsFromBounce, parseRawEmail } from '../email/inbound.ts';
import { audit } from '../lib/audit.ts';
import { sha256Hex } from '../lib/crypto.ts';
import type { Settings } from '../lib/settings.ts';
import { escapeHtml, newId, nowIso, truncate } from '../lib/util.ts';
import { notifyOwner } from '../telegram/api.ts';
import { autoApprovable, getLead, publicBaseUrl, saveDraft, type LeadRow } from './drafts.ts';
import { approveDraft } from './sender.ts';
import { haltLeadOutreach, suppress } from './suppression.ts';
import { canTransition, transitionLead, type LeadStatus } from './workflow.ts';

export interface InboundResult {
  stored: boolean;
  messageId?: string;
  leadId?: string | null;
  kind: 'reply' | 'bounce' | 'auto_reply' | 'duplicate' | 'unmatched';
}

async function findLeadForInbound(env: Env, ids: string[], from: string | null): Promise<{ leadId: string | null; inReplyTo: string | null }> {
  for (const id of ids) {
    const r = await env.DB.prepare("SELECT lead_id FROM messages WHERE message_id = ? AND direction='out'").bind(id).first<{ lead_id: string }>();
    if (r?.lead_id) return { leadId: r.lead_id, inReplyTo: id };
  }
  if (from) {
    // Fallback: the most recent lead we actually emailed at this address.
    const r = await env.DB.prepare(
      "SELECT m.lead_id, m.message_id FROM messages m WHERE m.direction='out' AND lower(m.to_addr)=lower(?) AND m.status IN ('sent','dry_run') ORDER BY m.sent_at DESC LIMIT 1",
    )
      .bind(from)
      .first<{ lead_id: string; message_id: string | null }>();
    if (r) return { leadId: r.lead_id, inReplyTo: r.message_id };
  }
  return { leadId: null, inReplyTo: null };
}

/** Entry point for Cloudflare Email Routing → Email Worker. */
export async function handleInboundEmail(env: Env, s: Settings, raw: string): Promise<InboundResult> {
  const p = parseRawEmail(raw);
  const msgKey = p.messageId ?? `<sha256.${(await sha256Hex(raw.slice(0, 200_000))).slice(0, 32)}@inbound>`;
  const dup = await env.DB.prepare('SELECT id FROM messages WHERE message_id = ?').bind(msgKey).first();
  if (dup) return { stored: false, kind: 'duplicate' };

  if (p.isBounce) {
    const orig = originalIdsFromBounce(raw);
    let leadId: string | null = null;
    for (const id of orig) {
      const r = await env.DB.prepare("SELECT id, lead_id FROM messages WHERE message_id=? AND direction='out'").bind(id).first<{ id: string; lead_id: string }>();
      if (r) {
        leadId = r.lead_id;
        await env.DB.prepare("UPDATE messages SET status='bounced', last_error='bounce received' WHERE id=?").bind(r.id).run();
        break;
      }
    }
    if (p.bouncedRecipient) await suppress(env, p.bouncedRecipient, 'hard bounce', 'inbound');
    const id = newId('msg');
    await env.DB.prepare(
      "INSERT INTO messages (id, lead_id, direction, channel, message_id, from_addr, subject, body_text, status, classification, created_at, received_at) VALUES (?,?, 'in','email',?,?,?,?, 'bounce','bounce',?,?)",
    )
      .bind(id, leadId, msgKey, p.from, p.subject, truncate(p.text, 4000), nowIso(), nowIso())
      .run();
    if (leadId) {
      const lead = await getLead(env, leadId).catch(() => null);
      if (lead && canTransition(lead.status, 'failed')) await transitionLead(env, leadId, 'failed', 'inbound', 'email bounced');
    }
    await audit(env, 'inbound', 'email.bounce', 'message', id, { lead_id: leadId, recipient: p.bouncedRecipient });
    return { stored: true, messageId: id, leadId, kind: 'bounce' };
  }

  const { leadId, inReplyTo } = await findLeadForInbound(env, [p.inReplyTo, ...p.references.reverse()].filter(Boolean) as string[], p.from);
  const id = newId('msg');
  await env.DB.prepare(
    `INSERT INTO messages (id, lead_id, direction, channel, message_id, in_reply_to, references_hdr, from_addr, subject, body_text, status, classification, created_at, received_at)
     VALUES (?,?,'in','email',?,?,?,?,?,?,'received',?,?,?)`,
  )
    .bind(id, leadId, msgKey, inReplyTo, p.references.join(' ').slice(0, 2000), p.from, p.subject, p.newText || p.text, p.autoReply ? 'auto_reply' : leadId ? 'pending' : 'unmatched', nowIso(), nowIso())
    .run();
  await audit(env, 'inbound', 'email.received', 'message', id, { lead_id: leadId, matched_by: inReplyTo ? 'headers_or_address' : 'none', auto_reply: p.autoReply });
  if (p.autoReply) return { stored: true, messageId: id, leadId, kind: 'auto_reply' };
  if (!leadId) {
    await notifyOwner(env, `📨 Inbound email from ${escapeHtml(p.from ?? 'unknown')} could not be matched to a lead.\nSubject: ${escapeHtml(p.subject)}`);
    return { stored: true, messageId: id, leadId: null, kind: 'unmatched' };
  }
  await processInbound(env, s, id);
  return { stored: true, messageId: id, leadId, kind: 'reply' };
}

async function threadText(env: Env, leadId: string): Promise<string> {
  const { results } = await env.DB.prepare('SELECT direction, subject, body_text, created_at FROM messages WHERE lead_id=? ORDER BY created_at LIMIT 12').bind(leadId).all<{ direction: string; subject: string; body_text: string; created_at: string }>();
  return results.map((r) => `[${r.direction === 'out' ? 'Arun' : 'Client'} ${r.created_at.slice(0, 10)}] ${truncate(r.body_text, 1200)}`).join('\n\n');
}

/** Classify and act on a stored inbound message. Safe to re-run (classification gate). */
export async function processInbound(env: Env, s: Settings, messageId: string): Promise<string> {
  const msg = await env.DB.prepare("SELECT * FROM messages WHERE id=? AND direction='in'").bind(messageId).first<{ id: string; lead_id: string | null; body_text: string; from_addr: string | null; classification: string | null; message_id: string; subject: string }>();
  if (!msg || !msg.lead_id) return 'no lead';
  if (msg.classification && msg.classification !== 'pending') return 'already processed';
  const lead = await getLead(env, msg.lead_id);
  const text = msg.body_text || '';

  // 1) Opt-out: rule-based, immediate, no AI, no reply.
  if (isOptOut(text)) {
    if (msg.from_addr) await suppress(env, msg.from_addr, 'replied unsubscribe/stop', 'inbound');
    if (lead.contact_email) await suppress(env, lead.contact_email, 'replied unsubscribe/stop', 'inbound');
    await haltLeadOutreach(env, lead.id, 'opt-out');
    await env.DB.prepare("UPDATE messages SET classification='unsubscribe' WHERE id=?").bind(msg.id).run();
    if (lead.status !== 'opted_out') await transitionLead(env, lead.id, 'opted_out', 'inbound', 'reply asked to stop');
    return 'opted_out';
  }

  // 2) Any reply stops follow-ups.
  await env.DB.prepare("UPDATE drafts SET status='superseded', updated_at=? WHERE lead_id=? AND kind='followup' AND status IN ('draft','approved','queued')").bind(nowIso(), lead.id).run();
  await env.DB.prepare("UPDATE messages SET status='failed', last_error='cancelled: client replied' WHERE lead_id=? AND direction='out' AND status='queued' AND draft_id IN (SELECT id FROM drafts WHERE kind='followup')").bind(lead.id).run();
  if (canTransition(lead.status, 'replied') && !['replied', 'interested', 'handoff'].includes(lead.status)) {
    await transitionLead(env, lead.id, 'replied', 'inbound', 'inbound email');
  }
  if (s.automation.global_pause) {
    await notifyOwner(env, `📨 Reply received for <b>${escapeHtml(lead.title)}</b> while automation is paused. Review it in Conversations.`);
    return 'paused';
  }

  // 3) AI classification.
  const thread = await threadText(env, lead.id);
  let a: ReplyAnalysis;
  try {
    a = await classifyReply(env, s, lead, text, thread);
  } catch (e) {
    const why = e instanceof AiUnavailable ? 'AI unavailable' : (e as Error).message;
    await audit(env, 'ai', 'reply.classify_failed', 'message', msg.id, { error: why });
    await notifyOwner(env, `📨 Reply received for <b>${escapeHtml(lead.title)}</b>, but classification failed (${escapeHtml(truncate(why, 120))}). Please review it in Conversations.`);
    return 'pending';
  }
  await env.DB.prepare('UPDATE messages SET classification=?, provider_result=? WHERE id=?').bind(a.classification, JSON.stringify(a).slice(0, 4000), msg.id).run();
  await audit(env, 'ai', 'reply.classified', 'message', msg.id, { classification: a.classification, confidence: a.confidence, binding: a.mentions_binding_terms });

  const move = async (to: LeadStatus, why: string) => {
    if (canTransition((await getLead(env, lead.id)).status, to)) await transitionLead(env, lead.id, to, 'ai', why);
  };

  switch (a.classification) {
    case 'unsubscribe':
      if (msg.from_addr) await suppress(env, msg.from_addr, 'AI classified as unsubscribe', 'ai');
      await haltLeadOutreach(env, lead.id, 'opt-out');
      await move('opted_out', 'AI classified unsubscribe');
      return 'opted_out';
    case 'not_interested':
      await haltLeadOutreach(env, lead.id, 'not interested');
      await move('not_interested', 'client not interested');
      return 'not_interested';
    case 'interested':
      await move('interested', 'client interested');
      await createHandoff(env, s, lead.id, a.mentions_binding_terms ? 'client interested and asked about binding terms' : 'client interested');
      return 'handoff';
    case 'asking_questions': {
      await move('interested', 'client asked questions');
      if (a.mentions_binding_terms) {
        await createHandoff(env, s, lead.id, 'client asked about price/deadline/contract');
        return 'handoff';
      }
      await prepareReplyDraft(env, s, lead, msg, text, thread, a);
      return 'reply_drafted';
    }
    default: {
      // out_of_scope / uncertain / other → human.
      await notifyOwner(env, `❔ Reply for <b>${escapeHtml(lead.title)}</b> needs your judgement (${escapeHtml(a.classification)}).\n${escapeHtml(truncate(a.summary, 300))}`);
      return 'escalated';
    }
  }
}

async function prepareReplyDraft(env: Env, s: Settings, lead: LeadRow, msg: { id: string; message_id: string; subject: string }, text: string, thread: string, a: ReplyAnalysis) {
  try {
    const r = await draftReply(env, s, lead, text, thread, a.suggested_questions);
    const subj = r.subject || (msg.subject?.startsWith('Re:') ? msg.subject : `Re: ${msg.subject || lead.title}`);
    const d = await saveDraft(env, s, lead, { kind: 'reply', channel: 'email', subject: subj, body: r.body, inReplyTo: msg.message_id, aiMeta: { provider: r.ai_provider, model: r.ai_model, projects_used: r.projects_used, classification: a } }, 'ai');
    const auto = await autoApprovable(env, s, d, lead);
    const confident = a.confidence >= 0.8 && checkOutbound(d.body, []).blocking.length === 0;
    if (auto.ok && confident) {
      await approveDraft(env, s, d.id, 'system', 'auto');
      await notifyOwner(env, `🤖 Auto-reply queued for <b>${escapeHtml(lead.title)}</b>${s.automation.dry_run ? ' (dry-run)' : ''}.`);
    } else {
      const base = await publicBaseUrl(env);
      await notifyOwner(env, `✍️ Reply draft ready for <b>${escapeHtml(lead.title)}</b> (${escapeHtml(a.classification)}).\n${escapeHtml(truncate(a.summary, 300))}`, [
        [
          { text: '✅ Approve & send', callback_data: `ap:${d.id}` },
          { text: '❌ Reject', callback_data: `rj:${d.id}` },
        ],
        ...(base ? [[{ text: 'Open in dashboard', url: `${base}/#/drafts` }]] : []),
      ]);
    }
  } catch (e) {
    await notifyOwner(env, `📨 Client asked questions on <b>${escapeHtml(lead.title)}</b>; reply drafting failed (${escapeHtml(truncate((e as Error).message, 120))}).`);
  }
}

/** Build the handoff package and notify the owner. One handoff per lead per 24h. */
export async function createHandoff(env: Env, s: Settings, leadId: string, reason: string): Promise<string | null> {
  const recent = await env.DB.prepare('SELECT id FROM handoffs WHERE lead_id=? AND created_at > ?').bind(leadId, new Date(Date.now() - 86400_000).toISOString()).first<{ id: string }>();
  if (recent) return recent.id;
  const lead = await getLead(env, leadId);
  const thread = await threadText(env, leadId);
  let summary: Record<string, unknown>;
  try {
    summary = { ...(await handoffSummary(env, s, lead, thread)) };
  } catch (e) {
    summary = { requirements: lead.requirements ?? '', budget: lead.budget ?? '', timeline: '', conversation_summary: '(AI summary unavailable: ' + truncate((e as Error).message, 100) + ')', unresolved_questions: [], suggested_next_action: 'Read the thread and reply personally.' };
  }
  const base = await publicBaseUrl(env);
  const id = newId('hof');
  const pkg = {
    label: 'Interested / Ready for human discussion',
    reason,
    client: lead.client_name ?? '',
    contact_email: lead.contact_email ?? '',
    contact_url: lead.contact_url ?? '',
    listing_url: lead.source_url ?? '',
    conversation_url: base ? `${base}/#/leads/${lead.id}` : '',
    ...summary,
  };
  await env.DB.prepare('INSERT INTO handoffs (id, lead_id, summary, created_at) VALUES (?,?,?,?)').bind(id, leadId, JSON.stringify(pkg), nowIso()).run();
  if (canTransition(lead.status, 'handoff')) await transitionLead(env, leadId, 'handoff', 'system', reason);
  await haltLeadOutreach(env, leadId, 'handed off to owner');

  const lines = [
    `🟢 <b>Interested / Ready for human discussion</b>`,
    `<b>${escapeHtml(lead.title)}</b>`,
    pkg.client ? `Client: ${escapeHtml(String(pkg.client))}` : '',
    pkg.contact_email ? `Email: ${escapeHtml(String(pkg.contact_email))}` : '',
    pkg.listing_url ? `Listing: ${escapeHtml(String(pkg.listing_url))}` : '',
    summary.budget ? `Budget (stated): ${escapeHtml(String(summary.budget))}` : 'Budget: not stated',
    summary.timeline ? `Timeline (stated): ${escapeHtml(String(summary.timeline))}` : 'Timeline: not stated',
    `Summary: ${escapeHtml(String(summary.conversation_summary ?? ''))}`,
    (summary.unresolved_questions as string[] | undefined)?.length ? `Open questions: ${escapeHtml((summary.unresolved_questions as string[]).join('; '))}` : '',
    `Next: ${escapeHtml(String(summary.suggested_next_action ?? ''))}`,
    `Reason: ${escapeHtml(reason)}`,
  ].filter(Boolean);
  const tgRes = await notifyOwner(env, lines.join('\n'), base ? [[{ text: 'Open lead', url: `${base}/#/leads/${lead.id}` }]] : undefined);
  const emailText = lines.join('\n').replace(/<[^>]+>/g, '') + (pkg.conversation_url ? `\n\nConversation: ${pkg.conversation_url}` : '') + '\n\nThis is not a closed deal. Only you can mark it won or closed in the dashboard.';
  const mailRes = await notifyOwnerEmail(env, s, `Interested / Ready for human discussion: ${truncate(lead.title, 80)}`, emailText);
  await env.DB.prepare('UPDATE handoffs SET notified_telegram=?, notified_email=?, notify_error=? WHERE id=?')
    .bind(tgRes.ok ? 1 : 0, mailRes.ok ? 1 : 0, [tgRes.ok ? '' : `telegram: ${tgRes.description}`, mailRes.ok ? '' : `email: ${mailRes.detail}`].filter(Boolean).join('; ') || null, id)
    .run();
  await audit(env, 'system', 'handoff.created', 'lead', leadId, { handoff_id: id, telegram: tgRes.ok, email: mailRes.ok });
  return id;
}
