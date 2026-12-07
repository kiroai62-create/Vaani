import type { Actor, Env } from '../env.ts';
import { checkOutbound } from '../ai/guard.ts';
import { writePitch, type LeadLike } from '../ai/tasks.ts';
import { audit } from '../lib/audit.ts';
import { HttpError } from '../lib/http.ts';
import { getState, type Settings } from '../lib/settings.ts';
import { newId, nowIso, safeJson } from '../lib/util.ts';
import { loadPortfolio } from '../portfolio/portfolio.ts';
import { unsubscribeToken } from './suppression.ts';
import { transitionLead, type LeadStatus } from './workflow.ts';

export interface DraftRow {
  id: string;
  lead_id: string;
  kind: 'initial' | 'followup' | 'reply';
  channel: 'email' | 'form' | 'manual';
  to_address: string | null;
  subject: string | null;
  body: string;
  status: string;
  approved_by: string | null;
  approved_at: string | null;
  guardrail_notes: string;
  ai_meta: string;
  in_reply_to: string | null;
  created_at: string;
  updated_at: string;
}

export interface LeadRow extends LeadLike {
  status: LeadStatus;
  contact_email: string | null;
  contact_url: string | null;
  contact_method: string | null;
  source_id: string | null;
  flags: string;
  followups_sent: number;
  form_info: string | null;
  match_score: number | null;
}

export const FOOTER_MARK = '— If you would rather not hear from me again';

export async function publicBaseUrl(env: Env): Promise<string | null> {
  return getState<string | null>(env, 'public_base_url', null);
}

export async function footer(env: Env, s: Settings, leadId: string, email: string | null): Promise<string> {
  const lines = ['', s.pitch.signature.trim()];
  const base = await publicBaseUrl(env);
  if (email && base && env.SESSION_SIGNING_KEY) {
    lines.push('', `${FOOTER_MARK}, reply "unsubscribe" or use: ${base}/u/${await unsubscribeToken(env, leadId, email)}`);
  } else {
    lines.push('', `${FOOTER_MARK}, just reply "unsubscribe" and I will not contact you again.`);
  }
  if (s.email.physical_address) lines.push(s.email.physical_address);
  return lines.join('\n');
}

export async function allowedHosts(env: Env, lead: { source_url?: string | null }, base: string | null): Promise<string[]> {
  const { projects } = await loadPortfolio(env, true);
  const hosts = [new URL(env.PORTFOLIO_URL).hostname];
  for (const p of projects) {
    try {
      if (p.url) hosts.push(new URL(p.url).hostname);
    } catch {
      /* ignore */
    }
  }
  try {
    if (lead.source_url) hosts.push(new URL(lead.source_url).hostname);
  } catch {
    /* ignore */
  }
  if (base) hosts.push(new URL(base).hostname);
  return hosts;
}

export async function getLead(env: Env, id: string): Promise<LeadRow> {
  const l = await env.DB.prepare('SELECT * FROM leads WHERE id = ?').bind(id).first<LeadRow>();
  if (!l) throw new HttpError(404, 'Lead not found');
  return l;
}

export async function getDraft(env: Env, id: string): Promise<DraftRow> {
  const d = await env.DB.prepare('SELECT * FROM drafts WHERE id = ?').bind(id).first<DraftRow>();
  if (!d) throw new HttpError(404, 'Draft not found');
  return d;
}

export function pickChannel(lead: LeadRow): 'email' | 'form' | 'manual' {
  if (lead.contact_email) return 'email';
  const fi = safeJson<{ forms?: unknown[] }>(lead.form_info, {});
  if (fi.forms && fi.forms.length) return 'form';
  return 'manual';
}

