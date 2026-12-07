import type { Env } from '../env.ts';
import { listGroqModels, testProvider, usageToday, providerPausedUntil } from '../ai/provider.ts';
import { analyzeLead } from '../ai/tasks.ts';
import { ADAPTERS, PRESET_SOURCES } from '../discovery/adapters.ts';
import { ingestItem } from '../discovery/ingest.ts';
import { deliver, notifyOwnerEmail, testOutbound } from '../email/transport.ts';
import { newMessageId } from '../email/mime.ts';
import { inspectListing } from '../forms/forms.ts';
import { jobDiscovery, jobFollowups, jobInboundRetry, jobMaintenance, jobQualify } from '../jobs/scheduler.ts';
import { audit } from '../lib/audit.ts';
import { HttpError, json, readJson } from '../lib/http.ts';
import { deleteSecret, isManagedSecret, listSecretsMasked, putSecret, recordSecretTest, reencryptAll } from '../lib/secrets.ts';
import { getSettings, getState, saveSection, SECTIONS, setState, type SettingsSection } from '../lib/settings.ts';
import { bool, idParam, oneOf, str } from '../lib/validate.ts';
import { isHttpUrl, newId, normalizeEmail, nowIso, safeJson } from '../lib/util.ts';
import { generateDraft, getDraft, getLead, saveDraft } from '../outreach/drafts.ts';
import { processInbound } from '../outreach/replies.ts';
import { approveDraft, markManualSent, processSendQueue, rejectDraft } from '../outreach/sender.ts';
import { haltLeadOutreach, suppress } from '../outreach/suppression.ts';
import { LEAD_STATUSES, transitionLead, type LeadStatus } from '../outreach/workflow.ts';
import { importPortfolio, loadPortfolio, portfolioMeta } from '../portfolio/portfolio.ts';
import { registerWebhook } from '../telegram/bot.ts';
import { notifyOwner, tg } from '../telegram/api.ts';
import { healthReport } from './health.ts';
import { sanitizeSection } from './settings-validate.ts';

type Handler = (ctx: { env: Env; req: Request; url: URL; params: string[]; body: () => Promise<Record<string, unknown>> }) => Promise<Response>;
const routes: { method: string; re: RegExp; h: Handler }[] = [];
function route(method: string, path: string, h: Handler) {
  routes.push({ method, re: new RegExp('^' + path.replace(/:([a-z]+)/g, '([A-Za-z0-9_]+)') + '$'), h });
}

const count = async (env: Env, sql: string, ...b: unknown[]) => ((await env.DB.prepare(sql).bind(...b).first<{ n: number }>())?.n ?? 0);

// ---------- overview ----------
route('GET', '/api/overview', async ({ env }) => {
  const s = await getSettings(env);
  const since = new Date(Date.now() - 7 * 86400_000).toISOString();
  const stats = {
    discovered_7d: await count(env, 'SELECT COUNT(*) n FROM leads WHERE discovered_at > ?', since),
    qualified: await count(env, "SELECT COUNT(*) n FROM leads WHERE status NOT IN ('new','rejected')"),
    contacted: await count(env, "SELECT COUNT(DISTINCT lead_id) n FROM messages WHERE direction='out' AND status IN ('sent','dry_run')"),
    contacted_live: await count(env, "SELECT COUNT(DISTINCT lead_id) n FROM messages WHERE direction='out' AND status='sent'"),
    replies: await count(env, "SELECT COUNT(*) n FROM messages WHERE direction='in' AND classification NOT IN ('bounce','auto_reply')"),
    interested: await count(env, "SELECT COUNT(*) n FROM leads WHERE status IN ('interested','handoff')"),
    drafts_waiting: await count(env, "SELECT COUNT(*) n FROM drafts WHERE status IN ('draft','blocked')"),
    queued: await count(env, "SELECT COUNT(*) n FROM messages WHERE direction='out' AND status='queued'"),
  };
  const activity = (await env.DB.prepare('SELECT at, actor, action, entity_type, entity_id FROM audit_log ORDER BY id DESC LIMIT 15').all()).results;
  const errors = (await env.DB.prepare("SELECT job, started_at, detail FROM job_runs WHERE status='error' ORDER BY started_at DESC LIMIT 5").all()).results;
  const sourceErrors = (await env.DB.prepare("SELECT name, last_error, last_run_at FROM sources WHERE last_status='error' LIMIT 5").all()).results;
  const ai = {
    groq: { ...(await usageToday(env, 'groq')), budget: s.ai.daily_budget_groq, paused_until: await providerPausedUntil(env, 'groq') },
    workers_ai: { ...(await usageToday(env, 'workers_ai')), budget: s.ai.daily_budget_workers_ai, paused_until: await providerPausedUntil(env, 'workers_ai') },
  };
  return json({ stats, activity, errors, sourceErrors, ai, automation: s.automation, limits: s.limits, last_tick: await getState(env, 'last_tick', null) });
});

route('GET', '/api/health', async ({ env }) => json(await healthReport(env, await getSettings(env))));

