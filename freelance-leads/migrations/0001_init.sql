-- freelance-leads D1 schema, version 1.
-- All timestamps are ISO-8601 UTC strings. IDs are random hex strings.

CREATE TABLE settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,           -- JSON
  updated_at  TEXT NOT NULL
);

-- Credentials entered from the dashboard. AES-256-GCM, key from the
-- SECRETS_ENCRYPTION_KEY deployment secret. Plaintext is never stored.
CREATE TABLE secrets (
  name          TEXT PRIMARY KEY,
  ciphertext    TEXT NOT NULL,         -- base64
  iv            TEXT NOT NULL,         -- base64, 12 bytes
  key_version   TEXT NOT NULL,         -- 'current' fingerprint of the key used
  masked        TEXT NOT NULL,         -- e.g. "gsk_••••9f2c"
  updated_at    TEXT NOT NULL,
  last_test_at  TEXT,
  last_test_ok  INTEGER,
  last_test_msg TEXT
);

CREATE TABLE sessions (
  id_hash     TEXT PRIMARY KEY,        -- SHA-256 of the session token
  kind        TEXT NOT NULL,           -- 'browser' | 'miniapp'
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  last_seen   TEXT
);

-- One-time browser login links issued by the Telegram bot (/login).
CREATE TABLE login_tokens (
  token_hash  TEXT PRIMARY KEY,
  expires_at  TEXT NOT NULL,
  used_at     TEXT
);

CREATE TABLE rate_limits (
  bucket        TEXT PRIMARY KEY,
  window_start  INTEGER NOT NULL,
  count         INTEGER NOT NULL
);

