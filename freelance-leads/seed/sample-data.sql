-- Sample data for local testing (`npm run db:seed:local`). Fictional leads on
-- reserved .test/.example domains. Do NOT load into production.

INSERT INTO sources (id, name, type, config, enabled, auto_send, form_policy, notes, last_status, created_at, updated_at) VALUES
 ('src_hn', 'HN: Seeking freelancer (monthly thread)', 'hn_algolia', '{"query":"SEEKING FREELANCER","story_title_contains":"freelancer? seeking freelancer"}', 0, 0, '{}', 'Public HN API.', 'never', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'),
 ('src_demo', 'Demo RSS feed', 'rss', '{"url":"https://jobs.example/feed.xml"}', 0, 0, '{}', 'Sample only.', 'never', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');

INSERT INTO leads (id, source_id, source_url, dedupe_key, title, client_name, contact_email, contact_url, contact_method, summary, budget, location, requirements, listing_date, discovered_at, category, match_score, match_rationale, status, next_action, flags, notes, raw_excerpt, updated_at) VALUES
 ('lead_sample01', 'src_demo', 'https://jobs.example/p/101', 'sample:101', 'Landing page for a new bakery in Pune', 'Sweet Crumbs Bakery', 'owner@bakery.test', 'https://jobs.example/p/101', 'email', 'Bakery needs a mobile-friendly landing page with menu and WhatsApp order button.', '', 'Pune / remote', 'landing page; menu; WhatsApp button', '2026-12-05T08:00:00Z', '2026-12-05T09:00:00Z', 'landing_page_website', 86, 'Asks for a landing page with ordering CTA; matches business website service.', 'draft_ready', 'Questions to ask: How many menu items? | Do you have photos?', '[]', '', 'We are opening a bakery and need a simple landing page with our menu and a WhatsApp order button.', '2026-12-05T09:00:00Z'),
 ('lead_sample02', 'src_hn', 'https://news.ycombinator.com/item?id=1', 'sample:hn1', 'SEEKING FREELANCER | Remote | Chrome extension for sales team', 'Acme Sales Tools', 'cto@acme.test', 'https://news.ycombinator.com/item?id=1', 'email', 'Startup wants a Manifest V3 Chrome extension that enriches CRM records.', '$2k-4k', 'Remote', 'Chrome extension; CRM API', '2026-12-04T10:00:00Z', '2026-12-04T10:30:00Z', 'chrome_extension', 78, 'Direct Chrome extension request; matches extension service.', 'sent', NULL, '["dry_run_only"]', '', 'SEEKING FREELANCER Remote. Need a Chrome extension (MV3) for our sales team. email cto@acme.test', '2026-12-04T12:00:00Z'),
 ('lead_sample03', 'src_demo', 'https://jobs.example/p/103', 'sample:103', 'Flutter app for clinic appointment booking', 'CarePoint Clinic', NULL, 'https://jobs.example/p/103', 'platform', 'Clinic wants an Android app for appointment booking.', '', 'India', 'Flutter; Android; booking', '2026-12-06T08:00:00Z', '2026-12-06T08:10:00Z', 'flutter_android', 72, 'Flutter Android request.', 'qualified', NULL, '[]', '', 'Need Flutter Android app for clinic appointments. Apply via the form on our site.', '2026-12-06T08:10:00Z'),
 ('lead_sample04', 'src_demo', 'https://jobs.example/p/104', 'sample:104', 'Logo and brand kit', NULL, NULL, NULL, 'none', NULL, NULL, NULL, NULL, '2026-12-06T08:00:00Z', '2026-12-06T08:20:00Z', 'other', 20, 'Design-only request; not a development project.', 'rejected', NULL, '[]', '', 'Looking for a logo designer.', '2026-12-06T08:20:00Z');

INSERT INTO drafts (id, lead_id, kind, channel, to_address, subject, body, status, guardrail_notes, ai_meta, created_at, updated_at) VALUES
 ('drf_sample01', 'lead_sample01', 'initial', 'email', 'owner@bakery.test', 'Your bakery landing page',
  'Hi Sweet Crumbs team,

I saw you are opening a bakery in Pune and need a landing page with your menu and a WhatsApp order button. I build fast, mobile-friendly business websites and can set up a clear menu section and an order button that opens WhatsApp directly.

Would a 15-minute call this week work, or could you share roughly how many menu items you have?

Arun
Freelance developer · https://devsarun.io/

— If you would rather not hear from me again, just reply "unsubscribe" and I will not contact you again.',
  'draft', '[]', '{"sample":true}', '2026-12-05T09:05:00Z', '2026-12-05T09:05:00Z'),
 ('drf_sample03', 'lead_sample03', 'initial', 'manual', 'https://jobs.example/p/103', 'Flutter booking app for CarePoint',
  'Hello CarePoint team,

I read that you need an Android app for appointment booking. I build Flutter apps and would be glad to discuss the booking flow you have in mind.

Could you share whether patients should log in, and if you need reminders?

Arun
Freelance developer · https://devsarun.io/

— If you would rather not hear from me again, just reply "unsubscribe" and I will not contact you again.',
  'draft', '[]', '{"sample":true}', '2026-12-06T08:15:00Z', '2026-12-06T08:15:00Z'),
 ('drf_sample02', 'lead_sample02', 'initial', 'email', 'cto@acme.test', 'Chrome extension for your sales team', 'Hi, (sample sent message)', 'sent', '[]', '{"sample":true}', '2026-12-04T11:00:00Z', '2026-12-04T12:00:00Z');

INSERT INTO messages (id, lead_id, draft_id, direction, channel, message_id, to_addr, subject, body_text, status, attempts, created_at, sent_at, provider_result) VALUES
 ('msg_sample02', 'lead_sample02', 'drf_sample02', 'out', 'email', NULL, 'cto@acme.test', 'Chrome extension for your sales team', 'Hi, (sample sent message)', 'dry_run', 1, '2026-12-04T11:00:00Z', '2026-12-04T12:00:00Z', 'dry-run: not sent');

INSERT INTO audit_log (at, actor, action, entity_type, entity_id, detail) VALUES
 ('2026-12-05T09:00:00Z', 'system', 'lead.created', 'lead', 'lead_sample01', '{"sample":true}'),
 ('2026-12-05T09:05:00Z', 'ai', 'draft.created', 'draft', 'drf_sample01', '{"sample":true}');