route('POST', '/api/pause', async ({ env, body }) => {
  const b = await body();
  const s = await getSettings(env);
  s.automation.global_pause = bool(b.paused, 'paused');
  await saveSection(env, 'automation', s.automation);
  await audit(env, 'owner', s.automation.global_pause ? 'automation.paused' : 'automation.resumed', null, null, {});
  return json({ ok: true, automation: s.automation });
});

// ---------- leads ----------
route('GET', '/api/leads', async ({ env, url }) => {
  const q = url.searchParams.get('q')?.slice(0, 100) ?? '';
  const status = url.searchParams.get('status') ?? '';
  const source = url.searchParams.get('source') ?? '';
  const limit = Math.min(100, Number(url.searchParams.get('limit') || 50));
  const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
  const where: string[] = [];
  const b: unknown[] = [];
  if (q) {
    where.push('(title LIKE ? OR summary LIKE ? OR client_name LIKE ? OR contact_email LIKE ?)');
    b.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
  }
  if (status && (LEAD_STATUSES as readonly string[]).includes(status)) {
    where.push('status = ?');
    b.push(status);
  }
  if (source) {
    where.push('source_id = ?');
    b.push(source);
  }
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const rows = (await env.DB.prepare(`SELECT id, title, client_name, contact_email, source_id, source_url, status, match_score, match_rationale, category, budget, discovered_at, listing_date, flags, next_action FROM leads ${w} ORDER BY discovered_at DESC LIMIT ? OFFSET ?`).bind(...b, limit, offset).all()).results;
  const total = await count(env, `SELECT COUNT(*) n FROM leads ${w}`, ...b);
  return json({ leads: rows, total, statuses: LEAD_STATUSES });
});

route('POST', '/api/leads', async ({ env, body }) => {
  const b = await body();
  const url = str(b.url, 'url', { optional: true, max: 2048 });
  if (url && !isHttpUrl(url)) throw new HttpError(400, 'url must be http(s)');
  const title = str(b.title, 'title', { max: 300, optional: !!url }) || url;
  const email = str(b.contact_email, 'contact_email', { optional: true, max: 254 });
  if (email && !normalizeEmail(email)) throw new HttpError(400, 'contact_email is invalid');
  const r = await ingestItem(env, null, { url, title, text: str(b.text, 'text', { optional: true, max: 20000 }), published: null, author: '' }, 'owner', {
    client_name: str(b.client_name, 'client_name', { optional: true, max: 200 }),
    contact_email: email,
    budget: str(b.budget, 'budget', { optional: true, max: 120 }),
    location: str(b.location, 'location', { optional: true, max: 120 }),
    notes: str(b.notes, 'notes', { optional: true, max: 4000 }),
  });
  return json(r, r.inserted ? 201 : 200);
});

route('GET', '/api/leads/:id', async ({ env, params }) => {
  const id = idParam(params[0]);
  const lead = await getLead(env, id);
  const drafts = (await env.DB.prepare('SELECT * FROM drafts WHERE lead_id=? ORDER BY created_at DESC').bind(id).all()).results;
  const messages = (await env.DB.prepare('SELECT id, direction, channel, from_addr, to_addr, subject, body_text, status, attempts, last_error, classification, provider_result, created_at, sent_at, received_at FROM messages WHERE lead_id=? ORDER BY created_at').bind(id).all()).results;
  const auditRows = (await env.DB.prepare("SELECT at, actor, action, detail FROM audit_log WHERE entity_id=? OR (entity_type='draft' AND entity_id IN (SELECT id FROM drafts WHERE lead_id=?)) OR (entity_type='message' AND entity_id IN (SELECT id FROM messages WHERE lead_id=?)) ORDER BY id DESC LIMIT 100").bind(id, id, id).all()).results;
  const handoffs = (await env.DB.prepare('SELECT * FROM handoffs WHERE lead_id=? ORDER BY created_at DESC').bind(id).all()).results;
  return json({ lead, drafts, messages, audit: auditRows, handoffs });
});

const EDITABLE_LEAD = ['title', 'client_name', 'contact_email', 'contact_url', 'budget', 'location', 'requirements', 'summary', 'notes', 'next_action'] as const;
route('PATCH', '/api/leads/:id', async ({ env, params, body }) => {
  const id = idParam(params[0]);
  await getLead(env, id);
  const b = await body();
  const sets: string[] = [];
  const vals: unknown[] = [];
  for (const k of EDITABLE_LEAD) {
    if (b[k] === undefined) continue;
    let v = str(b[k], k, { optional: true, max: k === 'notes' || k === 'requirements' || k === 'summary' ? 8000 : 500 });
    if (k === 'contact_email' && v) {
      const e = normalizeEmail(v);
      if (!e) throw new HttpError(400, 'contact_email is invalid');
      v = e;
    }
    if (k === 'contact_url' && v && !isHttpUrl(v)) throw new HttpError(400, 'contact_url must be http(s)');
    sets.push(`${k}=?`);
    vals.push(v || null);
  }
  if (!sets.length) throw new HttpError(400, 'Nothing to update');
  if (b.contact_email !== undefined) {
    sets.push('contact_method=?');
    vals.push(b.contact_email ? 'email' : 'platform');
  }
  await env.DB.prepare(`UPDATE leads SET ${sets.join(', ')}, updated_at=? WHERE id=?`).bind(...vals, nowIso(), id).run();
  await audit(env, 'owner', 'lead.edited', 'lead', id, { fields: Object.keys(b).filter((k) => (EDITABLE_LEAD as readonly string[]).includes(k)) });
  return json({ lead: await getLead(env, id) });
});