CREATE TABLE sources (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  type          TEXT NOT NULL CHECK (type IN ('rss','hn_algolia','brave_search','manual')),
  config        TEXT NOT NULL DEFAULT '{}',     -- JSON (url, query, ...)
  enabled       INTEGER NOT NULL DEFAULT 0,
  auto_send     INTEGER NOT NULL DEFAULT 0,     -- automatic mode allowed for this source
  form_policy   TEXT NOT NULL DEFAULT '{}',     -- JSON, see src/forms/submit.ts
  notes         TEXT NOT NULL DEFAULT '',
  last_run_at   TEXT,
  last_status   TEXT,                           -- 'ok' | 'error' | 'never'
  last_error    TEXT,
  last_count    INTEGER,
  next_run_at   TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE TABLE leads (
  id              TEXT PRIMARY KEY,
  source_id       TEXT REFERENCES sources(id) ON DELETE SET NULL,
  source_url      TEXT,
  dedupe_key      TEXT NOT NULL UNIQUE,
  title           TEXT NOT NULL,
  client_name     TEXT,
  contact_email   TEXT,
  contact_url     TEXT,
  contact_method  TEXT,                         -- 'email' | 'form' | 'platform' | 'none'
  summary         TEXT,
  budget          TEXT,
  location        TEXT,
  requirements    TEXT,
  listing_date    TEXT,
  discovered_at   TEXT NOT NULL,
  category        TEXT,
  match_score     INTEGER,
  match_rationale TEXT,
  status          TEXT NOT NULL DEFAULT 'new',
  next_action     TEXT,
  next_action_at  TEXT,
  followups_sent  INTEGER NOT NULL DEFAULT 0,
  flags           TEXT NOT NULL DEFAULT '[]',   -- JSON array, e.g. ["possible_injection"]
  notes           TEXT NOT NULL DEFAULT '',
  raw_excerpt     TEXT,                         -- trimmed listing text (untrusted)
  form_info       TEXT,                         -- JSON from form detection
  updated_at      TEXT NOT NULL
);
CREATE INDEX idx_leads_status ON leads(status);
CREATE INDEX idx_leads_email ON leads(contact_email);
CREATE INDEX idx_leads_discovered ON leads(discovered_at);

CREATE TABLE drafts (
  id              TEXT PRIMARY KEY,
  lead_id         TEXT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL CHECK (kind IN ('initial','followup','reply')),
  channel         TEXT NOT NULL CHECK (channel IN ('email','form','manual')),
  to_address      TEXT,
  subject         TEXT,
  body            TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'draft'
                  CHECK (status IN ('draft','approved','queued','sending','sent','failed','rejected','superseded','blocked')),
  approved_by     TEXT,                         -- 'owner' | 'auto'
  approved_at     TEXT,
  guardrail_notes TEXT NOT NULL DEFAULT '[]',
  ai_meta         TEXT NOT NULL DEFAULT '{}',
  in_reply_to     TEXT,                         -- Message-ID this replies to
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX idx_drafts_status ON drafts(status);
CREATE INDEX idx_drafts_lead ON drafts(lead_id);

CREATE TABLE messages (
  id               TEXT PRIMARY KEY,
  lead_id          TEXT REFERENCES leads(id) ON DELETE CASCADE,
  draft_id         TEXT UNIQUE REFERENCES drafts(id) ON DELETE SET NULL,  -- one send per draft
  direction        TEXT NOT NULL CHECK (direction IN ('out','in')),
  channel          TEXT NOT NULL,
  message_id       TEXT UNIQUE,                 -- RFC 5322 Message-ID
  in_reply_to      TEXT,
  references_hdr   TEXT,
  from_addr        TEXT,
  to_addr          TEXT,
  subject          TEXT,
  body_text        TEXT,
  status           TEXT NOT NULL,               -- out: queued|sending|sent|dry_run|failed ; in: received|bounce
  attempts         INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  TEXT,
  last_error       TEXT,
  provider_result  TEXT,
  classification   TEXT,
  created_at       TEXT NOT NULL,
  sent_at          TEXT,
  received_at      TEXT
);
CREATE INDEX idx_messages_lead ON messages(lead_id);
CREATE INDEX idx_messages_status ON messages(status);

CREATE TABLE suppression (
  address     TEXT PRIMARY KEY,                 -- lowercase email or '@domain'
  reason      TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

CREATE TABLE handoffs (
  id                 TEXT PRIMARY KEY,
  lead_id            TEXT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  summary            TEXT NOT NULL,             -- JSON
  notified_telegram  INTEGER NOT NULL DEFAULT 0,
  notified_email     INTEGER NOT NULL DEFAULT 0,
  notify_error       TEXT,
  created_at         TEXT NOT NULL
);

CREATE TABLE audit_log (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  at           TEXT NOT NULL,
  actor        TEXT NOT NULL,                   -- owner | telegram | system | ai | inbound
  action       TEXT NOT NULL,
  entity_type  TEXT,
  entity_id    TEXT,
  detail       TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX idx_audit_at ON audit_log(at);
CREATE INDEX idx_audit_entity ON audit_log(entity_type, entity_id);

CREATE TABLE job_locks (
  job           TEXT PRIMARY KEY,
  locked_until  TEXT NOT NULL,
  holder        TEXT NOT NULL
);

CREATE TABLE job_runs (
  id           TEXT PRIMARY KEY,
  job          TEXT NOT NULL,
  started_at   TEXT NOT NULL,
  finished_at  TEXT,
  status       TEXT NOT NULL,                   -- running | ok | error | skipped
  detail       TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX idx_job_runs_job ON job_runs(job, started_at);

CREATE TABLE ai_usage (
  day          TEXT NOT NULL,
  provider     TEXT NOT NULL,
  requests     INTEGER NOT NULL DEFAULT 0,
  tokens_in    INTEGER NOT NULL DEFAULT 0,
  tokens_out   INTEGER NOT NULL DEFAULT 0,
  errors       INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT,
  PRIMARY KEY (day, provider)
);

CREATE TABLE portfolio_services (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  description     TEXT NOT NULL DEFAULT '',
  starting_price  TEXT NOT NULL DEFAULT '',     -- "starting point, negotiable"
  keywords        TEXT NOT NULL DEFAULT '',
  verified        INTEGER NOT NULL DEFAULT 0,
  updated_at      TEXT NOT NULL
);

CREATE TABLE portfolio_projects (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  url         TEXT NOT NULL DEFAULT '',
  summary     TEXT NOT NULL DEFAULT '',
  tags        TEXT NOT NULL DEFAULT '',
  verified    INTEGER NOT NULL DEFAULT 0,       -- only verified projects are used in pitches
  origin      TEXT NOT NULL DEFAULT 'manual',   -- seed | import | manual
  updated_at  TEXT NOT NULL
);

-- Telegram update/callback de-duplication.
CREATE TABLE telegram_seen (
  key         TEXT PRIMARY KEY,                 -- 'u:<update_id>' or 'cb:<callback_id>'
  seen_at     TEXT NOT NULL
);

-- Seed data: services you listed. Unverified until you review them in
-- Portfolio settings, because the portfolio could not be fetched at build time.
INSERT INTO portfolio_services (id, name, description, starting_price, keywords, verified, updated_at) VALUES
 ('svc_landing',  'Landing pages and business websites', '', '', 'landing page,website,business website,wordpress,webflow,next.js,react', 0, '2026-12-07T00:00:00Z'),
 ('svc_webapp',   'Web apps, dashboards and custom software', '', '', 'web app,dashboard,saas,admin panel,custom software,react,node', 0, '2026-12-07T00:00:00Z'),
 ('svc_flutter',  'Flutter Android apps', '', '', 'flutter,android,mobile app,dart', 0, '2026-12-07T00:00:00Z'),
 ('svc_chrome',   'Chrome extensions', '', '', 'chrome extension,browser extension,manifest v3', 0, '2026-12-07T00:00:00Z'),
 ('svc_ai',       'AI agents, chatbots and automation', '', '', 'ai agent,chatbot,automation,llm,openai,n8n,zapier,gpt', 0, '2026-12-07T00:00:00Z'),
 ('svc_seo',      'SEO and AEO/GEO', '', '', 'seo,aeo,geo,search optimization,schema', 0, '2026-12-07T00:00:00Z'),
 ('svc_maint',    'Website redesign, maintenance and related services', '', '', 'redesign,maintenance,bug fix,speed optimization,migration', 0, '2026-12-07T00:00:00Z');

INSERT INTO portfolio_projects (id, name, url, summary, tags, verified, origin, updated_at) VALUES
 ('prj_ia',      'Internship Adda', '', '', 'web app', 0, 'seed', '2026-12-07T00:00:00Z'),
 ('prj_iastudio','Internship Adda AI Studio', '', '', 'ai', 0, 'seed', '2026-12-07T00:00:00Z'),
 ('prj_tunnl',   'Tunnl', '', '', '', 0, 'seed', '2026-12-07T00:00:00Z'),
 ('prj_inbox',   'InboxSwift', '', '', '', 0, 'seed', '2026-12-07T00:00:00Z');
