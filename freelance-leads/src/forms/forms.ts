import type { Env } from '../env.ts';
import { audit } from '../lib/audit.ts';
import { decodeEntities, htmlToText, normalizeEmail, nowIso, safeJson, truncate, withTimeout } from '../lib/util.ts';

const UA = 'freelance-leads/0.1 (+single-owner lead tool; respects robots.txt)';
const robotsCache = new Map<string, { at: number; rules: { allow: string[]; disallow: string[] } }>();

export function parseRobots(txt: string): { allow: string[]; disallow: string[] } {
  const groups: { agents: string[]; allow: string[]; disallow: string[] }[] = [];
  let cur: { agents: string[]; allow: string[]; disallow: string[] } | null = null;
  let lastWasAgent = false;
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const m = line.match(/^([a-z-]+)\s*:\s*(.*)$/i);
    if (!m) continue;
    const k = m[1].toLowerCase();
    const v = m[2].trim();
    if (k === 'user-agent') {
      if (!cur || !lastWasAgent) {
        cur = { agents: [], allow: [], disallow: [] };
        groups.push(cur);
      }
      cur.agents.push(v.toLowerCase());
      lastWasAgent = true;
    } else {
      lastWasAgent = false;
      if (!cur) continue;
      if (k === 'allow' && v) cur.allow.push(v);
      if (k === 'disallow' && v) cur.disallow.push(v);
    }
  }
  const mine = groups.find((g) => g.agents.some((a) => a.includes('freelance-leads'))) ?? groups.find((g) => g.agents.includes('*'));
  return mine ? { allow: mine.allow, disallow: mine.disallow } : { allow: [], disallow: [] };
}

function ruleMatch(path: string, rule: string): boolean {
  const re = new RegExp('^' + rule.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$'));
  return re.test(path);
}

export function robotsAllows(rules: { allow: string[]; disallow: string[] }, path: string): boolean {
  const a = rules.allow.filter((r) => ruleMatch(path, r)).sort((x, y) => y.length - x.length)[0];
  const d = rules.disallow.filter((r) => ruleMatch(path, r)).sort((x, y) => y.length - x.length)[0];
  if (!d) return true;
  if (!a) return false;
  return a.length >= d.length;
}

export async function robotsCheck(env: Env, url: string): Promise<boolean> {
  const u = new URL(url);
  const cached = robotsCache.get(u.origin);
  let rules = cached && Date.now() - cached.at < 3600_000 ? cached.rules : null;
  if (!rules) {
    const f = env.__fetch ?? fetch;
    try {
      const res = await withTimeout(f(`${u.origin}/robots.txt`, { headers: { 'User-Agent': UA } }), 8000, 'robots.txt');
      // 4xx = no restrictions; 5xx/timeouts = treat as disallowed (RFC 9309).
      if (res.status >= 500) return false;
      rules = res.ok ? parseRobots(await res.text()) : { allow: [], disallow: [] };
    } catch {
      return false;
    }
    robotsCache.set(u.origin, { at: Date.now(), rules });
  }
  return robotsAllows(rules, u.pathname + u.search);
}

export interface DetectedForm {
  action: string;
  method: string;
  fields: { name: string; type: string; required: boolean }[];
  has_captcha: boolean;
  needs_login: boolean;
}

export interface FormInfo {
  inspected_at: string;
  robots_allowed: boolean;
  http_status: number | null;
  forms: DetectedForm[];
  mailto: string[];
  apply_links: string[];
  blocked_reason?: string;
}

export function detectForms(html: string, pageUrl: string): Omit<FormInfo, 'inspected_at' | 'robots_allowed' | 'http_status'> {
  const forms: DetectedForm[] = [];
  const pageCaptcha = /g-recaptcha|hcaptcha|cf-turnstile|challenges\.cloudflare\.com|recaptcha\/api/i.test(html);
  for (const m of html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)) {
    const attrs = m[1];
    const inner = m[2];
    const action = decodeEntities(attrs.match(/action\s*=\s*"([^"]*)"/i)?.[1] ?? '');
    let abs = pageUrl;
    try {
      abs = new URL(action || pageUrl, pageUrl).toString();
    } catch {
      /* keep page url */
    }
    const method = (attrs.match(/method\s*=\s*"([^"]*)"/i)?.[1] ?? 'GET').toUpperCase();
    const fields: DetectedForm['fields'] = [];
    for (const f of inner.matchAll(/<(input|textarea|select)\b([^>]*)>/gi)) {
      const name = f[2].match(/name\s*=\s*"([^"]*)"/i)?.[1];
      if (!name) continue;
      const type = f[1].toLowerCase() === 'input' ? (f[2].match(/type\s*=\s*"([^"]*)"/i)?.[1] ?? 'text').toLowerCase() : f[1].toLowerCase();
      fields.push({ name: truncate(name, 80), type, required: /\brequired\b/i.test(f[2]) });
    }
    if (/search/i.test(action) && fields.length <= 2) continue; // site search boxes
    forms.push({
      action: abs,
      method,
      fields: fields.slice(0, 40),
      has_captcha: pageCaptcha || /captcha|turnstile/i.test(inner),
      needs_login: fields.some((x) => x.type === 'password') || /log ?in|sign ?in/i.test(htmlToText(inner).slice(0, 300)),
    });
    if (forms.length >= 5) break;
  }
  const mailto = [...new Set([...html.matchAll(/href\s*=\s*"mailto:([^"?]+)/gi)].map((x) => normalizeEmail(decodeURIComponent(x[1]))).filter(Boolean) as string[])].slice(0, 3);
  const apply_links: string[] = [];
  for (const a of html.matchAll(/<a\b[^>]*href\s*=\s*"([^"#]+)"[^>]*>([\s\S]{0,120}?)<\/a>/gi)) {
    if (/apply|submit (a )?proposal|respond|contact/i.test(htmlToText(a[2]))) {
      try {
        apply_links.push(new URL(decodeEntities(a[1]), pageUrl).toString());
      } catch {
        /* ignore */
      }
    }
    if (apply_links.length >= 5) break;
  }
  return { forms, mailto, apply_links };
}