route('POST', '/api/leads/:id/status', async ({ env, params, body }) => {
  const id = idParam(params[0]);
  const b = await body();
  const to = oneOf(b.status, 'status', LEAD_STATUSES) as LeadStatus;
  const reason = str(b.reason, 'reason', { optional: true, max: 300 }) || 'owner action';
  if (to === 'closed_won' || to === 'closed_lost') {
    if (b.confirm !== true) throw new HttpError(400, 'Closing a deal requires confirm: true');
  }
  if (['rejected', 'paused', 'blocked', 'opted_out', 'closed_lost', 'closed_won', 'not_interested'].includes(to)) await haltLeadOutreach(env, id, `owner set ${to}`);
  if (to === 'opted_out') {
    const lead = await getLead(env, id);
    if (lead.contact_email) await suppress(env, lead.contact_email, 'owner marked opted out', 'owner');
  }
  const status = await transitionLead(env, id, to, 'owner', reason);
  return json({ status });
});

route('POST', '/api/leads/:id/analyze', async ({ env, params }) => {
  const id = idParam(params[0]);
  const s = await getSettings(env);
  const lead = await getLead(env, id);
  const a = await analyzeLead(env, s, lead);
  await env.DB.prepare('UPDATE leads SET summary=?, requirements=?, category=?, match_score=?, match_rationale=?, updated_at=? WHERE id=?').bind(a.summary, a.client_needs.join('; '), a.category, a.match_score, a.rationale, nowIso(), id).run();
  if (a.red_flags.includes('possible_injection')) {
    const flags = new Set(safeJson<string[]>(lead.flags, []));
    flags.add('possible_injection');
    await env.DB.prepare('UPDATE leads SET flags=? WHERE id=?').bind(JSON.stringify([...flags]), id).run();
  }
  await audit(env, 'ai', 'lead.analyzed', 'lead', id, { score: a.match_score, manual: true });
  return json({ analysis: a });
});

route('POST', '/api/leads/:id/inspect', async ({ env, params }) => {
  const id = idParam(params[0]);
  const lead = await getLead(env, id);
  if (!lead.source_url) throw new HttpError(400, 'Lead has no source URL');
  return json({ form_info: await inspectListing(env, id, lead.source_url) });
});

route('POST', '/api/leads/:id/draft', async ({ env, params, body }) => {
  const id = idParam(params[0]);
  const b = await body();
  const s = await getSettings(env);
  if (b.manual === true) {
    const lead = await getLead(env, id);
    const d = await saveDraft(env, s, lead, { kind: oneOf(b.kind ?? 'initial', 'kind', ['initial', 'followup', 'reply'] as const), channel: b.channel ? oneOf(b.channel, 'channel', ['email', 'form', 'manual'] as const) : undefined, subject: str(b.subject, 'subject', { max: 200 }), body: str(b.body, 'body', { max: 20000 }) }, 'owner');
    return json({ draft: d }, 201);
  }
  const kind = oneOf(b.kind ?? 'initial', 'kind', ['initial', 'followup'] as const);
  return json({ draft: await generateDraft(env, s, id, kind, 'owner') }, 201);
});

route('DELETE', '/api/leads/:id', async ({ env, params }) => {
  const id = idParam(params[0]);
  await getLead(env, id);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM messages WHERE lead_id=?').bind(id),
    env.DB.prepare('DELETE FROM drafts WHERE lead_id=?').bind(id),
    env.DB.prepare('DELETE FROM handoffs WHERE lead_id=?').bind(id),
    env.DB.prepare('DELETE FROM leads WHERE id=?').bind(id),
  ]);
  await audit(env, 'owner', 'lead.deleted', 'lead', id, {});
  return json({ ok: true });
});

// ---------- drafts ----------
route('GET', '/api/drafts', async ({ env, url }) => {
  const st = url.searchParams.get('status') || 'open';
  const where = st === 'open' ? "d.status IN ('draft','blocked')" : st === 'all' ? '1=1' : 'd.status = ?';
  const stmt = env.DB.prepare(`SELECT d.*, l.title AS lead_title, l.source_url, l.match_score, l.status AS lead_status, l.flags AS lead_flags FROM drafts d JOIN leads l ON l.id=d.lead_id WHERE ${where} ORDER BY d.created_at DESC LIMIT 100`);
  const rows = (st === 'open' || st === 'all' ? await stmt.all() : await stmt.bind(st).all()).results;
  const s = await getSettings(env);
  return json({ drafts: rows, dry_run: s.automation.dry_run, mode: s.automation.mode });
});

