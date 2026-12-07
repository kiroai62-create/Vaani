import type { Env } from '../env.ts';
import { audit } from '../lib/audit.ts';
import { getState, setState } from '../lib/settings.ts';
import { decodeEntities, htmlToText, newId, nowIso, truncate, withTimeout } from '../lib/util.ts';

export interface Service {
  id: string;
  name: string;
  description: string;
  starting_price: string;
  keywords: string;
  verified: number;
}
export interface Project {
  id: string;
  name: string;
  url: string;
  summary: string;
  tags: string;
  verified: number;
  origin: string;
}

export async function loadPortfolio(env: Env, verifiedOnly = false) {
  const where = verifiedOnly ? ' WHERE verified = 1' : '';
  const services = (await env.DB.prepare(`SELECT * FROM portfolio_services${where} ORDER BY name`).all<Service>()).results;
  const projects = (await env.DB.prepare(`SELECT * FROM portfolio_projects${where} ORDER BY name`).all<Project>()).results;
  return { services, projects };
}

/** The only portfolio facts the AI may use: verified rows. */
export function portfolioBlock(ownerName: string, portfolioUrl: string, services: Service[], projects: Project[]): string {
  const s = services
    .map((x) => `- ${x.name}${x.description ? `: ${x.description}` : ''}${x.starting_price ? ` (starting point, negotiable: ${x.starting_price})` : ''}`)
    .join('\n');
  const p = projects.map((x) => `- [${x.id}] ${x.name}${x.url ? ` <${x.url}>` : ''}${x.summary ? `: ${x.summary}` : ''}${x.tags ? ` (tags: ${x.tags})` : ''}`).join('\n');
  return `<portfolio>\nOwner: ${ownerName}\nPortfolio: ${portfolioUrl}\nServices:\n${s || '- (none verified yet)'}\nVerified projects (use only these, reference by id):\n${p || '- (none verified yet)'}\n</portfolio>`;
}

export function extractPortfolioCandidates(html: string, baseUrl: string): { name: string; url: string; summary: string }[] {
  const out: { name: string; url: string; summary: string }[] = [];
  const seen = new Set<string>();
  // Headings followed by text, and anchor cards linking to project pages.
  const headingRe = /<h([2-4])[^>]*>([\s\S]*?)<\/h\1>([\s\S]{0,600})/gi;
  for (const m of html.matchAll(headingRe)) {
    const name = truncate(htmlToText(m[2]), 80);
    if (!name || name.length < 3 || seen.has(name.toLowerCase())) continue;
    const near = m[3];
    const p = near.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    const a = near.match(/href="([^"#]+)"/i);
    let url = '';
    if (a) {
      try {
        url = new URL(decodeEntities(a[1]), baseUrl).toString();
      } catch {
        url = '';
      }
    }
    seen.add(name.toLowerCase());
    out.push({ name, url, summary: p ? truncate(htmlToText(p[1]), 300) : '' });
    if (out.length >= 40) break;
  }
  return out;
}

/**
 * Fetch the portfolio from Cloudflare's network and store what was found as
 * UNVERIFIED import rows. Nothing becomes pitch material until you verify it.
 */
export async function importPortfolio(env: Env): Promise<{ ok: boolean; found: number; added: number; error?: string }> {
  const f = env.__fetch ?? fetch;
  const base = env.PORTFOLIO_URL.endsWith('/') ? env.PORTFOLIO_URL : env.PORTFOLIO_URL + '/';
  const pages = [base, new URL('work/', base).toString()];
  let found = 0;
  let added = 0;
  const errors: string[] = [];
  for (const url of pages) {
    try {
      const res = await withTimeout(f(url, { headers: { 'User-Agent': 'freelance-leads/0.1 (owner portfolio import)' } }), 15_000, 'portfolio fetch');
      if (!res.ok) {
        errors.push(`${url}: HTTP ${res.status}`);
        continue;
      }
      const html = (await res.text()).slice(0, 500_000);
      const items = extractPortfolioCandidates(html, url);
      found += items.length;
      for (const it of items) {
        const exists = await env.DB.prepare('SELECT id FROM portfolio_projects WHERE lower(name) = lower(?)').bind(it.name).first();
        if (exists) continue;
        await env.DB.prepare(
          "INSERT INTO portfolio_projects (id, name, url, summary, tags, verified, origin, updated_at) VALUES (?,?,?,?,?,0,'import',?)",
        )
          .bind(newId('prj'), it.name, it.url, it.summary, '', nowIso())
          .run();
        added++;
      }
    } catch (e) {
      errors.push(`${url}: ${(e as Error).message}`);
    }
  }
  const ok = errors.length < pages.length;
  await setState(env, 'portfolio_last_imported', { at: nowIso(), ok, found, added, errors });
  await audit(env, 'owner', 'portfolio.import', 'portfolio', null, { ok, found, added, errors });
  return { ok, found, added, error: errors.join('; ') || undefined };
}

export async function portfolioMeta(env: Env) {
  return {
    last_imported: await getState(env, 'portfolio_last_imported', null),
    last_reviewed_at: await getState<string | null>(env, 'portfolio_last_reviewed', null),
  };
}
