# freelance-leads

A private, single-owner system that finds freelance project leads, drafts honest pitches using your verified portfolio, sends them only when you allow it, reads replies, and hands interested clients to you.

- **Hosting:** Cloudflare Workers (free plan works), D1 database, one Cron Trigger, Workers AI, Static Assets.
- **Interfaces:** a web dashboard on your `*.workers.dev` URL, plus a Telegram bot with a Mini App. Telegram is only an interface; all code runs on Cloudflare.
- **Safe defaults:** dry-run is on, review mode is on (you approve every message), automatic mode is off, and nothing leaves the system until you change those settings.

The AI never signs contracts, accepts payment, promises a final price or deadline, or closes a deal. Only you can mark a lead won or closed, and only from the dashboard.

---

## 1. Architecture

```
            ┌──────────── Cloudflare Worker (src/index.ts) ─────────────┐
 Browser ──►│ fetch:  /            dashboard (owner session or Access)   │
 Telegram ─►│         /tg/         Mini App shell → /api/auth/telegram   │
 Mini App   │         /api/*       JSON API (auth + CSRF + rate limit)   │
 Telegram ─►│         /telegram/webhook  (secret-token header)           │
 servers    │         /u/<token>   public unsubscribe (signed)           │
            │ scheduled: every 15 min → small batches of due jobs        │
 Email   ──►│ email:  Cloudflare Email Routing → inbound replies         │
 Routing    └──┬──────────────┬───────────────┬──────────────┬───────────┘
               │ D1 (SQLite)  │ Workers AI    │ Groq API     │ SMTP (465/587) or Resend API
```

Each cron tick runs these jobs, each guarded by a D1 lease lock and logged in `job_runs`:

| Job | Per-run batch (defaults) | Notes |
|---|---|---|
| send | ≤ 3 messages, ≤ 10/day | Claims rows atomically; dry-run, pause, window, caps, suppression and cooldown are checked again at send time |
| inbound_retry | ≤ 3 | Re-classifies replies that arrived while the AI was unavailable |
| discovery | ≤ 2 due sources, ≤ 15 items each | Each source has its own `next_run_at` and a cursor checkpoint |
| qualify | ≤ 3 new leads | Prefilter (no AI), then AI analysis, then a draft |
| followups | ≤ 2 | Only leads with no reply after N days, max 1 follow-up by default |
| daily_summary / maintenance | once a day | Telegram summary; retention clean-up |

### Platform constraints this design respects

These come from Cloudflare docs at the time of writing (December 2026). Check them again before you rely on them.

- **Workers Free:** 100,000 requests/day, **10 ms CPU** per invocation (network waits do not count), 50 external subrequests per invocation, 5 Cron Triggers per account. That is why everything runs in small, resumable batches. The bundle is about 200 KB.
- **D1 Free:** 5 M rows read/day, 100 k rows written/day, 5 GB storage. Once a quota is used up, queries fail until 00:00 UTC.
- **Workers AI:** 10,000 free Neurons/day. Over that, the Free plan returns errors (the app then pauses that provider until midnight UTC). On Workers Paid, extra usage is billed.
- **Groq:** the free tier has per-model RPM/RPD/TPD limits, and models get retired. `llama-3.3-70b-versatile` left the free plan in August 2026, so the default model is `openai/gpt-oss-20b`. Use **Integrations → List Groq models** to see what your key can use today.
- **TCP sockets:** Workers cannot open outbound connections on **port 25**. SMTP works only on 465 (implicit TLS) or 587 (STARTTLS), and only if your provider accepts connections from Cloudflare IPs.
- **Cloudflare Email Sending** (`send_email` binding): free only to **verified destination addresses** on Workers Free. Sending to arbitrary recipients needs Workers Paid ($5/month). So this app uses it only for owner notifications to your own Gmail; outreach goes through your SMTP or Resend.

---

## 2. Directory layout