route('PATCH', '/api/drafts/:id', async ({ env, params, body }) => {
  const id = idParam(params[0]);
  const d = await getDraft(env, id);
  if (!['draft', 'blocked'].includes(d.status)) throw new HttpError(409, `Draft is ${d.status}`);
  const b = await body();
  const s = await getSettings(env);
  const lead = await getLead(env, d.lead_id);
  // Re-save so guardrails are re-evaluated on the edited text; the old draft is superseded.
  const nd = await saveDraft(env, s, lead, { kind: d.kind, channel: d.channel, subject: str(b.subject ?? d.subject ?? '', 'subject', { max: 200, optional: true }), body: str(b.body ?? d.body, 'body', { max: 20000 }), inReplyTo: d.in_reply_to, aiMeta: { ...safeJson(d.ai_meta, {}), edited_from: d.id } }, 'owner');
  if (nd.id !== d.id) await env.DB.prepare("UPDATE drafts SET status='superseded', updated_at=? WHERE id=? AND status IN ('draft','blocked')").bind(nowIso(), d.id).run();
  return json({ draft: nd });
});

route('POST', '/api/drafts/:id/approve', async ({ env, params, body }) => {
  const id = idParam(params[0]);
  const b = await body();
  if (b.confirm !== true) throw new HttpError(400, 'Approval requires confirm: true');
  const s = await getSettings(env);
  return json(await approveDraft(env, s, id, 'owner', 'owner'));
});

route('POST', '/api/drafts/:id/reject', async ({ env, params }) => json({ ok: await rejectDraft(env, idParam(params[0]), 'owner') }));

route('POST', '/api/drafts/:id/regenerate', async ({ env, params }) => {
  const d = await getDraft(env, idParam(params[0]));
  if (d.kind === 'reply') throw new HttpError(400, 'Regenerate replies from the conversation (reprocess the inbound message)');
  const s = await getSettings(env);
  return json({ draft: await generateDraft(env, s, d.lead_id, d.kind, 'owner') });
});

route('POST', '/api/drafts/:id/manual-sent', async ({ env, params }) => {
  await markManualSent(env, idParam(params[0]));
  return json({ ok: true });
});

// ---------- conversations ----------
route('GET', '/api/conversations', async ({ env }) => {
  const s = await getSettings(env);
  const rows = (
    await env.DB.prepare(
      `SELECT m.id, m.lead_id, m.from_addr, m.subject, m.body_text, m.classification, m.received_at, l.title AS lead_title, l.status AS lead_status
       FROM messages m LEFT JOIN leads l ON l.id=m.lead_id WHERE m.direction='in' ORDER BY m.received_at DESC LIMIT 100`,
    ).all()
  ).results;
  const handoffs = (await env.DB.prepare('SELECT h.*, l.title FROM handoffs h JOIN leads l ON l.id=h.lead_id ORDER BY h.created_at DESC LIMIT 30').all()).results;
  return json({
    inbound_configured: s.email.inbound_mode !== 'none' && !!s.email.inbound_address,
    inbound_mode: s.email.inbound_mode,
    inbound_address: s.email.inbound_address,
    messages: rows,
    handoffs,
  });
});

route('POST', '/api/messages/:id/reprocess', async ({ env, params }) => {
  const id = idParam(params[0]);
  await env.DB.prepare("UPDATE messages SET classification='pending' WHERE id=? AND direction='in' AND lead_id IS NOT NULL").bind(id).run();
  return json({ result: await processInbound(env, await getSettings(env), id) });
});

route('POST', '/api/messages/:id/assign', async ({ env, params, body }) => {
  const id = idParam(params[0]);
  const leadId = idParam((await body()).lead_id, 'lead_id');
  await getLead(env, leadId);
  await env.DB.prepare("UPDATE messages SET lead_id=?, classification='pending' WHERE id=? AND direction='in'").bind(leadId, id).run();
  await audit(env, 'owner', 'message.assigned', 'message', id, { lead_id: leadId });
  return json({ result: await processInbound(env, await getSettings(env), id) });
});

// ---------- sources ----------
route('GET', '/api/adapters', async () => json({ adapters: ADAPTERS, presets: PRESET_SOURCES }));
route('GET', '/api/sources', async ({ env }) => json({ sources: (await env.DB.prepare('SELECT * FROM sources ORDER BY created_at').all()).results }));

function sourceConfig(type: string, cfg: unknown): Record<string, string> {
  const info = ADAPTERS.find((a) => a.type === type);
  if (!info) throw new HttpError(400, 'Unknown source type');
  const c = (cfg && typeof cfg === 'object' ? cfg : {}) as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const f of info.configFields) {
    const v = str(c[f.key], f.label, { optional: true, max: 1000 });
    if (f.key === 'url' && v && !isHttpUrl(v)) throw new HttpError(400, 'Feed URL must be http(s)');
    out[f.key] = v;
  }
  return out;
}