/** Store a draft whose body is the exact text that would be sent. */
export async function saveDraft(
  env: Env,
  s: Settings,
  lead: LeadRow,
  input: { kind: DraftRow['kind']; channel?: DraftRow['channel']; subject: string; body: string; inReplyTo?: string | null; aiMeta?: Record<string, unknown> },
  actor: Actor,
): Promise<DraftRow> {
  const channel = input.channel ?? pickChannel(lead);
  const foot = await footer(env, s, lead.id, lead.contact_email);
  const body = input.body.includes(FOOTER_MARK) ? input.body : `${input.body.trim()}\n${foot}`;
  const base = await publicBaseUrl(env);
  const check = checkOutbound(body, await allowedHosts(env, lead, base));
  const flags = safeJson<string[]>(lead.flags, []);
  const notes = [...check.blocking.map((b) => `BLOCK: ${b}`), ...check.review.map((r) => `REVIEW: ${r}`)];
  if (flags.includes('possible_injection')) notes.push('REVIEW: listing contained instruction-like text (possible prompt injection)');
  const now = nowIso();
  const id = newId('drf');
  // Only one open draft of a kind per lead: supersede older ones.
  await env.DB.prepare("UPDATE drafts SET status='superseded', updated_at=? WHERE lead_id=? AND kind=? AND status IN ('draft','approved')").bind(now, lead.id, input.kind).run();
  await env.DB.prepare(
    `INSERT INTO drafts (id, lead_id, kind, channel, to_address, subject, body, status, guardrail_notes, ai_meta, in_reply_to, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  )
    .bind(id, lead.id, input.kind, channel, channel === 'email' ? lead.contact_email : lead.contact_url, input.subject.slice(0, 200), body, check.blocking.length ? 'blocked' : 'draft', JSON.stringify(notes), JSON.stringify(input.aiMeta ?? {}), input.inReplyTo ?? null, now, now)
    .run();
  await audit(env, actor, 'draft.created', 'draft', id, { lead_id: lead.id, kind: input.kind, channel, notes });
  if (input.kind === 'initial' && ['new', 'qualified', 'failed'].includes(lead.status)) {
    await transitionLead(env, lead.id, 'draft_ready', actor, 'draft created');
  }
  return getDraft(env, id);
}

export async function generateDraft(env: Env, s: Settings, leadId: string, kind: 'initial' | 'followup', actor: Actor): Promise<DraftRow> {
  const lead = await getLead(env, leadId);
  let prior = '';
  if (kind === 'followup') {
    const m = await env.DB.prepare("SELECT body_text FROM messages WHERE lead_id=? AND direction='out' ORDER BY created_at DESC LIMIT 1").bind(leadId).first<{ body_text: string }>();
    prior = m?.body_text ?? '';
  }
  const p = await writePitch(env, s, lead, kind, prior);
  return saveDraft(env, s, lead, { kind, subject: p.subject, body: p.body, aiMeta: { provider: p.ai_provider, model: p.ai_model, projects_used: p.projects_used } }, actor);
}

/** Is this draft allowed to be approved without the owner? (automatic mode) */
export async function autoApprovable(env: Env, s: Settings, d: DraftRow, lead: LeadRow): Promise<{ ok: boolean; reason: string }> {
  if (s.automation.mode !== 'auto') return { ok: false, reason: 'review mode' };
  if (d.channel === 'manual') return { ok: false, reason: 'manual channel' };
  if (!s.automation.auto_channels[d.channel]) return { ok: false, reason: `automatic ${d.channel} disabled` };
  if (d.kind === 'reply' && !s.automation.auto_reply) return { ok: false, reason: 'automatic replies disabled' };
  if (lead.source_id) {
    const src = await env.DB.prepare('SELECT auto_send FROM sources WHERE id=?').bind(lead.source_id).first<{ auto_send: number }>();
    if (!src || src.auto_send !== 1) return { ok: false, reason: 'source not enabled for automatic mode' };
  } else return { ok: false, reason: 'manual leads always need review' };
  const notes = safeJson<string[]>(d.guardrail_notes, []);
  if (notes.length) return { ok: false, reason: 'guardrail notes require review' };
  if ((lead.match_score ?? 0) < s.targeting.min_match_score) return { ok: false, reason: 'match score below threshold' };
  return { ok: true, reason: 'auto rules satisfied' };
}
