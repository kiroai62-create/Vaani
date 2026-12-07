import type { Env } from '../env.ts';
import { AiUnavailable } from '../ai/provider.ts';
import { analyzeLead } from '../ai/tasks.ts';
import { fetchSource, type SourceRow } from '../discovery/adapters.ts';
import { ingestItem, prefilter } from '../discovery/ingest.ts';
import { inspectListing } from '../forms/forms.ts';
import { audit } from '../lib/audit.ts';
import { getSettings, getState, setState, type Settings } from '../lib/settings.ts';
import { addMinutes, escapeHtml, newId, nowIso, randomHex, safeJson, truncate, utcDay } from '../lib/util.ts';
import { autoApprovable, generateDraft, getLead, publicBaseUrl } from '../outreach/drafts.ts';
import { processInbound } from '../outreach/replies.ts';
import { approveDraft, processSendQueue } from '../outreach/sender.ts';
import { STOPPED, transitionLead } from '../outreach/workflow.ts';
import { notifyOwner } from '../telegram/api.ts';

export type JobName = 'discovery' | 'qualify' | 'send' | 'followups' | 'inbound_retry' | 'daily_summary' | 'maintenance';

/** Acquire a lease. Returns a holder id, or null if another run holds it. */
export async function acquireLock(env: Env, job: string, ttlMinutes: number, now = new Date()): Promise<string | null> {
  const holder = randomHex(8);
  const until = addMinutes(now.toISOString(), ttlMinutes);
  const row = await env.DB.prepare(
    `INSERT INTO job_locks (job, locked_until, holder) VALUES (?,?,?)
     ON CONFLICT(job) DO UPDATE SET locked_until=excluded.locked_until, holder=excluded.holder WHERE job_locks.locked_until < ?
     RETURNING holder`,
  )
    .bind(job, until, holder, now.toISOString())
    .first<{ holder: string }>();
  return row?.holder === holder ? holder : null;
}

export async function releaseLock(env: Env, job: string, holder: string): Promise<void> {
  await env.DB.prepare('DELETE FROM job_locks WHERE job=? AND holder=?').bind(job, holder).run();
}

async function runJob(env: Env, job: JobName, fn: () => Promise<Record<string, unknown>>, now: Date): Promise<Record<string, unknown>> {
  const holder = await acquireLock(env, job, 14, now);
  if (!holder) return { status: 'skipped', reason: 'already running' };
  const id = newId('run');
  await env.DB.prepare("INSERT INTO job_runs (id, job, started_at, status) VALUES (?,?,?,'running')").bind(id, job, nowIso()).run();
  try {
    const detail = await fn();
    await env.DB.prepare("UPDATE job_runs SET finished_at=?, status=?, detail=? WHERE id=?").bind(nowIso(), detail.skipped ? 'skipped' : 'ok', JSON.stringify(detail).slice(0, 4000), id).run();
    return { status: 'ok', ...detail };
  } catch (e) {
    const msg = (e as Error).message.slice(0, 500);
    await env.DB.prepare("UPDATE job_runs SET finished_at=?, status='error', detail=? WHERE id=?").bind(nowIso(), JSON.stringify({ error: msg }), id).run();
    return { status: 'error', error: msg };
  } finally {
    await releaseLock(env, job, holder);
  }
}

async function due(env: Env, key: string, everyMinutes: number, now: Date): Promise<boolean> {
  const last = await getState<string | null>(env, `last_run:${key}`, null);
  return !last || Date.parse(last) + everyMinutes * 60_000 <= now.getTime() + 30_000;
}

async function markRan(env: Env, key: string, now: Date) {
  await setState(env, `last_run:${key}`, now.toISOString());
}

// ---------------- jobs ----------------