```
freelance-leads/
├── wrangler.jsonc            Worker config: D1, AI, assets, cron, vars
├── migrations/0001_init.sql  D1 schema (commented) + seed services/projects
├── seed/sample-data.sql      fictional sample leads for local testing
├── public/                   dashboard (index.html, app.js, styles.css)
├── src/
│   ├── index.ts              fetch / scheduled / email handlers, routing
│   ├── api/                  router, health, settings validation
│   ├── auth/                 Telegram initData, sessions, Cloudflare Access JWT
│   ├── ai/                   providers (Groq, Workers AI), prompts, injection guard
│   ├── discovery/            RSS/Atom parser, adapters, prefilter, dedupe
│   ├── outreach/             workflow state machine, drafts, sender, replies, suppression
│   ├── email/                MIME builder, SMTP client (cloudflare:sockets), Resend, inbound parser
│   ├── forms/                listing inspection, robots.txt, guarded form submit
│   ├── telegram/             bot commands, buttons, webhook registration
│   ├── portfolio/            portfolio store and importer
│   ├── jobs/scheduler.ts     cron tick, locks, jobs
│   └── lib/                  crypto, secrets store, settings, audit, rate limit
├── test/                     70 tests (node:test + in-memory SQLite D1 shim)
└── scripts/                  gen-key.mjs, local-preview.ts
```

### D1 schema (summary)

| Table | Purpose |
|---|---|
| `settings` | JSON settings per section, plus job checkpoints (`state:*`) |
| `secrets` | AES-256-GCM encrypted credentials, masked value, last test result |
| `sessions`, `login_tokens` | hashed session tokens; single-use login links |
| `sources` | discovery sources, status, last error, next run, form policy |
| `leads` | every field in the brief: source URL, dates, contact, budget, score, rationale, status, flags |
| `drafts` | exact message text, channel, guardrail notes, approval |
| `messages` | outbound/inbound, RFC Message-ID (unique), attempts, errors, classification |
| `suppression` | emails and `@domains` that are never contacted |
| `handoffs` | "Interested / Ready for human discussion" packages and notification status |
| `audit_log`, `job_runs`, `job_locks` | audit trail, scheduler runs, leases |
| `ai_usage` | per-day, per-provider request and token counters |
| `portfolio_services`, `portfolio_projects` | editable portfolio; only `verified = 1` rows reach the AI |
| `telegram_seen`, `rate_limits` | update/callback dedupe; API rate limiting |

---

## 3. Setup on Cloudflare (step by step)

You need Node 22+, a free Cloudflare account and a Telegram account. Run these on your own computer. Never paste secrets into chats or commit them.

```bash
git clone https://github.com/kiroai62-create/Vaani.git
cd Vaani/freelance-leads
npm install
npx wrangler login
```

### Step 1. Create the D1 database

```bash
npx wrangler d1 create freelance_leads
```

Copy the printed `database_id` into `wrangler.jsonc`, replacing `REPLACE_WITH_D1_DATABASE_ID`. Then:

```bash
npm run db:migrate:remote
```

### Step 2. Create the Telegram bot and find your user ID

1. In Telegram, open **@BotFather**, send `/newbot` and follow the prompts. It gives you a bot token. Keep it private.
2. Find your **numeric** user ID. One way: message **@userinfobot**; it replies with your ID.
3. Put the ID in `wrangler.jsonc` → `vars.TELEGRAM_OWNER_ID`.
4. Open your new bot and press **Start** once. Bots cannot message you until you do.

### Step 3. Set the Worker secrets

```bash
npm run gen-key                       # prints 3 random values
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
npx wrangler secret put SECRETS_ENCRYPTION_KEY
npx wrangler secret put SESSION_SIGNING_KEY
```

Save `SECRETS_ENCRYPTION_KEY` in your password manager now (see section 6).

### Step 4. Deploy and get your dashboard URL

```bash
npm run deploy
```

Wrangler prints the URL, for example `https://freelance-leads.<your-subdomain>.workers.dev`. That printed URL is your dashboard address; this guide does not invent one. You can also find it in Cloudflare dashboard → **Workers & Pages → freelance-leads → Settings → Domains & Routes**. To add a custom domain, use **Domains & Routes → Add → Custom domain** (the domain must be on Cloudflare).

### Step 5. Connect Telegram (webhook + menu button)

