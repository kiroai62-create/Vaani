import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFeed } from '../src/discovery/rss.ts';
import { fetchSource, type SourceRow } from '../src/discovery/adapters.ts';
import { extractBudgetUsd, extractPublicEmails, ingestItem, prefilter } from '../src/discovery/ingest.ts';
import { DEFAULT_SETTINGS } from '../src/lib/settings.ts';
import { canonicalUrl } from '../src/lib/util.ts';
import { detectForms, parseRobots, robotsAllows } from '../src/forms/forms.ts';
import { jobDiscovery } from '../src/jobs/scheduler.ts';
import { getSettings } from '../src/lib/settings.ts';
import { jsonRes, makeEnv, mockFetch } from './helpers.ts';

const RSS = `<?xml version="1.0"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>Jobs</title>
<item><title><![CDATA[Need Flutter Android app for clinic & bookings]]></title><link>https://jobs.example/p/1?utm_source=rss</link>
<description><![CDATA[<p>We need a <b>Flutter</b> app. Budget $1,500. Contact: owner [at] clinic [dot] in</p>]]></description>
<pubDate>${new Date(Date.now() - 86400_000).toUTCString()}</pubDate><guid>p1</guid></item>
<item><title>Logo design &amp; branding</title><link>https://jobs.example/p/2</link><description>Need a logo</description><pubDate>${new Date().toUTCString()}</pubDate></item>
</channel></rss>`;

