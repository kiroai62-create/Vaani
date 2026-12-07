import type { Actor, Env } from '../env.ts';
import { audit } from '../lib/audit.ts';
import { sha256Hex } from '../lib/crypto.ts';
import type { Settings } from '../lib/settings.ts';
import { canonicalUrl, EMAIL_RE, newId, normalizeEmail, nowIso, truncate } from '../lib/util.ts';
import type { RawItem } from './adapters.ts';

export interface PrefilterResult {
  pass: boolean;
  reason: string;
  keywordHits: string[];
}

function containsTerm(hay: string, term: string): boolean {
  const t = term.trim().toLowerCase();
  if (!t) return false;
  const esc = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${esc}([^a-z0-9]|$)`, 'i').test(hay);
}

/** Cheap, deterministic filter that runs before any AI call. */
export function prefilter(item: RawItem, s: Settings, now = Date.now()): PrefilterResult {
  const hay = `${item.title}\n${item.text}`.toLowerCase();
  for (const ex of s.targeting.exclusions) if (containsTerm(hay, ex)) return { pass: false, reason: `excluded term "${ex}"`, keywordHits: [] };
  for (const g of s.targeting.geo_exclude) if (containsTerm(hay, g)) return { pass: false, reason: `excluded location "${g}"`, keywordHits: [] };
  if (s.targeting.geo_include.length && !s.targeting.geo_include.some((g) => containsTerm(hay, g)) && !/\bremote\b/i.test(hay)) {
    return { pass: false, reason: 'not in included locations (and not remote)', keywordHits: [] };
  }
  if (item.published) {
    const ageDays = (now - Date.parse(item.published)) / 86400_000;
    if (ageDays > s.targeting.max_age_days) return { pass: false, reason: `older than ${s.targeting.max_age_days} days`, keywordHits: [] };
  }
  const hits = s.targeting.keywords.filter((k) => containsTerm(hay, k));
  if (s.targeting.keywords.length && hits.length === 0) return { pass: false, reason: 'no keyword match', keywordHits: [] };
  const budget = extractBudgetUsd(hay);
  if (s.targeting.min_budget_usd && budget !== null && budget < s.targeting.min_budget_usd) {
    return { pass: false, reason: `budget ~$${budget} below minimum`, keywordHits: hits };
  }
  return { pass: true, reason: 'ok', keywordHits: hits };
}

/** Rough USD budget detection ("$500", "USD 1,200", "1.5k usd"). Null when not stated. */
export function extractBudgetUsd(text: string): number | null {
  const m = text.match(/(?:\$|usd\s?)(\d[\d,]*(?:\.\d+)?)(\s?k)?|(\d[\d,]*(?:\.\d+)?)(\s?k)?\s?(?:usd|dollars)/i);
  if (!m) return null;
  const num = parseFloat((m[1] ?? m[3]).replace(/,/g, ''));
  const k = m[2] ?? m[4];
  return Number.isFinite(num) ? Math.round(k ? num * 1000 : num) : null;
}

/** Public contact emails written in the listing text. Never guesses or scrapes hidden data. */
export function extractPublicEmails(text: string): string[] {
  // Only explicit obfuscations the poster chose ("name [at] site [dot] com").
  const deob = text.replace(/\s*[[(]\s*at\s*[\])]\s*/gi, '@').replace(/\s*[[(]\s*dot\s*[\])]\s*/gi, '.');
  const found = new Set<string>();
  for (const m of deob.matchAll(EMAIL_RE)) {
    const e = normalizeEmail(m[0]);
    if (e && !/(example\.(com|org)|noreply|no-reply|\.png$|\.jpg$)/i.test(e)) found.add(e);
  }
  return [...found].slice(0, 3);
}

export function normalizeTitle(t: string): string {
  return t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 120);
}

export async function dedupeKeyFor(url: string, title: string, contact: string | null): Promise<string> {
  if (url) return 'u:' + (await sha256Hex(canonicalUrl(url))).slice(0, 40);
  return 't:' + (await sha256Hex(normalizeTitle(title) + '|' + (contact ?? ''))).slice(0, 40);
}

export interface IngestResult {
  inserted: boolean;
  leadId?: string;
  reason?: string;
}

/** Insert a lead if it is not a duplicate (by URL, or by title+contact within 30 days). */
export async function ingestItem(
  env: Env,
  sourceId: string | null,
  item: RawItem,
  actor: Actor,
  extra: { client_name?: string; contact_email?: string; budget?: string; location?: string; notes?: string } = {},
): Promise<IngestResult> {
  const emails = extra.contact_email ? [normalizeEmail(extra.contact_email)].filter(Boolean) as string[] : extractPublicEmails(item.text);
  const contact = emails[0] ?? null;
  const key = await dedupeKeyFor(item.url, item.title, contact);
  const dupUrl = await env.DB.prepare('SELECT id FROM leads WHERE dedupe_key = ?').bind(key).first<{ id: string }>();
  if (dupUrl) return { inserted: false, leadId: dupUrl.id, reason: 'duplicate url' };
  const since = new Date(Date.now() - 30 * 86400_000).toISOString();
  const { results } = await env.DB.prepare('SELECT id, title, contact_email FROM leads WHERE discovered_at > ? AND (contact_email = ? OR ? IS NULL) LIMIT 500')
    .bind(since, contact, contact)
    .all<{ id: string; title: string; contact_email: string | null }>();
  const nt = normalizeTitle(item.title);
  const near = results.find((r) => nt.length > 8 && normalizeTitle(r.title) === nt && (r.contact_email ?? null) === contact);
  if (near) return { inserted: false, leadId: near.id, reason: 'duplicate title/contact' };

  const id = newId('lead');
  const now = nowIso();
  const res = await env.DB.prepare(
    `INSERT INTO leads (id, source_id, source_url, dedupe_key, title, client_name, contact_email, contact_url, contact_method, summary,
      budget, location, listing_date, discovered_at, status, raw_excerpt, notes, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'new',?,?,?) ON CONFLICT(dedupe_key) DO NOTHING`,
  )
    .bind(
      id,
      sourceId,
      item.url || null,
      key,
      truncate(item.title || 'Untitled listing', 300),
      extra.client_name || item.author || null,
      contact,
      item.url || null,
      contact ? 'email' : item.url ? 'platform' : 'none',
      null,
      extra.budget || null,
      extra.location || null,
      item.published,
      now,
      truncate(item.text, 8000),
      extra.notes || '',
      now,
    )
    .run();
  if ((res.meta.changes ?? 0) !== 1) return { inserted: false, reason: 'duplicate (race)' };
  await audit(env, actor, 'lead.created', 'lead', id, { source_id: sourceId, url: item.url, has_contact: !!contact });
  return { inserted: true, leadId: id };
}