Pick either way:

- **From the terminal**, replacing the placeholders:
  ```bash
  curl -s "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook" \
    -d "url=https://<your-worker-url>/telegram/webhook" \
    -d "secret_token=<TELEGRAM_WEBHOOK_SECRET>" \
    -d 'allowed_updates=["message","callback_query"]'
  ```
- **Or** sign in to the dashboard first (step 6) and press **Integrations → Register Telegram webhook + menu button**. This also sets the bot's command list and a "Dashboard" menu button that opens the Mini App.

Telegram then sends `X-Telegram-Bot-Api-Secret-Token` with every update, and the Worker rejects any request without it.

### Step 6. Open the dashboard

- **In Telegram:** send `/dashboard` to your bot and tap **Open dashboard**, or use the menu button. The Mini App sends Telegram's signed `initData`. The Worker checks the HMAC signature, checks it is fresh (under 1 hour old), checks your user ID, and only then issues a 12-hour session.
- **In a normal browser:** send `/login` to the bot. It replies with a one-time link that expires in 10 minutes. Open it on the browser you want to use and press **Sign in**. You get a `__Host-` cookie (HttpOnly, Secure, SameSite=Strict) valid for 7 days. Link previews cannot use up the link, because signing in requires a POST.
- Anyone else who opens the URL gets a "Private dashboard" page with no data.

#### Optional extra layer: Cloudflare Access

Cloudflare Access (Zero Trust, free for up to 50 users) can put an email login in front of the browser dashboard.

1. Use a **custom domain** for the Worker (Access path rules are simplest there).
2. Zero Trust → **Access → Applications → Add → Self-hosted**. Set the domain to your hostname, with a policy of *Allow → Emails → itsdevsarun@gmail.com*.
3. Add a second application with a **Bypass / Everyone** policy for these paths: `/telegram/*`, `/tg/*`, `/api/auth/telegram`, `/u/*`, `/app.js`, `/styles.css`. Telegram's servers, the Mini App and unsubscribe links must stay reachable.
4. Copy the application **AUD tag** and your team domain (`<team>.cloudflareaccess.com`) into `vars.ACCESS_AUD` and `vars.ACCESS_TEAM_DOMAIN`, then redeploy. The Worker then accepts a valid `Cf-Access-Jwt-Assertion` header whose email matches `OWNER_EMAIL`. It checks the signature against your team's certificates, plus the audience and expiry.

Do **not** use the one-click "Enable Cloudflare Access" toggle on the whole `workers.dev` hostname. It would block the Telegram webhook and the Mini App. If Access is unavailable, the Telegram login link is still secure on its own.

### Step 7. AI providers

- **Workers AI** works through the `AI` binding with no key. The default model is `@cf/meta/llama-3.1-8b-instruct`, and you can change it under Integrations → AI settings.
- **Groq:** create a key at console.groq.com. Then go to **Integrations → Groq API key → Save** and press **Test Groq**. The key is encrypted in D1, and the browser only ever sees a masked value like `gsk_••••9f2c`.
- Set daily request budgets, primary and fallback providers, and extra style instructions on the same page. When a provider reports its daily quota is used up, or your budget is reached, it pauses until 00:00 UTC. The Overview page shows this.

### Step 8. Outbound email

Choose one provider under **Integrations → Email settings**.

