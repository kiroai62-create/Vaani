import type { Env } from '../env.ts';
import { nowIso, safeJson } from './util.ts';

export interface Settings {
  automation: {
    global_pause: boolean;          // kill switch: stops discovery, sends, replies, form submissions
    dry_run: boolean;               // true = nothing leaves the system; sends are recorded as dry_run
    mode: 'review' | 'auto';        // review = owner approves every message
    auto_channels: { email: boolean; form: boolean };
    auto_reply: boolean;            // automatic replies to inbound (only safe classifications)
  };
  targeting: {
    keywords: string[];
    exclusions: string[];
    categories: string[];
    geo_include: string[];
    geo_exclude: string[];
    min_budget_usd: number | null;
    max_age_days: number;
    min_match_score: number;
  };
  limits: {
    daily_sends: number;
    per_run_sends: number;
    contact_cooldown_days: number;
    followup_after_days: number;
    max_followups: number;
    send_retry_max: number;
    discovery_items_per_run: number;
    ai_items_per_run: number;
  };
  schedule: {
    discovery_every_minutes: number;
    followups_every_minutes: number;
    send_window_start_utc: number;  // hour, inclusive
    send_window_end_utc: number;    // hour, exclusive
    daily_summary_utc_hour: number;
  };
  ai: {
    primary: 'groq' | 'workers_ai';
    fallback: 'groq' | 'workers_ai' | 'none';
    groq_model: string;
    workers_ai_model: string;
    daily_budget_groq: number;
    daily_budget_workers_ai: number;
    max_output_tokens: number;
    temperature: number;
    extra_instructions: string;
  };
  email: {
    provider: 'none' | 'smtp' | 'resend';
    sender_name: string;
    sender_email: string;
    reply_to: string;
    smtp_host: string;
    smtp_port: number;
    smtp_tls: 'implicit' | 'starttls';
    smtp_username: string;
    inbound_mode: 'none' | 'cloudflare_email_routing';
    inbound_address: string;        // e.g. replies@yourdomain.com (routed to this Worker)
    forward_inbound_to: string;     // optional verified destination (e.g. your Gmail)
    physical_address: string;       // optional postal address line for footer
  };
  pitch: {
    tone: string;
    signature: string;
    max_words: number;
    guardrails: string[];
  };
  retention: {
    rejected_lead_days: number;
    message_days: number;
    audit_days: number;
  };
}

export const DEFAULT_SETTINGS: Settings = {
  automation: { global_pause: false, dry_run: true, mode: 'review', auto_channels: { email: false, form: false }, auto_reply: false },
  targeting: {
    keywords: ['website', 'landing page', 'web app', 'dashboard', 'flutter', 'android app', 'chrome extension', 'chatbot', 'ai agent', 'automation', 'seo', 'redesign'],
    exclusions: ['unpaid', 'equity only', 'internship', 'full-time onsite', 'crypto casino', 'adult'],
    categories: [],
    geo_include: [],
    geo_exclude: [],
    min_budget_usd: null,
    max_age_days: 14,
    min_match_score: 60,
  },
  limits: {
    daily_sends: 10,
    per_run_sends: 3,
    contact_cooldown_days: 60,
    followup_after_days: 4,
    max_followups: 1,
    send_retry_max: 3,
    discovery_items_per_run: 15,
    ai_items_per_run: 3,
  },
  schedule: {
    discovery_every_minutes: 180,
    followups_every_minutes: 60,
    send_window_start_utc: 3,
    send_window_end_utc: 14,
    daily_summary_utc_hour: 3,
  },
  ai: {
    primary: 'groq',
    fallback: 'workers_ai',
    groq_model: 'openai/gpt-oss-20b',
    workers_ai_model: '@cf/meta/llama-3.1-8b-instruct',
    daily_budget_groq: 300,
    daily_budget_workers_ai: 100,
    max_output_tokens: 700,
    temperature: 0.4,
    extra_instructions: '',
  },
  email: {
    provider: 'none',
    sender_name: 'Arun',
    sender_email: '',
    reply_to: '',
    smtp_host: '',
    smtp_port: 465,
    smtp_tls: 'implicit',
    smtp_username: '',
    inbound_mode: 'none',
    inbound_address: '',
    forward_inbound_to: '',
    physical_address: '',
  },
  pitch: {
    tone: 'friendly, concise and professional; plain English; no hype',
    signature: 'Arun\nFreelance developer · https://devsarun.io/',
    max_words: 150,
    guardrails: [
      'Never state a final price, fixed quote or delivery date.',
      'Never claim results, clients, testimonials or skills not in the verified portfolio.',
      'Never pretend to know the client or to be from the platform.',
      'Never invent urgency or guarantees.',
    ],
  },
  retention: { rejected_lead_days: 30, message_days: 365, audit_days: 180 },
};

export type SettingsSection = keyof Settings;
export const SECTIONS = Object.keys(DEFAULT_SETTINGS) as SettingsSection[];

export async function getSettings(env: Env): Promise<Settings> {
  const { results } = await env.DB.prepare('SELECT key, value FROM settings').all<{ key: string; value: string }>();
  const stored: Record<string, unknown> = {};
  for (const r of results) stored[r.key] = safeJson(r.value, {});
  const out = structuredClone(DEFAULT_SETTINGS) as unknown as Record<string, Record<string, unknown>>;
  for (const s of SECTIONS) {
    const v = stored[s];
    if (v && typeof v === 'object') Object.assign(out[s], v);
  }
  return out as unknown as Settings;
}

export async function saveSection<K extends SettingsSection>(env: Env, section: K, value: Settings[K]): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO settings (key, value, updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at',
  )
    .bind(section, JSON.stringify(value), nowIso())
    .run();
}

/** Small key/value state used by jobs (checkpoints, last-run times). */
export async function getState<T>(env: Env, key: string, fallback: T): Promise<T> {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind('state:' + key).first<{ value: string }>();
  return row ? safeJson(row.value, fallback) : fallback;
}

export async function setState(env: Env, key: string, value: unknown): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO settings (key, value, updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at',
  )
    .bind('state:' + key, JSON.stringify(value), nowIso())
    .run();
}