/** Poll up to 2 due sources per tick; each source records its own next run. */
export async function jobDiscovery(env: Env, s: Settings, now: Date, onlySourceId?: string, testLimit?: number): Promise<Record<string, unknown>> {
  if (s.automation.global_pause && !onlySourceId) return { skipped: 'global pause' };
  const q = onlySourceId
    ? env.DB.prepare('SELECT * FROM sources WHERE id=?').bind(onlySourceId)
    : env.DB.prepare("SELECT * FROM sources WHERE enabled=1 AND type<>'manual' AND (next_run_at IS NULL OR next_run_at <= ?) ORDER BY COALESCE(next_run_at,'') LIMIT 2").bind(now.toISOString());
  const { results: sources } = await q.all<SourceRow>();
  const summary: Record<string, unknown>[] = [];
  for (const src of sources) {
    const since = await getState<string | null>(env, `source_cursor:${src.id}`, null);
    let inserted = 0;
    let filtered = 0;
    let dup = 0;
    try {
      const items = await fetchSource(env, src, testLimit ?? s.limits.discovery_items_per_run, since);
      let newest = since;
      for (const it of items) {
        if (!it.url && !it.title) continue;
        if (it.published && (!newest || it.published > newest)) newest = it.published;
        const pf = prefilter(it, s, now.getTime());
        if (!pf.pass) {
          filtered++;
          continue;
        }
        const r = await ingestItem(env, src.id, it, 'system', { notes: pf.keywordHits.length ? `keywords: ${pf.keywordHits.join(', ')}` : '' });
        if (r.inserted) inserted++;
        else dup++;
      }
      if (newest && !onlySourceId) await setState(env, `source_cursor:${src.id}`, newest);
      await env.DB.prepare("UPDATE sources SET last_run_at=?, last_status='ok', last_error=NULL, last_count=?, next_run_at=?, updated_at=? WHERE id=?")
        .bind(nowIso(), items.length, addMinutes(now.toISOString(), s.schedule.discovery_every_minutes), nowIso(), src.id)
        .run();
      summary.push({ source: src.name, fetched: items.length, inserted, filtered, duplicates: dup });
    } catch (e) {
      const msg = (e as Error).message.slice(0, 300);
      await env.DB.prepare("UPDATE sources SET last_run_at=?, last_status='error', last_error=?, next_run_at=?, updated_at=? WHERE id=?")
        .bind(nowIso(), msg, addMinutes(now.toISOString(), Math.max(60, s.schedule.discovery_every_minutes)), nowIso(), src.id)
        .run();
      summary.push({ source: src.name, error: msg });
    }
  }
  return { sources: summary };
}

/** AI-qualify a few new leads, then create drafts for good matches. */
export async function jobQualify(env: Env, s: Settings): Promise<Record<string, unknown>> {
  if (s.automation.global_pause) return { skipped: 'global pause' };
  const { results } = await env.DB.prepare("SELECT id FROM leads WHERE status='new' AND match_score IS NULL ORDER BY discovered_at LIMIT ?").bind(s.limits.ai_items_per_run).all<{ id: string }>();
  let qualified = 0;
  let rejected = 0;
  let drafted = 0;
  const errors: string[] = [];
  for (const { id } of results) {
    const lead = await getLead(env, id);
    try {
      const a = await analyzeLead(env, s, lead);
      const flags = [...new Set([...safeJson<string[]>(lead.flags, []), ...a.red_flags.filter((f) => f === 'possible_injection')])];
      await env.DB.prepare('UPDATE leads SET summary=?, requirements=?, category=?, match_score=?, match_rationale=?, budget=COALESCE(budget, NULLIF(?,\'\')), location=COALESCE(location, NULLIF(?,\'\')), flags=?, next_action=?, updated_at=? WHERE id=?')
        .bind(a.summary, a.client_needs.join('; '), a.category, a.match_score, a.rationale, a.budget, a.location, JSON.stringify(flags), a.clarifying_questions.length ? `Questions to ask: ${a.clarifying_questions.join(' | ')}` : null, nowIso(), id)
        .run();
      await audit(env, 'ai', 'lead.analyzed', 'lead', id, { score: a.match_score, category: a.category, is_project_request: a.is_project_request, red_flags: a.red_flags });
      if (!a.is_project_request || a.match_score < s.targeting.min_match_score) {
        await transitionLead(env, id, 'rejected', 'ai', !a.is_project_request ? 'not a project request' : `score ${a.match_score} < ${s.targeting.min_match_score}`);
        rejected++;
        continue;
      }
      await transitionLead(env, id, 'qualified', 'ai', `score ${a.match_score}`);
      qualified++;
      let fresh = await getLead(env, id);
      if (!fresh.contact_email && fresh.source_url && !fresh.form_info) {
        await inspectListing(env, id, fresh.source_url).catch(() => undefined);
        fresh = await getLead(env, id);
      }
      const d = await generateDraft(env, s, id, 'initial', 'ai');
      drafted++;
      const auto = await autoApprovable(env, s, d, fresh);
      if (auto.ok) {
        await approveDraft(env, s, d.id, 'system', 'auto').catch((e) => errors.push(`auto-approve ${d.id}: ${(e as Error).message}`));
      } else if (d.status === 'draft') {
        const base = await publicBaseUrl(env);
        await notifyOwner(env, `📝 Draft ready (score ${a.match_score}): <b>${escapeHtml(truncate(fresh.title, 120))}</b>\n${escapeHtml(truncate(a.rationale, 300))}\nChannel: ${d.channel}${s.automation.dry_run ? ' · dry-run' : ''}`, [
          d.channel === 'manual' ? [] : [{ text: '✅ Approve', callback_data: `ap:${d.id}` }, { text: '❌ Reject', callback_data: `rj:${d.id}` }],
          ...(base ? [[{ text: 'Review in dashboard', url: `${base}/#/drafts` }]] : []),
        ].filter((r) => r.length));
      }
    } catch (e) {
      if (e instanceof AiUnavailable) {
        errors.push('AI unavailable: ' + e.message.slice(0, 200));
        break; // stop the batch; resume next tick
      }
      errors.push(`${id}: ${(e as Error).message.slice(0, 200)}`);
    }
  }
  return { considered: results.length, qualified, rejected, drafted, errors };
}