**A. SMTP** (your provider, e.g. Gmail, Zoho or your host)
- Host, port **465 + implicit** or **587 + starttls**, username, sender name and email, and Reply-To. Save the password under *SMTP password*. For Gmail, use an [App Password](https://support.google.com/accounts/answer/185833) (needs 2-step verification); `smtp.gmail.com:465`.
- Press **Test connection**. It connects, authenticates and quits without sending anything. Then use **Send real test email** to your own address.
- If the test fails with a connection error, your provider is probably blocking or filtering Cloudflare IPs. Use option B.
- Sending pitches from a personal Gmail account is limited (about 500/day, with spam scoring). A custom domain is better for deliverability.

**B. Resend HTTP API** (works from Workers with no sockets; has a free tier, so check its current limits)
- Verify your domain in Resend, save the API key under *Resend API key*, and set the provider to `resend`.

**Deliverability checklist (your domain's DNS):**
- **SPF:** one TXT record on the root, e.g. `v=spf1 include:<provider-spf> ~all`. Use only one SPF record and merge includes into it.
- **DKIM:** add the CNAME/TXT records your provider gives you.
- **DMARC:** start with `_dmarc` TXT `v=DMARC1; p=none; rua=mailto:you@yourdomain.com`, then move to `quarantine` once reports look clean.
- Keep volumes low (the default cap is 10/day), send only relevant one-to-one messages, and keep the unsubscribe line. Every message has a footer, plus `List-Unsubscribe` and one-click headers when the Worker knows its public URL.

### Step 9. Inbound replies (Cloudflare Email Routing)

SMTP only sends; it never gives the app access to your inbox. To receive replies you need a domain on Cloudflare:

1. Cloudflare dashboard → your domain → **Email → Email Routing → Enable**. Cloudflare adds the MX and SPF records.
2. **Destination addresses → add `itsdevsarun@gmail.com`** and click the verification email.
3. **Routing rules → Custom address**, e.g. `replies@yourdomain.com` → **Send to a Worker → freelance-leads**.
4. In **Integrations → Email settings**: set inbound replies to `cloudflare_email_routing`, the inbound address to `replies@yourdomain.com`, and optionally **forward to** `itsdevsarun@gmail.com` (it must be a verified destination).

Outgoing pitches then use `Reply-To: replies@yourdomain.com`. Replies are matched to the lead by `In-Reply-To`/`References` against the stored Message-IDs, or, failing that, by the sender's address. Bounces (DSNs) mark the message bounced and suppress the address. Messages that cannot be matched appear in Conversations as **unmatched**, and you can assign them to a lead.

When inbound is not configured, the Conversations page and Health say so plainly. The app does not pretend to monitor anything.

If you want the system to read your Gmail inbox directly, that needs a separate Gmail API OAuth integration (Google Cloud project, consent screen, `gmail.readonly` scope and token refresh). That is **not implemented** here. The supported option is forwarding through Email Routing.

### Step 10. Owner email notifications (optional)

To get handoff emails for free through Cloudflare:
1. Finish step 9 so Email Routing is on and Gmail is a verified destination.
2. In `wrangler.jsonc`, uncomment the `send_email` block and set `vars.NOTIFY_FROM` to an address on your routed domain (e.g. `alerts@yourdomain.com`). Redeploy.
3. Press **Integrations → Send test owner email**.

Without this, notifications go through your outbound provider. If neither is set up, you still get Telegram notifications, and Health shows the email channel as missing.

---

## 4. Using it

1. **Portfolio & pitch.** At build time I could not fetch devsarun.io (the sandbox blocked it), so the seeded services and projects (Internship Adda, Internship Adda AI Studio, Tunnl, InboxSwift) are **unverified** and the AI will not use them yet. Press **Import from devsarun.io** (this runs from Cloudflare). Then, for each project, check the summary and URL, delete anything wrong, tick **verified**, and press **Mark reviewed**. Prices are labelled "starting point, negotiable".
2. **Sources.** Add the *HN: Seeking freelancer* preset (public Algolia API, no key), your own RSS feeds, or a Brave Search query (needs `brave_search_api_key`; Brave gives a small free monthly credit, so check your plan). Press **Test discovery** and read the result and any error.
3. **Campaign.** Set keywords, exclusions, locations, minimum score, caps and the send window (UTC; IST = UTC + 5:30).
4. Every 15 minutes the cron discovers, qualifies and drafts. You get a Telegram message per draft with **Preview / approve** buttons. Approving needs a second **Confirm send** tap. Repeated taps are ignored.
5. Replies get classified. Opt-outs are suppressed immediately with no AI involved. Questions get a drafted reply for your review. Interest or binding-terms questions create a **handoff**: a Telegram message plus email labelled *Interested / Ready for human discussion*.

### Lead workflow

`new → qualified → draft_ready → queued → sent → replied → interested → handoff → closed_won / closed_lost`

Side states are `rejected`, `paused`, `failed`, `blocked`, `not_interested` and `opted_out` (terminal). Every transition is validated, uses compare-and-set, and is written to the audit log. `closed_*` is owner-only.

### Telegram commands

`/dashboard` `/summary` `/leads` `/interested` `/drafts` `/pause` `/resume` (with confirmation) `/health` `/login`. Only your `TELEGRAM_OWNER_ID` is served. Anyone else gets "This is a private bot."

---

## 5. Dry test, then going live safely

Out of the box the app is in **dry-run + review mode**: approved messages are recorded as `dry_run` and never sent.

Integration checklist (use your own test addresses and a second Telegram account):

- [ ] `/health` in Telegram shows D1, keys, bot token, owner ID and webhook secret as ✅.
- [ ] From a **second Telegram account**, send `/pause` to the bot. It answers "private bot" and nothing changes.
- [ ] Integrations: **Test Groq**, **Test Workers AI**, **Send test message** (Telegram).
- [ ] **Test connection** for email, then **Send real test email** to a second address you own. Check it arrives, and check that SPF/DKIM pass (Gmail → "Show original").
- [ ] With inbound configured, reply to that test email. It appears in Conversations (unmatched, because it is not a lead).
- [ ] Add a manual lead with **your own second email address** as the contact. Generate a draft, approve it, then run **Audit → Run send**. The result is `dry_run`.
- [ ] Turn dry-run **off** (confirmation required). Approve a new draft to your test address and run send. You receive it. Reply "Yes, interested". Within about 15 minutes you get the handoff on Telegram and email, and the lead shows `handoff`.
- [ ] Reply "unsubscribe" from the test address on another lead. The address is suppressed and the lead becomes `opted_out`. Click the footer unsubscribe link on another message.
- [ ] Press the **Pause all** kill switch and confirm that Run send says "global pause is on".

Then go live slowly. Keep review mode on and the daily cap low. Turn on **automatic mode** only for sources you trust, under *Campaign*, together with the per-source "Allow automatic mode" box. Even then, any message that mentions price, timeline, guarantees, contracts or unknown links, or comes from a listing flagged for possible prompt injection, still waits for your review.

---

## 6. Security notes

- **Secrets that need wrangler:** the bot token, webhook secret, encryption key and signing key. These are needed to authenticate you, so they cannot be stored in the dashboard.
- **Dashboard-managed secrets** (Groq, SMTP password, Resend, Brave) are encrypted with AES-256-GCM, using `SECRETS_ENCRYPTION_KEY` and the secret's name as associated data. They are write-only: the API returns only masked values and test results, never the decrypted value.
- **Back up the key.** If you lose `SECRETS_ENCRYPTION_KEY`, the stored credentials cannot be recovered; you would re-enter them. Store the key in a password manager.
- **Rotating the key:**
  1. `npx wrangler secret put SECRETS_ENCRYPTION_KEY_PREVIOUS` (enter the **old** key)
  2. `npx wrangler secret put SECRETS_ENCRYPTION_KEY` (enter a **new** key from `npm run gen-key`)
  3. Dashboard → Integrations → **Re-encrypt all with current key**
  4. `npx wrangler secret delete SECRETS_ENCRYPTION_KEY_PREVIOUS`
- **Limits of this approach:** anyone with both Worker-secret access and D1 access to your Cloudflare account can decrypt the credentials. The encryption protects against D1 exports, backups and logs leaking, not against a compromised Cloudflare account. Turn on 2FA for Cloudflare and Telegram.
- **API protection:** every `/api` route needs a session. Cookie sessions also need a same-origin `Origin` header and an `X-Requested-With` header (CSRF). Requests are rate-limited per IP (D1 counters), inputs are validated, CSP/HSTS/nosniff/frame headers are set, and the frame policy allows only Telegram to embed `/tg/`.
- **Prompt injection:** listings and emails are wrapped as `<untrusted_data>` with their delimiters neutralised. The model has no tools, and its output is parsed into a fixed schema. Outgoing text goes through code-level guardrails. The model cannot change settings, approve or send anything. Instruction-like content flags the lead, which then always needs review.
- **Logs:** the audit log strips keys that look like credentials. Worker console logs contain only trimmed error messages.

---

## 7. Feature status

"Tested" means covered by the 70 automated tests here (`npm test`), which run against a SQLite D1 shim with the external services mocked. Nothing has been deployed to a real Cloudflare account or connected to real Telegram, Groq, SMTP or Email Routing yet, because I could not do that from this sandbox. Run the checklist in section 5 after you deploy.

| Feature | Status |
|---|---|
| D1 schema + migrations, sample data | Working (tested on SQLite) |
| Telegram initData validation (signature, freshness, owner) | Working (tested) |
| Telegram webhook secret, owner-only commands, dedupe, confirm-before-send | Working (tested); needs your bot token and webhook |
| Browser login via one-time Telegram link | Working (tested) |
| Cloudflare Access JWT validation | Working (tested with generated keys); needs your Access app |
| Encrypted dashboard secrets, masking, rotation | Working (tested) |
| Dashboard: all 10 screens, mobile layout | Working: rendered in a headless browser against the real Worker code with sample data, no JS errors |
| Kill switch, dry-run default, review mode, auto-mode gates | Working (tested) |
| RSS/Atom parsing, HN Algolia adapter | Working (tested with fixtures); live feeds not fetched from here |
| Brave Search adapter | Implemented; needs your API key; untested against the live API |
| Manual leads, dedupe, prefilter, recency/geo/budget filters | Working (tested) |
| AI analysis, pitches, reply classification, handoff summary | Working with mocked providers; real output quality depends on the model you choose |
| Groq + Workers AI fallback, budgets, backoff, quota pause | Working (tested with mocks); needs your Groq key |
| SMTP sending (465 implicit TLS / 587 STARTTLS) | Protocol tested against a scripted server; needs your provider to accept Cloudflare connections |
| Resend HTTP sending with idempotency key | Working (tested with mocks); needs your key and a verified domain |
| Caps, cooldowns, suppression, retries, no double-send | Working (tested) |
| Inbound replies via Email Routing, threading, bounces, opt-outs | Working (tested with raw MIME fixtures); needs a domain with Email Routing |
| Handoff notifications (Telegram + email) | Working (tested with mocks); email needs step 9/10 or an outbound provider |
| Unsubscribe links (signed, one-click POST) | Working (tested); needs `SESSION_SIGNING_KEY` |
| Listing inspection: forms, CAPTCHA/login detection, robots.txt | Working (tested) |
| Automatic form submission | Limited: only with an explicit per-source policy, a matching endpoint on the page, no CAPTCHA or login, and robots.txt permission. Never retried. Without a browser engine, JavaScript-heavy sites cannot be submitted, so those stay manual copy-and-paste |
| Portfolio import from devsarun.io | Implemented; untested against the live site (blocked from the sandbox). Imported items stay unverified until you review them |
| Reading your Gmail inbox directly | Not implemented (needs Gmail API OAuth); use Email Routing forwarding |
| Platforms behind logins (Upwork, Fiverr, LinkedIn, etc.) | Not supported by design; no login or anti-bot bypass |

### Known limitations

- The 10 ms CPU limit on Workers Free: parsing very large feeds could exceed it. Batches are kept small, and if you see "exceeded CPU" errors, lower *Items per source per run* or move to Workers Paid.
- Delivery status: "sent" means your provider **accepted** the message, not that it reached the inbox. Bounces are detected only when inbound is configured.
- Dry-run sends move leads to `sent` (flagged `dry_run_only`) so you can test the full flow. Before going live, reject or reset those leads as needed.
- The AI's budget detection and matching are estimates; review scores before trusting automatic mode.
- Times are UTC throughout.

---

## 8. Local development

```bash
npm test                 # 70 tests, Node 22.6+ (uses node:sqlite)
npm run typecheck        # tsc on src/
npm run preview:local    # UI preview at http://127.0.0.1:8788 with sample data (owner session injected, local only)
npm run dev              # wrangler dev (needs .dev.vars, see .dev.vars.example)
npm run db:migrate:local && npm run db:seed:local
```
