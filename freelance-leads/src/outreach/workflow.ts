import type { Actor, Env } from '../env.ts';
import { audit } from '../lib/audit.ts';
import { HttpError } from '../lib/http.ts';
import { nowIso } from '../lib/util.ts';

export const LEAD_STATUSES = [
  'new',
  'qualified',
  'draft_ready',
  'approved',
  'queued',
  'sent',
  'replied',
  'interested',
  'not_interested',
  'handoff',
  'closed_won',
  'closed_lost',
  'rejected',
  'paused',
  'failed',
  'blocked',
  'opted_out',
] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];

/** States where no further automated outreach may happen. */
export const STOPPED: ReadonlySet<LeadStatus> = new Set(['not_interested', 'closed_won', 'closed_lost', 'rejected', 'paused', 'blocked', 'opted_out', 'handoff']);

const T: Record<LeadStatus, LeadStatus[]> = {
  new: ['qualified', 'rejected', 'paused', 'blocked', 'draft_ready'],
  qualified: ['draft_ready', 'rejected', 'paused', 'blocked', 'sent'],
  draft_ready: ['approved', 'queued', 'qualified', 'rejected', 'paused', 'blocked', 'sent'],
  approved: ['queued', 'draft_ready', 'paused', 'blocked', 'sent'],
  queued: ['sent', 'failed', 'draft_ready', 'paused', 'blocked'],
  sent: ['replied', 'draft_ready', 'queued', 'failed', 'paused', 'closed_lost'],
  replied: ['interested', 'not_interested', 'handoff', 'draft_ready', 'queued', 'paused'],
  interested: ['handoff', 'draft_ready', 'queued', 'not_interested', 'paused'],
  not_interested: ['closed_lost', 'replied'],
  handoff: ['closed_won', 'closed_lost', 'replied', 'interested'],
  closed_won: [],
  closed_lost: [],
  rejected: ['new', 'qualified'],
  paused: ['new', 'qualified', 'draft_ready', 'sent', 'replied', 'interested', 'handoff'],
  failed: ['draft_ready', 'queued', 'rejected', 'blocked', 'sent'],
  blocked: ['new', 'rejected'],
  opted_out: [],
};

// opted_out can be reached from anywhere, and is terminal.
for (const s of LEAD_STATUSES) if (s !== 'opted_out' && !T[s].includes('opted_out')) T[s].push('opted_out');
// replied can be reached from most outreach states when an inbound message arrives.
for (const s of ['queued', 'draft_ready', 'approved', 'failed'] as LeadStatus[]) if (!T[s].includes('replied')) T[s].push('replied');

export function canTransition(from: LeadStatus, to: LeadStatus): boolean {
  return from === to || (T[from] ?? []).includes(to);
}

/** Only the owner, via the dashboard, may close a deal. */
const OWNER_ONLY: ReadonlySet<LeadStatus> = new Set(['closed_won', 'closed_lost']);

export async function transitionLead(
  env: Env,
  leadId: string,
  to: LeadStatus,
  actor: Actor,
  reason: string,
  extra: Record<string, unknown> = {},
): Promise<LeadStatus> {
  const row = await env.DB.prepare('SELECT status FROM leads WHERE id = ?').bind(leadId).first<{ status: LeadStatus }>();
  if (!row) throw new HttpError(404, 'Lead not found');
  const from = row.status;
  if (OWNER_ONLY.has(to) && actor !== 'owner') throw new HttpError(403, 'Only the owner can close a deal, from the dashboard');
  if (!canTransition(from, to)) throw new HttpError(409, `Cannot move lead from ${from} to ${to}`);
  if (from === to) return from;
  // Compare-and-set so two concurrent transitions cannot both win.
  const res = await env.DB.prepare('UPDATE leads SET status = ?, updated_at = ? WHERE id = ? AND status = ?').bind(to, nowIso(), leadId, from).run();
  if ((res.meta.changes ?? 0) !== 1) throw new HttpError(409, 'Lead changed concurrently; reload and retry');
  await audit(env, actor, 'lead.status', 'lead', leadId, { from, to, reason, ...extra });
  return to;
}