/** Fetch the listing page (if robots.txt allows) and record forms, public mailto links and apply buttons. */
export async function inspectListing(env: Env, leadId: string, url: string): Promise<FormInfo> {
  const info: FormInfo = { inspected_at: nowIso(), robots_allowed: false, http_status: null, forms: [], mailto: [], apply_links: [] };
  if (!(await robotsCheck(env, url))) {
    info.blocked_reason = 'robots.txt disallows automated access to this page';
  } else {
    info.robots_allowed = true;
    const f = env.__fetch ?? fetch;
    try {
      const res = await withTimeout(f(url, { headers: { 'User-Agent': UA, Accept: 'text/html' } }), 15_000, 'listing fetch');
      info.http_status = res.status;
      if (res.ok) {
        const html = (await res.text()).slice(0, 800_000);
        if (/just a moment|cf-challenge|captcha-delivery|px-captcha/i.test(html.slice(0, 8000))) info.blocked_reason = 'page is behind an anti-bot check';
        else Object.assign(info, detectForms(html, url));
      } else if (res.status === 401 || res.status === 403) info.blocked_reason = `site returned HTTP ${res.status} (login or bot protection)`;
    } catch (e) {
      info.blocked_reason = (e as Error).message.slice(0, 200);
    }
  }
  const lead = await env.DB.prepare('SELECT contact_email FROM leads WHERE id=?').bind(leadId).first<{ contact_email: string | null }>();
  const email = lead?.contact_email || info.mailto[0] || null;
  await env.DB.prepare('UPDATE leads SET form_info=?, contact_email=?, contact_method=?, updated_at=? WHERE id=?')
    .bind(JSON.stringify(info), email, email ? 'email' : info.forms.length ? 'form' : 'platform', nowIso(), leadId)
    .run();
  await audit(env, 'system', 'lead.inspected', 'lead', leadId, { robots_allowed: info.robots_allowed, status: info.http_status, forms: info.forms.length, blocked: info.blocked_reason ?? null });
  return info;
}