function formPolicy(p: unknown): string {
  if (p === undefined) return '{}';
  if (!p || typeof p !== 'object') throw new HttpError(400, 'form_policy must be an object');
  const o = p as Record<string, unknown>;
  if (o.endpoint && !isHttpUrl(o.endpoint)) throw new HttpError(400, 'form_policy.endpoint must be http(s)');
  const fields = o.fields && typeof o.fields === 'object' ? Object.fromEntries(Object.entries(o.fields as Record<string, unknown>).slice(0, 30).map(([k, v]) => [k.slice(0, 80), String(v).slice(0, 2000)])) : undefined;
  return JSON.stringify({ allowed: o.allowed === true, endpoint: o.endpoint || undefined, encoding: o.encoding === 'json' ? 'json' : 'form', fields, success_text: o.success_text ? String(o.success_text).slice(0, 200) : undefined });
}

route('POST', '/api/sources', async ({ env, body }) => {
  const b = await body();
  const type = oneOf(b.type, 'type', ['rss', 'hn_algolia', 'brave_search', 'manual'] as const);
  const id = newId('src');
  const now = nowIso();
  await env.DB.prepare('INSERT INTO sources (id, name, type, config, enabled, auto_send, form_policy, notes, last_status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .bind(id, str(b.name, 'name', { max: 120 }), type, JSON.stringify(sourceConfig(type, b.config)), b.enabled === true ? 1 : 0, b.auto_send === true ? 1 : 0, formPolicy(b.form_policy), str(b.notes, 'notes', { optional: true, max: 1000 }), 'never', now, now)
    .run();
  await audit(env, 'owner', 'source.created', 'source', id, { type });
  return json({ id }, 201);
});

route('PATCH', '/api/sources/:id', async ({ env, params, body }) => {
  const id = idParam(params[0]);
  const src = await env.DB.prepare('SELECT * FROM sources WHERE id=?').bind(id).first<{ type: string }>();
  if (!src) throw new HttpError(404, 'Source not found');
  const b = await body();
  const sets: string[] = [];
  const v: unknown[] = [];
  if (b.name !== undefined) (sets.push('name=?'), v.push(str(b.name, 'name', { max: 120 })));
  if (b.config !== undefined) (sets.push('config=?'), v.push(JSON.stringify(sourceConfig(src.type, b.config))));
  if (b.enabled !== undefined) (sets.push('enabled=?'), v.push(bool(b.enabled, 'enabled') ? 1 : 0));
  if (b.auto_send !== undefined) (sets.push('auto_send=?'), v.push(bool(b.auto_send, 'auto_send') ? 1 : 0));
  if (b.form_policy !== undefined) (sets.push('form_policy=?'), v.push(formPolicy(b.form_policy)));
  if (b.notes !== undefined) (sets.push('notes=?'), v.push(str(b.notes, 'notes', { optional: true, max: 1000 })));
  if (b.run_now === true) sets.push('next_run_at=NULL');
  if (!sets.length) throw new HttpError(400, 'Nothing to update');
  await env.DB.prepare(`UPDATE sources SET ${sets.join(', ')}, updated_at=? WHERE id=?`).bind(...v, nowIso(), id).run();
  await audit(env, 'owner', 'source.updated', 'source', id, { fields: Object.keys(b) });
  return json({ ok: true });
});

route('DELETE', '/api/sources/:id', async ({ env, params }) => {
  const id = idParam(params[0]);
  await env.DB.prepare('DELETE FROM sources WHERE id=?').bind(id).run();
  await audit(env, 'owner', 'source.deleted', 'source', id, {});
  return json({ ok: true });
});

route('POST', '/api/sources/:id/test', async ({ env, params }) => {
  const id = idParam(params[0]);
  const s = await getSettings(env);
  const r = await jobDiscovery(env, s, new Date(), id, 5);
  return json(r);
});

// ---------- settings ----------
route('GET', '/api/settings', async ({ env }) => json({ settings: await getSettings(env) }));
route('PUT', '/api/settings/:section', async ({ env, params, body }) => {
  const section = params[0] as SettingsSection;
  if (!SECTIONS.includes(section)) throw new HttpError(404, 'Unknown settings section');
  const s = await getSettings(env);
  const b = await body();
  const input = Object.fromEntries(Object.entries(b).filter(([k]) => !k.startsWith('confirm_')));
  const next = sanitizeSection(section, input, s[section]);
  if (section === 'automation') {
    const a = next as typeof s.automation;
    if (s.automation.dry_run && !a.dry_run && b.confirm_live !== true) throw new HttpError(400, 'Turning off dry-run requires confirm_live: true');
    if (s.automation.mode !== 'auto' && a.mode === 'auto' && b.confirm_auto !== true) throw new HttpError(400, 'Enabling automatic mode requires confirm_auto: true');
  }
  if (section === 'schedule') {
    const sc = next as typeof s.schedule;
    if (sc.send_window_start_utc === sc.send_window_end_utc) throw new HttpError(400, 'Send window start and end cannot be equal');
  }
  await saveSection(env, section, next);
  await audit(env, 'owner', 'settings.updated', 'settings', section, { keys: Object.keys(b).filter((k) => !k.startsWith('confirm')) });
  return json({ settings: await getSettings(env) });
});

// ---------- integrations / secrets ----------
route('GET', '/api/integrations', async ({ env }) => {
  const s = await getSettings(env);
  let webhook: unknown = null;
  if (env.TELEGRAM_BOT_TOKEN) {
    const r = await tg(env, 'getWebhookInfo', {});
    const info = (r.result ?? {}) as Record<string, unknown>;
    webhook = r.ok ? { url: info.url, pending_update_count: info.pending_update_count, last_error_message: info.last_error_message, last_error_date: info.last_error_date } : { error: r.description };
  }
  return json({
    secrets: await listSecretsMasked(env),
    health: await healthReport(env, s),
    telegram: { webhook, owner_id_set: /^\d+$/.test(env.TELEGRAM_OWNER_ID || ''), bot_token_set: !!env.TELEGRAM_BOT_TOKEN },
    access: { configured: !!(env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD), team: env.ACCESS_TEAM_DOMAIN || null },
    owner_mail_binding: !!env.OWNER_MAIL,
    notify_from: env.NOTIFY_FROM || null,
    worker_secrets: {
      SECRETS_ENCRYPTION_KEY: !!env.SECRETS_ENCRYPTION_KEY,
      SECRETS_ENCRYPTION_KEY_PREVIOUS: !!env.SECRETS_ENCRYPTION_KEY_PREVIOUS,
      SESSION_SIGNING_KEY: !!env.SESSION_SIGNING_KEY,
      TELEGRAM_BOT_TOKEN: !!env.TELEGRAM_BOT_TOKEN,
      TELEGRAM_WEBHOOK_SECRET: !!env.TELEGRAM_WEBHOOK_SECRET,
    },
  });
});

route('PUT', '/api/secrets/:name', async ({ env, params, body }) => {
  const name = params[0];
  if (!isManagedSecret(name)) throw new HttpError(404, 'Unknown secret');
  const value = str((await body()).value, 'value', { max: 4096 });
  const masked = await putSecret(env, name, value);
  await audit(env, 'owner', 'secret.replaced', 'secret', name, {});
  return json({ name, masked });
});

route('DELETE', '/api/secrets/:name', async ({ env, params }) => {
  const name = params[0];
  if (!isManagedSecret(name)) throw new HttpError(404, 'Unknown secret');
  await deleteSecret(env, name);
  await audit(env, 'owner', 'secret.deleted', 'secret', name, {});
  return json({ ok: true });
});

route('POST', '/api/secrets/reencrypt', async ({ env }) => {
  const r = await reencryptAll(env);
  await audit(env, 'owner', 'secret.reencrypted', 'secret', null, r);
  return json(r);
});

route('POST', '/api/integrations/test', async ({ env, body }) => {
  const target = oneOf((await body()).target, 'target', ['groq', 'workers_ai', 'email', 'telegram', 'notify_email'] as const);
  const s = await getSettings(env);
  let r: { ok: boolean; message: string };
  if (target === 'groq' || target === 'workers_ai') {
    r = await testProvider(env, s, target);
    if (target === 'groq') await recordSecretTest(env, 'groq_api_key', r.ok, r.message).catch(() => undefined);
  } else if (target === 'email') {
    r = await testOutbound(env, s);
    await recordSecretTest(env, s.email.provider === 'resend' ? 'resend_api_key' : 'smtp_password', r.ok, r.message).catch(() => undefined);
  } else if (target === 'telegram') {
    const t = await notifyOwner(env, '✅ Test message from your lead dashboard.');
    r = { ok: t.ok, message: t.ok ? 'Telegram message delivered to the owner chat' : `Telegram: ${t.description}. Did you press Start in the bot first?` };
  } else {
    const t = await notifyOwnerEmail(env, s, 'Test notification from your lead dashboard', 'If you can read this, owner email notifications work.');
    r = { ok: t.ok, message: t.detail };
  }
  await audit(env, 'owner', 'integration.tested', 'integration', target, { ok: r.ok, message: r.message });
  return json(r);
});

route('POST', '/api/email/test-send', async ({ env, body }) => {
  const to = normalizeEmail(str((await body()).to, 'to', { max: 254 }));
  if (!to) throw new HttpError(400, 'Invalid address');
  const s = await getSettings(env);
  if (s.automation.global_pause) throw new HttpError(409, 'Automation is paused');
  const messageId = newMessageId(s.email.sender_email || 'test@invalid');
  const r = await deliver(env, s, { fromName: s.email.sender_name, fromEmail: s.email.sender_email, to, replyTo: s.email.inbound_address || s.email.reply_to || undefined, subject: 'Test email from your lead dashboard', text: 'This is a test message sent from your lead dashboard. Reply to it to test inbound threading (if inbound is configured).', messageId }, 'test-' + messageId);
  await env.DB.prepare("INSERT INTO messages (id, direction, channel, message_id, to_addr, subject, body_text, status, created_at, sent_at, provider_result, last_error) VALUES (?, 'out','email',?,?,?,?,?,?,?,?,?)")
    .bind(newId('msg'), messageId, to, 'Test email', 'test', r.accepted ? 'sent' : 'failed', nowIso(), r.accepted ? nowIso() : null, r.detail.slice(0, 300), r.accepted ? null : r.detail.slice(0, 300))
    .run();
  await audit(env, 'owner', 'email.test_send', 'message', null, { to, accepted: r.accepted, detail: r.detail });
  return json({ ok: r.accepted, message: r.accepted ? `Accepted by provider (${r.detail}). Check the inbox; acceptance is not proof of delivery.` : r.detail });
});

route('POST', '/api/telegram/register-webhook', async ({ env, url }) => {
  const r = await registerWebhook(env, url.origin);
  await audit(env, 'owner', 'telegram.webhook_registered', 'integration', 'telegram', r);
  return json(r, r.ok ? 200 : 400);
});

route('GET', '/api/ai/models', async ({ env }) => {
  try {
    return json({ groq: await listGroqModels(env) });
  } catch (e) {
    return json({ groq: [], error: (e as Error).message });
  }
});

// ---------- portfolio ----------
route('GET', '/api/portfolio', async ({ env }) => json({ ...(await loadPortfolio(env)), meta: await portfolioMeta(env), portfolio_url: env.PORTFOLIO_URL }));
route('POST', '/api/portfolio/import', async ({ env }) => json(await importPortfolio(env)));
route('POST', '/api/portfolio/reviewed', async ({ env }) => {
  await setState(env, 'portfolio_last_reviewed', nowIso());
  await audit(env, 'owner', 'portfolio.reviewed', 'portfolio', null, {});
  return json({ ok: true });
});

for (const kind of ['services', 'projects'] as const) {
  const table = kind === 'services' ? 'portfolio_services' : 'portfolio_projects';
  const fields = kind === 'services' ? ['name', 'description', 'starting_price', 'keywords'] : ['name', 'url', 'summary', 'tags'];
  route('POST', `/api/portfolio/${kind}`, async ({ env, body }) => {
    const b = await body();
    const id = newId(kind === 'services' ? 'svc' : 'prj');
    const vals = fields.map((f) => str(b[f], f, { optional: f !== 'name', max: f === 'summary' || f === 'description' ? 2000 : 300 }));
    if (kind === 'projects' && vals[1] && !isHttpUrl(vals[1])) throw new HttpError(400, 'url must be http(s)');
    await env.DB.prepare(`INSERT INTO ${table} (id, ${fields.join(', ')}, verified, ${kind === 'projects' ? "origin, " : ''}updated_at) VALUES (?, ${fields.map(() => '?').join(', ')}, ?, ${kind === 'projects' ? "'manual', " : ''}?)`)
      .bind(id, ...vals, b.verified === true ? 1 : 0, nowIso())
      .run();
    await audit(env, 'owner', `portfolio.${kind}.created`, kind, id, {});
    return json({ id }, 201);
  });
  route('PATCH', `/api/portfolio/${kind}/:id`, async ({ env, params, body }) => {
    const id = idParam(params[0]);
    const b = await body();
    const sets: string[] = [];
    const v: unknown[] = [];
    for (const f of fields) {
      if (b[f] === undefined) continue;
      const val = str(b[f], f, { optional: f !== 'name', max: f === 'summary' || f === 'description' ? 2000 : 300 });
      if (f === 'url' && val && !isHttpUrl(val)) throw new HttpError(400, 'url must be http(s)');
      sets.push(`${f}=?`);
      v.push(val);
    }
    if (b.verified !== undefined) (sets.push('verified=?'), v.push(bool(b.verified, 'verified') ? 1 : 0));
    if (!sets.length) throw new HttpError(400, 'Nothing to update');
    await env.DB.prepare(`UPDATE ${table} SET ${sets.join(', ')}, updated_at=? WHERE id=?`).bind(...v, nowIso(), id).run();
    await setState(env, 'portfolio_last_reviewed', nowIso());
    await audit(env, 'owner', `portfolio.${kind}.updated`, kind, id, { fields: Object.keys(b) });
    return json({ ok: true });
  });
  route('DELETE', `/api/portfolio/${kind}/:id`, async ({ env, params }) => {
    const id = idParam(params[0]);
    await env.DB.prepare(`DELETE FROM ${table} WHERE id=?`).bind(id).run();
    await audit(env, 'owner', `portfolio.${kind}.deleted`, kind, id, {});
    return json({ ok: true });
  });
}

// ---------- audit / jobs ----------
route('GET', '/api/audit', async ({ env, url }) => {
  const action = url.searchParams.get('action') ?? '';
  const limit = Math.min(500, Number(url.searchParams.get('limit') || 200));
  const rows = action
    ? (await env.DB.prepare('SELECT * FROM audit_log WHERE action LIKE ? ORDER BY id DESC LIMIT ?').bind(`${action}%`, limit).all()).results
    : (await env.DB.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').bind(limit).all()).results;
  return json({ audit: rows });
});

route('GET', '/api/jobs', async ({ env }) => {
  const runs = (await env.DB.prepare('SELECT * FROM job_runs ORDER BY started_at DESC LIMIT 60').all()).results;
  const sends = (await env.DB.prepare("SELECT id, lead_id, channel, to_addr, status, attempts, last_error, created_at, sent_at, next_attempt_at FROM messages WHERE direction='out' ORDER BY created_at DESC LIMIT 60").all()).results;
  const s = await getSettings(env);
  return json({ runs, sends, last_tick: await getState(env, 'last_tick', null), schedule: s.schedule, cron: '*/15 * * * * (UTC)' });
});

route('POST', '/api/jobs/run', async ({ env, body }) => {
  const job = oneOf((await body()).job, 'job', ['discovery', 'qualify', 'send', 'followups', 'inbound_retry', 'maintenance'] as const);
  const s = await getSettings(env);
  const now = new Date();
  const r =
    job === 'discovery' ? await jobDiscovery(env, s, now) :
    job === 'qualify' ? await jobQualify(env, s) :
    job === 'send' ? await processSendQueue(env, s, now, { ignoreWindow: true }) :
    job === 'followups' ? await jobFollowups(env, s, now) :
    job === 'inbound_retry' ? await jobInboundRetry(env, s) :
    await jobMaintenance(env, s, now);
  await audit(env, 'owner', 'job.run_manual', 'job', job, {});
  return json({ job, result: r });
});

// ---------- data controls ----------
route('GET', '/api/export', async ({ env, url }) => {
  const type = oneOf(url.searchParams.get('type') || 'all', 'type', ['leads', 'messages', 'all'] as const);
  const data: Record<string, unknown> = { exported_at: nowIso() };
  if (type !== 'messages') data.leads = (await env.DB.prepare('SELECT * FROM leads').all()).results;
  if (type !== 'leads') {
    data.messages = (await env.DB.prepare('SELECT * FROM messages').all()).results;
    data.drafts = (await env.DB.prepare('SELECT * FROM drafts').all()).results;
  }
  if (type === 'all') {
    data.handoffs = (await env.DB.prepare('SELECT * FROM handoffs').all()).results;
    data.suppression = (await env.DB.prepare('SELECT * FROM suppression').all()).results;
    data.sources = (await env.DB.prepare('SELECT * FROM sources').all()).results;
  }
  await audit(env, 'owner', 'data.exported', null, null, { type });
  return new Response(JSON.stringify(data, null, 2), { headers: { 'Content-Type': 'application/json', 'Content-Disposition': `attachment; filename="freelance-leads-${type}-${nowIso().slice(0, 10)}.json"`, 'Cache-Control': 'no-store' } });
});

route('GET', '/api/suppression', async ({ env }) => json({ suppression: (await env.DB.prepare('SELECT * FROM suppression ORDER BY created_at DESC LIMIT 1000').all()).results }));
route('POST', '/api/suppression', async ({ env, body }) => {
  const b = await body();
  const a = str(b.address, 'address', { max: 254 }).toLowerCase();
  if (!a.startsWith('@') && !normalizeEmail(a)) throw new HttpError(400, 'Enter an email or @domain');
  if (a.startsWith('@') && !/^@[a-z0-9.-]+\.[a-z]{2,}$/.test(a)) throw new HttpError(400, 'Invalid domain');
  await suppress(env, a, str(b.reason, 'reason', { optional: true, max: 200 }) || 'added by owner', 'owner');
  return json({ ok: true });
});
route('DELETE', '/api/suppression', async ({ env, url }) => {
  const a = (url.searchParams.get('address') || '').toLowerCase();
  if (!a) throw new HttpError(400, 'address required');
  await env.DB.prepare('DELETE FROM suppression WHERE address=?').bind(a).run();
  await audit(env, 'owner', 'suppression.removed', 'suppression', a, {});
  return json({ ok: true });
});

route('POST', '/api/data/delete-all', async ({ env, body }) => {
  const b = await body();
  if (b.confirm !== 'DELETE ALL LEADS') throw new HttpError(400, 'Type DELETE ALL LEADS to confirm');
  const keepSuppression = b.keep_suppression !== false;
  const stmts = [
    env.DB.prepare('DELETE FROM messages'),
    env.DB.prepare('DELETE FROM drafts'),
    env.DB.prepare('DELETE FROM handoffs'),
    env.DB.prepare('DELETE FROM leads'),
    env.DB.prepare('DELETE FROM job_runs'),
  ];
  if (!keepSuppression) stmts.push(env.DB.prepare('DELETE FROM suppression'));
  await env.DB.batch(stmts);
  await audit(env, 'owner', 'data.deleted_all', null, null, { keep_suppression: keepSuppression });
  return json({ ok: true });
});

export async function handleApi(req: Request, env: Env, url: URL): Promise<Response | null> {
  for (const r of routes) {
    if (r.method !== req.method) continue;
    const m = url.pathname.match(r.re);
    if (!m) continue;
    let cached: Record<string, unknown> | null = null;
    return r.h({ env, req, url, params: m.slice(1), body: async () => (cached ??= await readJson(req)) });
  }
  return null;
}