const ATOM = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>x</title>
<entry><title>Chrome extension for CRM</title><link rel="alternate" href="https://atom.example/e/9"/><id>tag:9</id>
<updated>2026-12-01T10:00:00Z</updated><summary type="html">&lt;p&gt;Build a Manifest V3 extension&lt;/p&gt;</summary><author><name>Jane</name></author></entry></feed>`;

test('parseFeed: RSS 2.0 with CDATA and HTML', () => {
  const items = parseFeed(RSS);
  assert.equal(items.length, 2);
  assert.equal(items[0].title, 'Need Flutter Android app for clinic & bookings');
  assert.equal(items[0].link, 'https://jobs.example/p/1?utm_source=rss');
  assert.match(items[0].description, /We need a Flutter app\. Budget \$1,500/);
  assert.ok(items[0].published);
  assert.equal(items[1].title, 'Logo design & branding');
});

test('parseFeed: Atom entries', () => {
  const [e] = parseFeed(ATOM);
  assert.equal(e.title, 'Chrome extension for CRM');
  assert.equal(e.link, 'https://atom.example/e/9');
  assert.equal(e.author, 'Jane');
  assert.match(e.description, /Manifest V3/);
  assert.equal(e.published, '2026-12-01T10:00:00.000Z');
});

test('parseFeed: garbage input returns no items and never throws', () => {
  assert.deepEqual(parseFeed('<html><body>not a feed</body></html>'), []);
  assert.deepEqual(parseFeed(''), []);
});

test('canonicalUrl strips tracking params, hash and www', () => {
  assert.equal(canonicalUrl('https://www.Jobs.example/p/1/?utm_source=x&b=2&a=1#top'), 'https://jobs.example/p/1?a=1&b=2');
});

test('public email extraction: explicit obfuscation only, no guessing', () => {
  assert.deepEqual(extractPublicEmails('Contact: owner [at] clinic [dot] in'), ['owner@clinic.in']);
  assert.deepEqual(extractPublicEmails('Look at example dot com and tell me'), []);
  assert.deepEqual(extractPublicEmails('mail me: Jane.Doe@Startup.io or noreply@startup.io'), ['jane.doe@startup.io']);
});

test('budget extraction', () => {
  assert.equal(extractBudgetUsd('budget $1,500 fixed'), 1500);
  assert.equal(extractBudgetUsd('around 2k usd'), 2000);
  assert.equal(extractBudgetUsd('no budget mentioned'), null);
});

test('prefilter: keywords, exclusions, recency, budget, geography', () => {
  const s = structuredClone(DEFAULT_SETTINGS);
  const base = { url: 'https://x/1', title: 'Need a landing page', text: 'remote ok', published: new Date().toISOString(), author: '' };
  assert.equal(prefilter(base, s).pass, true);
  assert.equal(prefilter({ ...base, title: 'Logo design' }, s).reason, 'no keyword match');
  assert.match(prefilter({ ...base, text: 'unpaid internship' }, s).reason, /excluded term/);
  assert.match(prefilter({ ...base, published: new Date(Date.now() - 40 * 86400_000).toISOString() }, s).reason, /older than/);
  s.targeting.min_budget_usd = 500;
  assert.match(prefilter({ ...base, text: 'budget $100' }, s).reason, /below minimum/);
  s.targeting.min_budget_usd = null;
  s.targeting.geo_include = ['india'];
  assert.equal(prefilter({ ...base, text: 'onsite in Berlin' }, s).pass, false);
  assert.equal(prefilter({ ...base, text: 'onsite in Berlin, remote possible' }, s).pass, true);
});

test('lead dedupe: same URL with tracking params, and same title+contact', async () => {
  const env = makeEnv();
  const a = await ingestItem(env, null, { url: 'https://jobs.example/p/1?utm_source=a', title: 'Need a landing page', text: 'hi a@b.co', published: null, author: '' }, 'system');
  assert.equal(a.inserted, true);
  const b = await ingestItem(env, null, { url: 'https://www.jobs.example/p/1?utm_source=b', title: 'Different title', text: '', published: null, author: '' }, 'system');
  assert.equal(b.inserted, false);
  assert.equal(b.reason, 'duplicate url');
  const c = await ingestItem(env, null, { url: 'https://other.example/q', title: 'Need a landing page!', text: 'a@b.co', published: null, author: '' }, 'system');
  assert.equal(c.inserted, false);
  assert.equal(c.reason, 'duplicate title/contact');
  const n = await env.DB.prepare('SELECT COUNT(*) n FROM leads').first<{ n: number }>();
  assert.equal(n?.n, 1);
});

test('HN Algolia adapter maps public comments and filters by story title', async () => {
  const f = mockFetch([
    (c) => c.url.startsWith('https://hn.algolia.com/api/v1/search_by_date') ? jsonRes({ hits: [
      { objectID: '11', comment_text: 'SEEKING FREELANCER | Remote<p>Need a dashboard. email me: cto@acme.dev', story_title: 'Ask HN: Freelancer? Seeking Freelancer? (December 2026)', author: 'cto', created_at: new Date().toISOString() },
      { objectID: '12', comment_text: 'unrelated', story_title: 'Ask HN: Who is hiring?', author: 'x', created_at: new Date().toISOString() },
    ] }) : null,
  ]);
  const env = makeEnv(f.fn);
  const src = { id: 'src_1', name: 'hn', type: 'hn_algolia', config: JSON.stringify({ query: 'SEEKING FREELANCER', story_title_contains: 'freelancer? seeking freelancer' }) } as SourceRow;
  const items = await fetchSource(env, src, 10, null);
  assert.equal(items.length, 1);
  assert.equal(items[0].url, 'https://news.ycombinator.com/item?id=11');
  assert.match(items[0].text, /cto@acme\.dev/);
});

test('RSS adapter reports bot-check pages honestly instead of parsing them', async () => {
  const f = mockFetch([() => new Response('<html><title>Just a moment...</title>cf-challenge</html>', { headers: { 'content-type': 'text/html' } })]);
  const env = makeEnv(f.fn);
  const src = { id: 'src_2', name: 'rss', type: 'rss', config: JSON.stringify({ url: 'https://blocked.example/feed' }) } as SourceRow;
  await assert.rejects(fetchSource(env, src, 10, null), /bot-check/);
});

test('discovery job: ingests, filters, records status and next run; errors are recorded per source', async () => {
  const f = mockFetch([
    (c) => (c.url === 'https://jobs.example/feed' ? new Response(RSS, { headers: { 'content-type': 'application/rss+xml' } }) : null),
    (c) => (c.url === 'https://down.example/feed' ? new Response('nope', { status: 503 }) : null),
  ]);
  const env = makeEnv(f.fn);
  const now = new Date().toISOString();
  await env.DB.prepare("INSERT INTO sources (id,name,type,config,enabled,created_at,updated_at) VALUES ('src_ok','ok','rss',?,1,?,?),('src_bad','bad','rss',?,1,?,?)")
    .bind(JSON.stringify({ url: 'https://jobs.example/feed' }), now, now, JSON.stringify({ url: 'https://down.example/feed' }), now, now).run();
  const s = await getSettings(env);
  const r = (await jobDiscovery(env, s, new Date())) as { sources: Record<string, unknown>[] };
  const ok = r.sources.find((x) => x.source === 'ok')!;
  assert.equal(ok.inserted, 1); // Flutter listing; logo listing filtered by keywords
  assert.equal(ok.filtered, 1);
  const bad = await env.DB.prepare("SELECT last_status, last_error, next_run_at FROM sources WHERE id='src_bad'").first<{ last_status: string; last_error: string; next_run_at: string }>();
  assert.equal(bad?.last_status, 'error');
  assert.match(bad!.last_error, /HTTP 503/);
  assert.ok(bad!.next_run_at > now);
  // Second run immediately: sources not due → nothing fetched again.
  const before = f.calls.length;
  await jobDiscovery(env, s, new Date());
  assert.equal(f.calls.length, before);
  const lead = await env.DB.prepare('SELECT contact_email, status FROM leads').first<{ contact_email: string; status: string }>();
  assert.equal(lead?.contact_email, 'owner@clinic.in');
  assert.equal(lead?.status, 'new');
});

test('form detection flags captcha/login; robots.txt rules are honoured', () => {
  const html = `<form action="/apply" method="post"><input name="name" required><input name="email" type="email" required><textarea name="message"></textarea></form>
  <form action="/login" method="post"><input name="user"><input name="pw" type="password"></form><div class="g-recaptcha"></div>
  <a href="mailto:hire@site.dev">mail</a><a href="/jobs/1/apply">Apply now</a>`;
  const r = detectForms(html, 'https://site.dev/jobs/1');
  assert.equal(r.forms.length, 2);
  assert.equal(r.forms[0].action, 'https://site.dev/apply');
  assert.equal(r.forms[0].has_captcha, true);
  assert.equal(r.forms[1].needs_login, true);
  assert.deepEqual(r.mailto, ['hire@site.dev']);
  assert.deepEqual(r.apply_links, ['https://site.dev/jobs/1/apply']);
  const rules = parseRobots('User-agent: *\nDisallow: /apply\nAllow: /apply/public\n');
  assert.equal(robotsAllows(rules, '/apply'), false);
  assert.equal(robotsAllows(rules, '/apply/public/x'), true);
  assert.equal(robotsAllows(rules, '/jobs'), true);
});