/** Create at most a few follow-up drafts for leads that got no reply. */
export async function jobFollowups(env: Env, s: Settings, now: Date): Promise<Record<string, unknown>> {
  if (s.automation.global_pause) return { skipped: 'global pause' };
  if (s.limits.max_followups <= 0) return { skipped: 'follow-ups disabled' };
  const cutoff = new Date(now.getTime() - s.limits.followup_after_days * 86400_000).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT l.id FROM leads l WHERE l.status='sent' AND l.followups_sent < ?
       AND NOT EXISTS (SELECT 1 FROM messages i WHERE i.lead_id=l.id AND i.direction='in')
       AND NOT EXISTS (SELECT 1 FROM drafts d WHERE d.lead_id=l.id AND d.kind='followup' AND d.status IN ('draft','approved','queued','blocked'))
       AND (SELECT MAX(sent_at) FROM messages o WHERE o.lead_id=l.id AND o.direction='out' AND o.status IN ('sent','dry_run')) < ?
     LIMIT 2`,
  )
    .bind(s.limits.max_followups, cutoff)
    .all<{ id: string }>();
  let created = 0;
  const errors: string[] = [];
  for (const { id } of results) {
    try {
      const lead = await getLead(env, id);
      if (STOPPED.has(lead.status)) continue;
      const d = await generateDraft(env, s, id, 'followup', 'ai');
      created++;
      const auto = await autoApprovable(env, s, d, lead);
      if (auto.ok) await approveDraft(env, s, d.id, 'system', 'auto').catch((e) => errors.push((e as Error).message));
    } catch (e) {
      errors.push((e as Error).message.slice(0, 200));
      if (e instanceof AiUnavailable) break;
    }
  }
  return { candidates: results.length, created, errors };
}

export async function jobInboundRetry(env: Env, s: Settings): Promise<Record<string, unknown>> {
  if (s.automation.global_pause) return { skipped: 'global pause' };
  const { results } = await env.DB.prepare("SELECT id FROM messages WHERE direction='in' AND classification='pending' AND lead_id IS NOT NULL ORDER BY created_at LIMIT 3").all<{ id: string }>();
  const out: string[] = [];
  for (const r of results) out.push(await processInbound(env, s, r.id).catch((e) => `error: ${(e as Error).message}`));
  return { processed: results.length, results: out };
}

export async function dailySummaryText(env: Env): Promise<string> {
  const since = new Date(Date.now() - 86400_000).toISOString();
  const q = async (sql: string, ...b: unknown[]) => ((await env.DB.prepare(sql).bind(...b).first<{ n: number }>())?.n ?? 0);
  const discovered = await q('SELECT COUNT(*) n FROM leads WHERE discovered_at > ?', since);
  const drafts = await q("SELECT COUNT(*) n FROM drafts WHERE status='draft'");
  const sent = await q("SELECT COUNT(*) n FROM messages WHERE direction='out' AND status='sent' AND sent_at > ?", since);
  const dry = await q("SELECT COUNT(*) n FROM messages WHERE direction='out' AND status='dry_run' AND sent_at > ?", since);
  const replies = await q("SELECT COUNT(*) n FROM messages WHERE direction='in' AND received_at > ?", since);
  const handoffs = await q("SELECT COUNT(*) n FROM leads WHERE status IN ('interested','handoff')");
  const errors = await q("SELECT COUNT(*) n FROM job_runs WHERE status='error' AND started_at > ?", since);
  const s = await getSettings(env);
  return [
    `📊 <b>Last 24h</b>`,
    `New leads: ${discovered}`,
    `Drafts awaiting review: ${drafts}`,
    `Sent: ${sent}${dry ? ` · dry-run: ${dry}` : ''}`,
    `Replies: ${replies}`,
    `Interested / handoff (open): ${handoffs}`,
    `Job errors: ${errors}`,
    `Mode: ${s.automation.global_pause ? '⏸ PAUSED' : s.automation.mode}${s.automation.dry_run ? ' · DRY-RUN' : ' · LIVE'}`,
  ].join('\n');
}

export async function jobMaintenance(env: Env, s: Settings, now: Date): Promise<Record<string, unknown>> {
  const d = (days: number) => new Date(now.getTime() - days * 86400_000).toISOString();
  const res = await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now.toISOString()),
    env.DB.prepare('DELETE FROM login_tokens WHERE expires_at < ?').bind(now.toISOString()),
    env.DB.prepare('DELETE FROM rate_limits WHERE window_start < ?').bind(Math.floor(now.getTime() / 1000) - 86400),
    env.DB.prepare('DELETE FROM telegram_seen WHERE seen_at < ?').bind(d(3)),
    env.DB.prepare("DELETE FROM leads WHERE status='rejected' AND updated_at < ?").bind(d(s.retention.rejected_lead_days)),
    env.DB.prepare('DELETE FROM messages WHERE created_at < ?').bind(d(s.retention.message_days)),
    env.DB.prepare('DELETE FROM audit_log WHERE at < ?').bind(d(s.retention.audit_days)),
    env.DB.prepare('DELETE FROM job_runs WHERE started_at < ?').bind(d(30)),
  ]);
  return { deleted: res.map((r) => r.meta.changes ?? 0) };
}

/** One cron tick: run whichever jobs are due, each in a small batch. */
export async function runTick(env: Env, now = new Date()): Promise<Record<string, unknown>> {
  const s = await getSettings(env);
  const out: Record<string, unknown> = {};
  if (s.automation.global_pause) out.note = 'global pause: outreach jobs skipped';

  out.send = await runJob(env, 'send', async () => ({ ...(await processSendQueue(env, s, now)) }), now);
  out.inbound_retry = await runJob(env, 'inbound_retry', () => jobInboundRetry(env, s), now);
  out.discovery = await runJob(env, 'discovery', () => jobDiscovery(env, s, now), now);
  out.qualify = await runJob(env, 'qualify', () => jobQualify(env, s), now);
  if (await due(env, 'followups', s.schedule.followups_every_minutes, now)) {
    out.followups = await runJob(env, 'followups', () => jobFollowups(env, s, now), now);
    await markRan(env, 'followups', now);
  }
  const today = utcDay(now);
  if (now.getUTCHours() >= s.schedule.daily_summary_utc_hour && (await getState<string | null>(env, 'last_summary_day', null)) !== today) {
    await setState(env, 'last_summary_day', today); // set first: at most one summary per day
    out.daily_summary = await runJob(env, 'daily_summary', async () => ({ telegram: (await notifyOwner(env, await dailySummaryText(env))).ok }), now);
  }
  if (await due(env, 'maintenance', 24 * 60, now)) {
    out.maintenance = await runJob(env, 'maintenance', () => jobMaintenance(env, s, now), now);
    await markRan(env, 'maintenance', now);
  }
  await setState(env, 'last_tick', { at: now.toISOString() });
  return out;
}
