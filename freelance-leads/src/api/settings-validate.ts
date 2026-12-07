import { HttpError } from '../lib/http.ts';
import { DEFAULT_SETTINGS, type Settings, type SettingsSection } from '../lib/settings.ts';

const ENUMS: Record<string, readonly string[]> = {
  'automation.mode': ['review', 'auto'],
  'ai.primary': ['groq', 'workers_ai'],
  'ai.fallback': ['groq', 'workers_ai', 'none'],
  'email.provider': ['none', 'smtp', 'resend'],
  'email.smtp_tls': ['implicit', 'starttls'],
  'email.inbound_mode': ['none', 'cloudflare_email_routing'],
};

const RANGES: Record<string, [number, number]> = {
  'targeting.max_age_days': [1, 120],
  'targeting.min_match_score': [0, 100],
  'targeting.min_budget_usd': [0, 10_000_000],
  'limits.daily_sends': [0, 100],
  'limits.per_run_sends': [0, 10],
  'limits.contact_cooldown_days': [1, 3650],
  'limits.followup_after_days': [1, 60],
  'limits.max_followups': [0, 3],
  'limits.send_retry_max': [1, 5],
  'limits.discovery_items_per_run': [1, 30],
  'limits.ai_items_per_run': [1, 5],
  'schedule.discovery_every_minutes': [30, 10080],
  'schedule.followups_every_minutes': [15, 1440],
  'schedule.send_window_start_utc': [0, 23],
  'schedule.send_window_end_utc': [0, 24],
  'schedule.daily_summary_utc_hour': [0, 23],
  'ai.daily_budget_groq': [0, 100_000],
  'ai.daily_budget_workers_ai': [0, 100_000],
  'ai.max_output_tokens': [64, 4000],
  'ai.temperature': [0, 1.5],
  'email.smtp_port': [1, 65535],
  'pitch.max_words': [40, 400],
  'retention.rejected_lead_days': [1, 3650],
  'retention.message_days': [7, 3650],
  'retention.audit_days': [7, 3650],
};

const EMAIL_FIELDS = new Set(['email.sender_email', 'email.reply_to', 'email.inbound_address', 'email.forward_inbound_to']);

function coerce(path: string, def: unknown, v: unknown): unknown {
  if (v === undefined) return undefined;
  if (ENUMS[path]) {
    if (typeof v !== 'string' || !ENUMS[path].includes(v)) throw new HttpError(400, `${path} must be one of ${ENUMS[path].join(', ')}`);
    return v;
  }
  if (typeof def === 'boolean') {
    if (typeof v !== 'boolean') throw new HttpError(400, `${path} must be true/false`);
    return v;
  }
  if (typeof def === 'number' || (def === null && RANGES[path])) {
    if (v === null || v === '') {
      if (def === null) return null;
      throw new HttpError(400, `${path} is required`);
    }
    const n = Number(v);
    const [lo, hi] = RANGES[path] ?? [-1e9, 1e9];
    if (!Number.isFinite(n) || n < lo || n > hi) throw new HttpError(400, `${path} must be between ${lo} and ${hi}`);
    return n;
  }
  if (Array.isArray(def)) {
    const arr = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/\n|,/) : null;
    if (!arr) throw new HttpError(400, `${path} must be a list`);
    const out = arr.map((x) => String(x).trim()).filter(Boolean);
    if (out.length > 200 || out.some((x) => x.length > 300)) throw new HttpError(400, `${path} list too long`);
    return out;
  }
  if (typeof def === 'string') {
    if (typeof v !== 'string') throw new HttpError(400, `${path} must be text`);
    const s = v.trim();
    if (s.length > 4000) throw new HttpError(400, `${path} too long`);
    if (EMAIL_FIELDS.has(path) && s && !/^[^\s@<>]+@[^\s@<>]+\.[a-z]{2,}$/i.test(s)) throw new HttpError(400, `${path} must be an email address`);
    if (path === 'email.smtp_host' && s && !/^[a-z0-9.-]+$/i.test(s)) throw new HttpError(400, 'SMTP host is invalid');
    if (/[\r\n]/.test(s) && (EMAIL_FIELDS.has(path) || path === 'email.sender_name')) throw new HttpError(400, `${path} cannot contain line breaks`);
    return s;
  }
  if (def && typeof def === 'object') {
    if (!v || typeof v !== 'object') throw new HttpError(400, `${path} must be an object`);
    const out: Record<string, unknown> = {};
    for (const [k, d] of Object.entries(def as Record<string, unknown>)) {
      const c = coerce(`${path}.${k}`, d, (v as Record<string, unknown>)[k]);
      out[k] = c === undefined ? d : c;
    }
    return out;
  }
  throw new HttpError(400, `${path} has unsupported type`);
}

/** Validate a partial section update against defaults and merge with the current value. */
export function sanitizeSection<K extends SettingsSection>(section: K, input: Record<string, unknown>, current: Settings[K]): Settings[K] {
  const def = DEFAULT_SETTINGS[section] as unknown as Record<string, unknown>;
  const out = { ...(current as unknown as Record<string, unknown>) };
  for (const [k, v] of Object.entries(input)) {
    if (!(k in def)) throw new HttpError(400, `Unknown setting ${section}.${k}`);
    const c = coerce(`${section}.${k}`, def[k], v);
    if (c !== undefined) out[k] = c;
  }
  return out as unknown as Settings[K];
}