export interface FormPolicy {
  allowed?: boolean;
  endpoint?: string;
  method?: 'POST';
  encoding?: 'form' | 'json';
  fields?: Record<string, string>; // value templates: {{owner_name}} {{sender_email}} {{subject}} {{body}} {{listing_url}}
  success_text?: string;
}

export interface FormSubmitResult {
  submitted: boolean;
  confirmed: boolean;
  detail: string;
  evidence: { status?: number; excerpt?: string; endpoint?: string };
}

/**
 * Submit a form only when every safety condition holds. Otherwise the caller
 * keeps the draft as manual copy/paste with a direct link.
 */
export async function submitForm(
  env: Env,
  policyJson: string,
  formInfoJson: string | null,
  values: { owner_name: string; sender_email: string; subject: string; body: string; listing_url: string },
): Promise<FormSubmitResult> {
  const policy = safeJson<FormPolicy>(policyJson, {});
  const info = safeJson<FormInfo | null>(formInfoJson, null);
  if (!policy.allowed) return { submitted: false, confirmed: false, detail: 'Form automation is not enabled for this source', evidence: {} };
  if (!policy.endpoint || !policy.fields) return { submitted: false, confirmed: false, detail: 'Form endpoint and field mapping are not configured', evidence: {} };
  if (!info) return { submitted: false, confirmed: false, detail: 'Listing has not been inspected', evidence: {} };
  const form = info.forms.find((fm) => fm.action === policy.endpoint);
  if (!form) return { submitted: false, confirmed: false, detail: 'Configured endpoint was not found on the listing page; verify manually', evidence: { endpoint: policy.endpoint } };
  if (form.has_captcha || form.needs_login) return { submitted: false, confirmed: false, detail: 'Form has CAPTCHA or needs login; submit manually', evidence: { endpoint: policy.endpoint } };
  const required = form.fields.filter((x) => x.required && !['hidden', 'submit'].includes(x.type)).map((x) => x.name);
  const missing = required.filter((r) => !(r in policy.fields!));
  if (missing.length) return { submitted: false, confirmed: false, detail: `Required fields not mapped: ${missing.join(', ')}`, evidence: {} };
  if (!(await robotsCheck(env, policy.endpoint))) return { submitted: false, confirmed: false, detail: 'robots.txt disallows the form endpoint', evidence: {} };

  const filled: Record<string, string> = {};
  for (const [k, tpl] of Object.entries(policy.fields)) {
    filled[k] = tpl.replace(/\{\{(owner_name|sender_email|subject|body|listing_url)\}\}/g, (_m, key: keyof typeof values) => values[key]);
  }
  const f = env.__fetch ?? fetch;
  const json = policy.encoding === 'json';
  try {
    const res = await withTimeout(
      f(policy.endpoint, {
        method: 'POST',
        headers: { 'User-Agent': UA, 'Content-Type': json ? 'application/json' : 'application/x-www-form-urlencoded' },
        body: json ? JSON.stringify(filled) : new URLSearchParams(filled).toString(),
        redirect: 'manual',
      }),
      20_000,
      'form submit',
    );
    const text = (await res.text().catch(() => '')).slice(0, 20_000);
    const excerpt = truncate(htmlToText(text), 400);
    const ok2xx = res.status >= 200 && res.status < 400;
    const confirmed = ok2xx && (!policy.success_text || text.toLowerCase().includes(policy.success_text.toLowerCase()));
    return {
      submitted: true,
      confirmed,
      detail: confirmed ? `Site returned HTTP ${res.status} with expected confirmation` : `Site returned HTTP ${res.status}; confirmation text not found. Check manually.`,
      evidence: { status: res.status, excerpt, endpoint: policy.endpoint },
    };
  } catch (e) {
    return { submitted: false, confirmed: false, detail: (e as Error).message.slice(0, 200), evidence: { endpoint: policy.endpoint } };
  }
}
