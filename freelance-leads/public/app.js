/* Lead desk dashboard. Vanilla JS, no build step. All text is inserted with
   textContent (never innerHTML) because lead and email content is untrusted. */
(function () {
  'use strict';

  const IS_MINIAPP = location.pathname.startsWith('/tg');
  let token = IS_MINIAPP ? sessionStorage.getItem('fl_token') : null;
  const view = document.getElementById('view');
  let state = { automation: null };

  // ---------- helpers ----------
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
        else if (k === 'value') el.value = v;
        else if (k === 'checked') el.checked = !!v;
        else if (k === 'text') el.textContent = v;
        else el.setAttribute(k, v === true ? '' : String(v));
      }
    }
    for (const c of children.flat(5)) {
      if (c === null || c === undefined || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }
  const $ = (sel, root = document) => root.querySelector(sel);
  function toast(msg, ms = 3500) {
    const t = document.getElementById('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.remove('show'), ms);
  }
  function fmt(d) { return d ? new Date(d).toLocaleString() : '—'; }
  function badge(text, kind) { return h('span', { class: 'badge ' + (kind || '') }, text); }
  function statusBadge(s) {
    const good = ['interested', 'handoff', 'closed_won', 'sent', 'dry_run', 'ok', 'qualified'];
    const bad = ['failed', 'blocked', 'opted_out', 'error', 'bounced', 'rejected', 'not_interested', 'closed_lost'];
    return badge(s, good.includes(s) ? 'ok' : bad.includes(s) ? 'bad' : 'warn');
  }
  function parse(j, f) { try { return JSON.parse(j); } catch { return f; } }
  function busy(btn, p) {
    if (btn) btn.disabled = true;
    return p.finally(() => { if (btn) btn.disabled = false; });
  }

  async function api(method, path, body) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    else headers['X-Requested-With'] = 'fl-dashboard';
    const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin' });
    if (res.status === 401 && IS_MINIAPP) {
      sessionStorage.removeItem('fl_token');
      token = null;
      await miniAppLogin();
      return api(method, path, body);
    }
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('json') ? await res.json() : await res.text();
    if (!res.ok) throw new Error((data && data.error) || ('HTTP ' + res.status));
    return data;
  }
  const act = (btn, p, okMsg) => busy(btn, p.then((r) => { if (okMsg) toast(typeof okMsg === 'function' ? okMsg(r) : okMsg); return r; }).catch((e) => { toast('⚠️ ' + e.message, 6000); throw e; }));

  // ---------- Telegram Mini App auth ----------
  function loadTelegramSdk() {
    return new Promise((resolve, reject) => {
      if (window.Telegram && window.Telegram.WebApp) return resolve(window.Telegram.WebApp);
      const s = document.createElement('script');
      s.src = 'https://telegram.org/js/telegram-web-app.js';
      s.onload = () => resolve(window.Telegram && window.Telegram.WebApp);
      s.onerror = () => reject(new Error('Could not load Telegram SDK'));
      document.head.append(s);
    });
  }
  async function miniAppLogin() {
    const wa = await loadTelegramSdk();
    if (!wa || !wa.initData) throw new Error('Open this page from the Telegram bot.');
    wa.ready();
    wa.expand();
    const res = await fetch('/api/auth/telegram', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ initData: wa.initData }) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Sign-in failed');
    token = data.token;
    sessionStorage.setItem('fl_token', token);
  }

  // ---------- chrome ----------
  function renderChrome() {
    const a = state.automation;
    const mb = document.getElementById('modeBadge');
    const pb = document.getElementById('pauseBtn');
    if (!a) return;
    mb.textContent = a.global_pause ? 'PAUSED' : (a.dry_run ? 'DRY-RUN · ' : 'LIVE · ') + a.mode;
    mb.className = 'badge ' + (a.global_pause ? 'bad' : a.dry_run ? 'warn' : 'ok');
    pb.textContent = a.global_pause ? '▶ Resume' : '⏸ Pause all';
    pb.className = 'btn small ' + (a.global_pause ? 'primary' : 'danger');
  }
  document.getElementById('pauseBtn').addEventListener('click', async (e) => {
    const paused = !(state.automation && state.automation.global_pause);
    if (!paused && !confirm('Resume automation?')) return;
    const r = await act(e.target, api('POST', '/api/pause', { paused }), paused ? 'Paused: no discovery, sends, replies or form submissions.' : 'Resumed');
    state.automation = r.automation;
    renderChrome();
  });
  document.getElementById('menuBtn').addEventListener('click', () => document.getElementById('nav').classList.toggle('open'));
  document.getElementById('logoutLink').addEventListener('click', async (e) => {
    e.preventDefault();
    await api('POST', '/api/auth/logout').catch(() => {});
    sessionStorage.removeItem('fl_token');
    location.href = '/';
  });

  // ---------- screens ----------
  const screens = {};

  screens.overview = async () => {
    const d = await api('GET', '/api/overview');
    state.automation = d.automation;
    renderChrome();
    const s = d.stats;
    const stat = (label, v, sub) => h('div', { class: 'stat' }, h('b', null, v), label, sub ? h('div', { class: 'muted small' }, sub) : null);
    const ai = (name, u) => h('div', { class: 'stat' }, h('b', null, `${u.requests}/${u.budget}`), name + ' requests today', h('div', { class: 'muted small' }, `${u.tokens_in + u.tokens_out} tokens · ${u.errors} errors`, u.paused_until ? h('div', null, badge('paused until ' + fmt(u.paused_until), 'bad')) : null));
    return [
      h('h1', null, 'Overview'),
      d.automation.dry_run ? h('div', { class: 'notice' }, 'Dry-run is ON. Nothing is actually sent or submitted; sends are recorded as "dry_run". Turn it off in Campaign & automation when you are ready.') : null,
      h('div', { class: 'grid' },
        stat('Discovered (7 days)', s.discovered_7d), stat('Qualified', s.qualified), stat('Contacted', s.contacted, `${s.contacted_live} live`),
        stat('Replies', s.replies), stat('Interested / handoff', s.interested), stat('Drafts waiting', s.drafts_waiting), stat('Queued', s.queued)),
      h('h2', null, 'AI usage'),
      h('div', { class: 'grid' }, ai('Groq', d.ai.groq), ai('Workers AI', d.ai.workers_ai)),
      h('h2', null, 'Automation'),
      h('div', { class: 'card small' },
        `Mode: ${d.automation.mode} · Dry-run: ${d.automation.dry_run ? 'on' : 'off'} · Pause: ${d.automation.global_pause ? 'on' : 'off'} · Daily send cap: ${d.limits.daily_sends} · Last scheduler tick: ${d.last_tick ? fmt(d.last_tick.at) : 'never'}`),
      (d.errors.length || d.sourceErrors.length) ? h('h2', null, 'Recent errors') : null,
      d.errors.map((e) => h('div', { class: 'notice bad small' }, `${e.job} · ${fmt(e.started_at)} · ${(parse(e.detail, {}).error) || e.detail}`)),
      d.sourceErrors.map((e) => h('div', { class: 'notice bad small' }, `Source "${e.name}": ${e.last_error}`)),
      h('h2', null, 'Recent activity'),
      h('div', { class: 'card' }, d.activity.length ? d.activity.map((a) => h('div', { class: 'list-item small' }, h('span', { class: 'muted' }, fmt(a.at) + ' · ' + a.actor + ' · '), a.action, a.entity_id ? h('span', { class: 'muted' }, ' ' + a.entity_id) : null)) : h('p', { class: 'muted' }, 'No activity yet.')),
    ];
  };

  screens.leads = async (id) => {
    if (id) return leadDetail(id);
    const q = new URLSearchParams(location.hash.split('?')[1] || '');
    const d = await api('GET', '/api/leads?' + q.toString());
    const search = h('input', { type: 'text', placeholder: 'Search title, client, email…', value: q.get('q') || '' });
    const status = h('select', null, h('option', { value: '' }, 'All statuses'), d.statuses.map((s) => h('option', { value: s, selected: q.get('status') === s ? true : null }, s)));
    const apply = () => { const p = new URLSearchParams(); if (search.value) p.set('q', search.value); if (status.value) p.set('status', status.value); location.hash = '#/leads?' + p.toString(); };
    search.addEventListener('keydown', (e) => { if (e.key === 'Enter') apply(); });
    status.addEventListener('change', apply);
    const add = addLeadForm();
    return [
      h('h1', null, 'Leads'),
      h('div', { class: 'row' }, h('div', { class: 'spacer' }, search), status, h('button', { class: 'btn', onclick: () => add.classList.toggle('hidden') }, '+ Add lead')),
      add,
      h('p', { class: 'muted small' }, `${d.total} leads`),
      h('div', { class: 'card table-wrap' }, h('table', null,
        h('tr', null, h('th', null, 'Lead'), h('th', null, 'Score'), h('th', null, 'Status'), h('th', null, 'Found')),
        d.leads.map((l) => h('tr', null,
          h('td', null, h('a', { href: '#/leads/' + l.id }, l.title), h('div', { class: 'muted small' }, [l.client_name, l.contact_email, l.budget].filter(Boolean).join(' · ')),
            l.match_rationale ? h('div', { class: 'small' }, l.match_rationale) : null,
            parse(l.flags, []).map((f) => h('span', { class: 'chip' }, f))),
          h('td', null, l.match_score === null ? '—' : String(l.match_score)),
          h('td', null, statusBadge(l.status)),
          h('td', { class: 'small' }, fmt(l.discovered_at), l.source_url ? h('div', null, h('a', { href: l.source_url, target: '_blank', rel: 'noopener noreferrer' }, 'source ↗')) : null))))),
    ];
  };

  function addLeadForm() {
    const f = { url: h('input', { type: 'url', placeholder: 'https://… (listing URL)' }), title: h('input', { type: 'text' }), client_name: h('input', { type: 'text' }), contact_email: h('input', { type: 'email', placeholder: 'only if publicly provided' }), budget: h('input', { type: 'text' }), text: h('textarea', { placeholder: 'Paste the listing text' }) };
    const btn = h('button', { class: 'btn primary', onclick: async () => {
      const body = Object.fromEntries(Object.entries(f).map(([k, el]) => [k, el.value]));
      const r = await act(btn, api('POST', '/api/leads', body), (r) => r.inserted ? 'Lead added' : 'Duplicate: ' + r.reason);
      if (r.leadId) location.hash = '#/leads/' + r.leadId;
    } }, 'Add lead');
    return h('div', { class: 'card hidden' }, h('h3', null, 'Add a lead manually'),
      h('label', null, 'Listing URL'), f.url, h('label', null, 'Title'), f.title, h('label', null, 'Client / business'), f.client_name,
      h('label', null, 'Public contact email'), f.contact_email, h('label', null, 'Budget (as stated)'), f.budget, h('label', null, 'Listing text'), f.text, h('div', { class: 'row' }, btn));
  }

  async function leadDetail(id) {
    const d = await api('GET', '/api/leads/' + id);
    const l = d.lead;
    const fi = parse(l.form_info, null);
    const fields = ['title', 'client_name', 'contact_email', 'contact_url', 'budget', 'location', 'summary', 'requirements', 'next_action', 'notes'];
    const inputs = Object.fromEntries(fields.map((k) => [k, ['summary', 'requirements', 'notes'].includes(k) ? h('textarea', { value: l[k] || '' }) : h('input', { type: 'text', value: l[k] || '' })]));
    const save = h('button', { class: 'btn primary', onclick: () => act(save, api('PATCH', '/api/leads/' + id, Object.fromEntries(fields.map((k) => [k, inputs[k].value]))), 'Saved') }, 'Save changes');
    const statusSel = h('select', null, ['qualified', 'paused', 'rejected', 'blocked', 'not_interested', 'interested', 'handoff', 'opted_out', 'closed_won', 'closed_lost', 'new'].map((s) => h('option', { value: s }, s)));
    const setStatus = h('button', { class: 'btn', onclick: async () => {
      const to = statusSel.value;
      const body = { status: to, reason: 'set from dashboard' };
      if (to === 'closed_won' || to === 'closed_lost') {
        if (!confirm(`Mark this deal as ${to === 'closed_won' ? 'WON' : 'closed (lost)'}? Only you can do this.`)) return;
        body.confirm = true;
      }
      await act(setStatus, api('POST', `/api/leads/${id}/status`, body), 'Status updated');
      route();
    } }, 'Set status');
    const btn = (label, fn, cls) => { const b = h('button', { class: 'btn ' + (cls || '') }, label); b.addEventListener('click', () => fn(b)); return b; };
    return [
      h('p', null, h('a', { href: '#/leads' }, '← Leads')),
      h('h1', null, l.title),
      h('div', { class: 'row' }, statusBadge(l.status), l.match_score !== null ? badge('score ' + l.match_score) : null, l.category ? badge(l.category) : null, parse(l.flags, []).map((f) => badge(f, 'warn'))),
      l.match_rationale ? h('p', null, l.match_rationale) : null,
      h('div', { class: 'card small' },
        h('div', null, 'Source: ', l.source_url ? h('a', { href: l.source_url, target: '_blank', rel: 'noopener noreferrer' }, l.source_url) : '—'),
        h('div', null, `Discovered ${fmt(l.discovered_at)} · listed ${fmt(l.listing_date)} · contact method: ${l.contact_method || '—'} · follow-ups sent: ${l.followups_sent}`)),
      h('div', { class: 'row' },
        btn('🤖 Analyse', (b) => act(b, api('POST', `/api/leads/${id}/analyze`), 'Analysed').then(route)),
        btn('🔎 Inspect listing page', (b) => act(b, api('POST', `/api/leads/${id}/inspect`), 'Inspected').then(route)),
        btn('✍️ Generate pitch draft', (b) => act(b, api('POST', `/api/leads/${id}/draft`, { kind: 'initial' }), 'Draft created').then(() => { location.hash = '#/drafts'; })),
        btn('🗑 Delete lead', async (b) => { if (!confirm('Delete this lead and its messages permanently?')) return; await act(b, api('DELETE', '/api/leads/' + id), 'Deleted'); location.hash = '#/leads'; }, 'danger')),
      h('div', { class: 'card' }, h('div', { class: 'row' }, statusSel, setStatus), h('p', { class: 'muted small' }, 'Only you can mark a deal won or closed. The AI never does.')),
      fi ? h('div', { class: 'card small' }, h('h3', null, 'Listing page inspection'),
        h('div', null, `Inspected ${fmt(fi.inspected_at)} · robots.txt ${fi.robots_allowed ? 'allows' : 'disallows'} · HTTP ${fi.http_status ?? '—'}`),
        fi.blocked_reason ? h('div', { class: 'notice bad' }, fi.blocked_reason) : null,
        fi.forms.map((f) => h('div', null, `Form → ${f.method} ${f.action} (${f.fields.length} fields)${f.has_captcha ? ' · CAPTCHA: manual only' : ''}${f.needs_login ? ' · login required: manual only' : ''}`)),
        fi.apply_links.map((a) => h('div', null, 'Apply/contact link: ', h('a', { href: a, target: '_blank', rel: 'noopener noreferrer' }, a))),
        fi.mailto.length ? h('div', null, 'Public mailto: ' + fi.mailto.join(', ')) : null) : null,
      h('details', { class: 'card' }, h('summary', null, 'Edit lead details'), fields.map((k) => [h('label', null, k.replace('_', ' ')), inputs[k]]), h('div', { class: 'row' }, save)),
      h('h2', null, 'Conversation'),
      h('div', { class: 'card' }, d.messages.length ? d.messages.map((m) => h('div', { class: 'list-item' },
        h('div', { class: 'row small' }, badge(m.direction === 'out' ? 'sent by you' : 'from client', m.direction === 'out' ? '' : 'ok'), statusBadge(m.status), m.classification ? badge(m.classification) : null, h('span', { class: 'muted' }, fmt(m.sent_at || m.received_at || m.created_at))),
        h('div', { class: 'small muted' }, `${m.from_addr || ''} → ${m.to_addr || ''} · ${m.subject || ''}`),
        h('pre', { class: 'msg' }, m.body_text || ''), m.last_error ? h('div', { class: 'small notice bad' }, m.last_error) : null)) : h('p', { class: 'muted' }, 'No messages yet.')),
      d.handoffs.length ? [h('h2', null, 'Handoffs'), d.handoffs.map((x) => { const s = parse(x.summary, {}); return h('div', { class: 'card small' }, h('b', null, s.label || 'Interested / Ready for human discussion'), h('div', null, s.conversation_summary || ''), h('div', null, 'Budget: ' + (s.budget || 'not stated') + ' · Timeline: ' + (s.timeline || 'not stated')), (s.unresolved_questions || []).length ? h('div', null, 'Open questions: ' + s.unresolved_questions.join('; ')) : null, h('div', null, 'Next: ' + (s.suggested_next_action || '')), h('div', { class: 'muted' }, `Telegram: ${x.notified_telegram ? 'sent' : 'not sent'} · Email: ${x.notified_email ? 'sent' : 'not sent'}${x.notify_error ? ' · ' + x.notify_error : ''}`)); })] : null,
      h('h2', null, 'Drafts'),
      d.drafts.length ? d.drafts.map((x) => h('div', { class: 'card small' }, h('div', { class: 'row' }, badge(x.kind), badge(x.channel), statusBadge(x.status), h('span', { class: 'muted' }, fmt(x.created_at))), h('div', null, x.subject || ''))) : h('p', { class: 'muted' }, 'No drafts.'),
      h('h2', null, 'Activity'),
      h('div', { class: 'card small' }, d.audit.map((a) => h('div', { class: 'list-item' }, h('span', { class: 'muted' }, fmt(a.at) + ' · ' + a.actor + ' · '), a.action, ' ', h('span', { class: 'muted' }, a.detail)))),
    ];
  }

  screens.drafts = async () => {
    const tab = new URLSearchParams(location.hash.split('?')[1] || '').get('status') || 'open';
    const d = await api('GET', '/api/drafts?status=' + tab);
    const tabs = h('div', { class: 'tabs' }, ['open', 'queued', 'sent', 'failed', 'rejected', 'all'].map((t) => h('a', { class: 'btn small ' + (t === tab ? 'active' : ''), href: '#/drafts?status=' + t }, t)));
    return [
      h('h1', null, 'Drafts & approvals'),
      d.dry_run ? h('div', { class: 'notice' }, 'Dry-run is ON: approving queues the message but nothing leaves the system.') : h('div', { class: 'notice bad' }, 'LIVE: approved email drafts will really be sent during the send window.'),
      tabs,
      d.drafts.length ? d.drafts.map(draftCard) : h('p', { class: 'muted' }, 'Nothing here.'),
    ];
  };

  function draftCard(x) {
    const notes = parse(x.guardrail_notes, []);
    const editable = ['draft', 'blocked'].includes(x.status);
    const subj = h('input', { type: 'text', value: x.subject || '', disabled: editable ? null : true });
    const body = h('textarea', { class: 'tall', value: x.body, disabled: editable ? null : true });
    const b = (label, fn, cls) => { const el = h('button', { class: 'btn ' + (cls || '') }, label); el.addEventListener('click', () => fn(el)); return el; };
    const changed = () => subj.value !== (x.subject || '') || body.value !== x.body;
    const buttons = [];
    if (editable) {
      buttons.push(b('💾 Save edit', (el) => act(el, api('PATCH', '/api/drafts/' + x.id, { subject: subj.value, body: body.value }), 'Saved (guardrails re-checked)').then(route)));
      if (x.status === 'draft' && x.channel !== 'manual') {
        buttons.push(b('✅ Approve & queue', async (el) => {
          if (changed()) { toast('Save your edit first so guardrails can re-check it.'); return; }
          if (!confirm(`Send this ${x.channel === 'form' ? 'form submission' : 'email'} to ${x.to_address || 'the listing'}?`)) return;
          await act(el, api('POST', `/api/drafts/${x.id}/approve`, { confirm: true }), (r) => r.message);
          route();
        }, 'primary'));
      }
      if (x.channel === 'manual' || x.channel === 'form') {
        buttons.push(b('📋 Copy text', async () => { await navigator.clipboard.writeText(body.value); toast('Copied'); }));
        buttons.push(b('✔ I submitted it manually', (el) => act(el, api('POST', `/api/drafts/${x.id}/manual-sent`), 'Marked as submitted').then(route)));
      }
      buttons.push(b('🔁 Regenerate', (el) => act(el, api('POST', `/api/drafts/${x.id}/regenerate`), 'Regenerated').then(route)));
      buttons.push(b('❌ Reject', (el) => act(el, api('POST', `/api/drafts/${x.id}/reject`), 'Rejected').then(route), 'danger'));
    }
    return h('div', { class: 'card' },
      h('div', { class: 'row' }, h('a', { href: '#/leads/' + x.lead_id }, x.lead_title), h('span', { class: 'spacer' }), badge(x.kind), badge(x.channel), statusBadge(x.status), x.approved_by ? badge('approved by ' + x.approved_by) : null),
      h('div', { class: 'small muted' }, 'Destination: ', x.channel === 'email' ? (x.to_address || '(no address)') : x.to_address ? h('a', { href: x.to_address, target: '_blank', rel: 'noopener noreferrer' }, x.to_address) : '(open the listing)', x.source_url ? [' · ', h('a', { href: x.source_url, target: '_blank', rel: 'noopener noreferrer' }, 'listing ↗')] : null),
      notes.length ? h('div', { class: 'notice ' + (notes.some((n) => n.startsWith('BLOCK')) ? 'bad' : '') }, notes.map((n) => h('div', { class: 'small' }, n))) : null,
      h('label', null, 'Subject'), subj, h('label', null, 'Exact message that will be sent'), body,
      h('div', { class: 'row' }, buttons));
  }

  screens.conversations = async () => {
    const d = await api('GET', '/api/conversations');
    return [
      h('h1', null, 'Conversations'),
      d.inbound_configured ? h('div', { class: 'notice ok' }, `Inbound replies are routed to ${d.inbound_address} via Cloudflare Email Routing.`) :
        h('div', { class: 'notice bad' }, 'Inbound email is NOT configured. Replies are not being monitored, so nothing will appear here automatically. See Integrations → Inbound email.'),
      d.handoffs.length ? [h('h2', null, 'Interested / Ready for human discussion'), d.handoffs.map((x) => { const s = parse(x.summary, {}); return h('div', { class: 'card small' }, h('a', { href: '#/leads/' + x.lead_id }, x.title), h('div', null, s.conversation_summary || ''), h('div', { class: 'muted' }, fmt(x.created_at))); })] : null,
      h('h2', null, 'Inbound messages'),
      d.messages.length ? d.messages.map((m) => {
        const re = h('button', { class: 'btn small' }, 'Re-classify');
        re.addEventListener('click', () => act(re, api('POST', `/api/messages/${m.id}/reprocess`), (r) => 'Result: ' + r.result).then(route));
        return h('div', { class: 'card' },
          h('div', { class: 'row small' }, m.lead_id ? h('a', { href: '#/leads/' + m.lead_id }, m.lead_title || m.lead_id) : badge('unmatched', 'warn'), h('span', { class: 'spacer' }), m.classification ? badge(m.classification) : null, m.lead_status ? statusBadge(m.lead_status) : null),
          h('div', { class: 'small muted' }, `${m.from_addr || ''} · ${m.subject || ''} · ${fmt(m.received_at)}`),
          h('pre', { class: 'msg' }, m.body_text || ''),
          m.lead_id ? h('div', { class: 'row' }, re) : assignBox(m.id));
      }) : h('p', { class: 'muted' }, 'No inbound messages yet.'),
    ];
  };
  function assignBox(msgId) {
    const inp = h('input', { type: 'text', placeholder: 'lead_… id to assign' });
    const btn = h('button', { class: 'btn small' }, 'Assign to lead');
    btn.addEventListener('click', () => act(btn, api('POST', `/api/messages/${msgId}/assign`, { lead_id: inp.value.trim() }), 'Assigned').then(route));
    return h('div', { class: 'row' }, inp, btn);
  }

  screens.sources = async () => {
    const [d, a] = await Promise.all([api('GET', '/api/sources'), api('GET', '/api/adapters')]);
    const typeSel = h('select', null, a.adapters.map((x) => h('option', { value: x.type }, x.label)));
    const name = h('input', { type: 'text', placeholder: 'Name' });
    const cfgBox = h('div');
    const cfgInputs = {};
    const renderCfg = () => {
      cfgBox.replaceChildren();
      const info = a.adapters.find((x) => x.type === typeSel.value);
      for (const f of info.configFields) { cfgInputs[f.key] = h('input', { type: 'text' }); cfgBox.append(h('label', null, f.label + (f.required ? ' *' : '')), cfgInputs[f.key]); }
      cfgBox.append(h('p', { class: 'muted small' }, 'Needs: ' + info.needs), h('p', { class: 'muted small' }, 'Limits: ' + info.limitations));
    };
    typeSel.addEventListener('change', () => { for (const k in cfgInputs) delete cfgInputs[k]; renderCfg(); });
    renderCfg();
    const addBtn = h('button', { class: 'btn primary' }, 'Add source (disabled until you enable it)');
    addBtn.addEventListener('click', () => act(addBtn, api('POST', '/api/sources', { name: name.value, type: typeSel.value, config: Object.fromEntries(Object.entries(cfgInputs).map(([k, el]) => [k, el.value])) }), 'Source added').then(route));
    const presetBtns = a.presets.map((p) => { const b = h('button', { class: 'btn small' }, '+ ' + p.name); b.addEventListener('click', () => act(b, api('POST', '/api/sources', { name: p.name, type: p.type, config: p.config, notes: p.notes }), 'Preset added (disabled)').then(route)); return b; });
    return [
      h('h1', null, 'Sources & discovery'),
      h('div', { class: 'notice small' }, 'Discovery only sees the feeds, APIs and search providers you configure here. It does not crawl the whole web, never logs in, and never bypasses CAPTCHAs or bot checks.'),
      d.sources.length ? d.sources.map((s) => sourceCard(s, a.adapters)) : h('p', { class: 'muted' }, 'No sources yet. Add a preset or your own below.'),
      h('div', { class: 'card' }, h('h3', null, 'Presets'), h('div', { class: 'row' }, presetBtns)),
      h('div', { class: 'card' }, h('h3', null, 'Add a source'), h('label', null, 'Type'), typeSel, h('label', null, 'Name'), name, cfgBox, h('div', { class: 'row' }, addBtn)),
    ];
  };
  function sourceCard(s, adapters) {
    const info = adapters.find((x) => x.type === s.type) || { configFields: [] };
    const cfg = parse(s.config, {});
    const inputs = {};
    const cfgEls = info.configFields.map((f) => { inputs[f.key] = h('input', { type: 'text', value: cfg[f.key] || '' }); return [h('label', null, f.label), inputs[f.key]]; });
    const enabled = h('input', { type: 'checkbox', checked: s.enabled === 1 });
    const auto = h('input', { type: 'checkbox', checked: s.auto_send === 1 });
    const policy = h('textarea', { value: s.form_policy && s.form_policy !== '{}' ? JSON.stringify(parse(s.form_policy, {}), null, 2) : '' , placeholder: '{"allowed": true, "endpoint": "https://site/apply", "fields": {"name": "{{owner_name}}", "email": "{{sender_email}}", "message": "{{body}}"}, "success_text": "Thank you"}' });
    const save = h('button', { class: 'btn primary' }, 'Save');
    save.addEventListener('click', () => {
      let fp;
      try { fp = policy.value.trim() ? JSON.parse(policy.value) : {}; } catch { toast('Form policy is not valid JSON'); return; }
      if (auto.checked && s.auto_send !== 1 && !confirm('Allow automatic mode for leads from this source? Global automatic mode must also be on.')) return;
      act(save, api('PATCH', '/api/sources/' + s.id, { config: Object.fromEntries(Object.entries(inputs).map(([k, el]) => [k, el.value])), enabled: enabled.checked, auto_send: auto.checked, form_policy: fp }), 'Saved').then(route);
    });
    const test = h('button', { class: 'btn' }, '🧪 Test discovery (5 items)');
    test.addEventListener('click', () => act(test, api('POST', `/api/sources/${s.id}/test`), (r) => JSON.stringify(r.sources && r.sources[0])).then(route));
    const del = h('button', { class: 'btn danger' }, 'Delete');
    del.addEventListener('click', async () => { if (confirm('Delete source? Existing leads stay.')) { await act(del, api('DELETE', '/api/sources/' + s.id), 'Deleted'); route(); } });
    return h('div', { class: 'card' },
      h('div', { class: 'row' }, h('b', null, s.name), h('span', { class: 'spacer' }), badge(s.type), s.enabled ? badge('enabled', 'ok') : badge('disabled'), statusBadge(s.last_status || 'never')),
      h('div', { class: 'small muted' }, `Last run: ${fmt(s.last_run_at)} · items: ${s.last_count ?? '—'} · next run: ${s.enabled ? fmt(s.next_run_at) || 'next tick' : 'not scheduled'}`),
      s.last_error ? h('div', { class: 'notice bad small' }, s.last_error) : null,
      s.notes ? h('p', { class: 'small muted' }, s.notes) : null,
      cfgEls,
      h('label', { class: 'check' }, enabled, 'Enabled (polled by the scheduler)'),
      h('label', { class: 'check' }, auto, 'Allow automatic mode for this source'),
      h('details', null, h('summary', { class: 'small' }, 'Form automation policy (advanced)'), h('p', { class: 'small muted' }, 'Only fill this in if the site explicitly permits automated submissions. Forms with CAPTCHA, login or a robots.txt block are always manual.'), policy),
      h('div', { class: 'row' }, save, test, del));
  }

  function settingsForm(title, section, current, fields, extraBody) {
    const els = {};
    const rows = fields.map(([key, label, type, opts]) => {
      const v = current[key];
      let el;
      if (type === 'bool') el = h('input', { type: 'checkbox', checked: !!v });
      else if (type === 'select') el = h('select', null, opts.map((o) => h('option', { value: o, selected: o === v ? true : null }, o)));
      else if (type === 'list') el = h('textarea', { value: (v || []).join('\n') });
      else if (type === 'text') el = h('textarea', { value: v || '' });
      else el = h('input', { type: type === 'number' ? 'number' : 'text', value: v === null || v === undefined ? '' : v, step: 'any' });
      els[key] = [el, type];
      return type === 'bool' ? h('label', { class: 'check' }, el, label) : [h('label', null, label), el];
    });
    const save = h('button', { class: 'btn primary' }, 'Save');
    save.addEventListener('click', async () => {
      const body = {};
      for (const [k, [el, type]] of Object.entries(els)) {
        body[k] = type === 'bool' ? el.checked : type === 'number' ? (el.value === '' ? null : Number(el.value)) : type === 'list' ? el.value.split('\n').map((x) => x.trim()).filter(Boolean) : el.value;
      }
      if (extraBody) { const extra = extraBody(body, current); if (extra === false) return; Object.assign(body, extra); }
      const r = await act(save, api('PUT', '/api/settings/' + section, body), 'Saved');
      if (section === 'automation') { state.automation = r.settings.automation; renderChrome(); }
    });
    return h('div', { class: 'card' }, h('h3', null, title), rows, h('div', { class: 'row' }, save));
  }

  screens.campaign = async () => {
    const { settings: s } = await api('GET', '/api/settings');
    state.automation = s.automation; renderChrome();
    const autoForm = settingsForm('Automation & safety', 'automation', { ...s.automation, auto_email: s.automation.auto_channels.email, auto_form: s.automation.auto_channels.form }, [
      ['global_pause', 'Global pause / kill switch (stops discovery, sends, replies, form submissions)', 'bool'],
      ['dry_run', 'Dry-run: record sends but never send anything', 'bool'],
      ['mode', 'Mode (review = you approve every message)', 'select', ['review', 'auto']],
      ['auto_email', 'Automatic mode may send emails', 'bool'],
      ['auto_form', 'Automatic mode may submit permitted forms', 'bool'],
      ['auto_reply', 'Automatic mode may send safe replies (questions only; never binding terms)', 'bool'],
    ], (body, cur) => {
      const extra = { auto_channels: { email: body.auto_email, form: body.auto_form } };
      delete body.auto_email; delete body.auto_form;
      if (cur.dry_run && !body.dry_run) { if (!confirm('Turn OFF dry-run? Approved messages will really be sent.')) return false; extra.confirm_live = true; }
      if (cur.mode !== 'auto' && body.mode === 'auto') { if (!confirm('Enable automatic mode? Messages from sources you allowed may be sent without your review, within the limits.')) return false; extra.confirm_auto = true; }
      return extra;
    });
    return [
      h('h1', null, 'Campaign & automation'),
      autoForm,
      settingsForm('Targeting', 'targeting', s.targeting, [
        ['keywords', 'Keywords (one per line; a listing must contain at least one)', 'list'],
        ['exclusions', 'Exclusions (listing is skipped if it contains any)', 'list'],
        ['geo_include', 'Locations to include (empty = any; "remote" always passes)', 'list'],
        ['geo_exclude', 'Locations to exclude', 'list'],
        ['min_budget_usd', 'Minimum budget in USD when a budget is stated (empty = none)', 'number'],
        ['max_age_days', 'Ignore listings older than (days)', 'number'],
        ['min_match_score', 'Minimum AI match score to qualify (0-100)', 'number'],
      ]),
      settingsForm('Limits', 'limits', s.limits, [
        ['daily_sends', 'Max sends per UTC day', 'number'], ['per_run_sends', 'Max sends per 15-minute run', 'number'],
        ['contact_cooldown_days', 'Do not pitch the same address again within (days)', 'number'],
        ['followup_after_days', 'Follow up after (days without reply)', 'number'], ['max_followups', 'Max follow-ups per lead (0 = none)', 'number'],
        ['send_retry_max', 'Max send attempts', 'number'], ['discovery_items_per_run', 'Items per source per run', 'number'], ['ai_items_per_run', 'Leads AI-qualified per run', 'number'],
      ]),
      settingsForm('Schedule (UTC)', 'schedule', s.schedule, [
        ['discovery_every_minutes', 'Poll each source every (minutes)', 'number'], ['followups_every_minutes', 'Check follow-ups every (minutes)', 'number'],
        ['send_window_start_utc', 'Send window start hour (UTC)', 'number'], ['send_window_end_utc', 'Send window end hour (UTC)', 'number'],
        ['daily_summary_utc_hour', 'Telegram daily summary hour (UTC)', 'number'],
      ]),
      h('p', { class: 'muted small' }, 'The Worker cron runs every 15 minutes (UTC) and processes small batches; these settings decide what each run does. IST = UTC + 5:30.'),
    ];
  };

  screens.integrations = async () => {
    const [d, { settings: s }] = await Promise.all([api('GET', '/api/integrations'), api('GET', '/api/settings')]);
    const secretRow = (sec, label, help) => {
      const inp = h('input', { type: 'password', placeholder: sec.configured ? 'Enter a new value to replace' : 'Paste value', autocomplete: 'off' });
      const save = h('button', { class: 'btn primary small' }, sec.configured ? 'Replace' : 'Save');
      save.addEventListener('click', async () => { if (!inp.value) return; await act(save, api('PUT', '/api/secrets/' + sec.name, { value: inp.value }), 'Saved (encrypted)'); inp.value = ''; route(); });
      const del = h('button', { class: 'btn danger small' }, 'Delete');
      del.addEventListener('click', async () => { if (confirm('Delete ' + label + '?')) { await act(del, api('DELETE', '/api/secrets/' + sec.name), 'Deleted'); route(); } });
      return h('div', { class: 'list-item' }, h('b', null, label), ' ', sec.configured ? badge(sec.masked, 'ok') : badge('not set'), sec.needs_reencrypt ? badge('old key: re-encrypt', 'warn') : null,
        sec.last_test_at ? h('div', { class: 'small muted' }, `Last test ${fmt(sec.last_test_at)}: ${sec.last_test_ok ? 'ok' : 'failed'} ${sec.last_test_msg || ''}`) : null,
        help ? h('div', { class: 'small muted' }, help) : null, h('div', { class: 'row' }, inp, save, sec.configured ? del : null));
    };
    const sec = (n) => d.secrets.find((x) => x.name === n) || { name: n, configured: false };
    const testBtn = (target, label) => { const b = h('button', { class: 'btn small' }, label); b.addEventListener('click', () => act(b, api('POST', '/api/integrations/test', { target }), (r) => (r.ok ? '✅ ' : '❌ ') + r.message).then(() => {})); return b; };
    const models = h('div', { class: 'small muted' });
    const modelsBtn = h('button', { class: 'btn small' }, 'List Groq models');
    modelsBtn.addEventListener('click', () => act(modelsBtn, api('GET', '/api/ai/models')).then((r) => { models.textContent = r.error ? r.error : r.groq.join(', '); }));
    const hook = h('button', { class: 'btn primary small' }, 'Register Telegram webhook + menu button');
    hook.addEventListener('click', () => act(hook, api('POST', '/api/telegram/register-webhook'), (r) => r.detail).then(route));
    const testTo = h('input', { type: 'email', placeholder: 'your own test address' });
    const testSend = h('button', { class: 'btn small' }, 'Send real test email');
    testSend.addEventListener('click', () => { if (!testTo.value) return; act(testSend, api('POST', '/api/email/test-send', { to: testTo.value }), (r) => r.message); });
    const reenc = h('button', { class: 'btn small' }, 'Re-encrypt all with current key');
    reenc.addEventListener('click', () => act(reenc, api('POST', '/api/secrets/reencrypt'), (r) => `Re-encrypted ${r.reencrypted}; failed: ${r.failed.join(', ') || 'none'}`).then(route));
    const wh = d.telegram.webhook || {};
    return [
      h('h1', null, 'Integrations'),
      h('h2', null, 'Health'),
      h('div', { class: 'card small' }, d.health.items.map((i) => h('div', { class: 'list-item' }, i.ok ? '✅ ' : i.optional ? '⚪ ' : '❌ ', h('b', null, i.name), ': ', i.detail))),
      h('h2', null, 'AI providers'),
      h('div', { class: 'card' }, secretRow(sec('groq_api_key'), 'Groq API key', 'From console.groq.com → API Keys.'), h('div', { class: 'row' }, testBtn('groq', 'Test Groq'), testBtn('workers_ai', 'Test Workers AI'), modelsBtn), models),
      settingsForm('AI settings', 'ai', s.ai, [
        ['primary', 'Primary provider', 'select', ['groq', 'workers_ai']], ['fallback', 'Fallback provider', 'select', ['workers_ai', 'groq', 'none']],
        ['groq_model', 'Groq model id', 'string'], ['workers_ai_model', 'Workers AI model id', 'string'],
        ['daily_budget_groq', 'Groq daily request budget', 'number'], ['daily_budget_workers_ai', 'Workers AI daily request budget', 'number'],
        ['max_output_tokens', 'Max output tokens', 'number'], ['temperature', 'Temperature', 'number'],
        ['extra_instructions', 'Extra style instructions (cannot override safety rules)', 'text'],
      ]),
      h('h2', null, 'Outbound email'),
      h('div', { class: 'card small' }, h('p', null, 'SMTP from Workers: ports 465 (implicit TLS) or 587 (STARTTLS) only; port 25 is blocked by Cloudflare. If your provider rejects Worker connections, use the Resend HTTP API instead.'),
        secretRow(sec('smtp_password'), 'SMTP password / app password'), secretRow(sec('resend_api_key'), 'Resend API key (HTTP alternative)'),
        h('div', { class: 'row' }, testBtn('email', 'Test connection (no email sent)'), testTo, testSend)),
      settingsForm('Email settings', 'email', s.email, [
        ['provider', 'Outbound provider', 'select', ['none', 'smtp', 'resend']], ['sender_name', 'Sender name', 'string'], ['sender_email', 'Sender email', 'string'],
        ['reply_to', 'Reply-To (used when inbound is not configured)', 'string'], ['smtp_host', 'SMTP host', 'string'], ['smtp_port', 'SMTP port (465 or 587)', 'number'],
        ['smtp_tls', 'TLS mode', 'select', ['implicit', 'starttls']], ['smtp_username', 'SMTP username', 'string'],
        ['inbound_mode', 'Inbound replies', 'select', ['none', 'cloudflare_email_routing']], ['inbound_address', 'Inbound address routed to this Worker (e.g. replies@yourdomain.com)', 'string'],
        ['forward_inbound_to', 'Also forward inbound to (verified Email Routing destination, optional)', 'string'], ['physical_address', 'Postal address line for footer (optional)', 'string'],
      ]),
      h('h2', null, 'Telegram'),
      h('div', { class: 'card small' },
        h('div', null, `Bot token: ${d.telegram.bot_token_set ? 'set' : 'missing'} · Owner ID: ${d.telegram.owner_id_set ? 'set' : 'missing'}`),
        h('div', null, 'Webhook: ' + (wh.url || 'not registered') + (wh.last_error_message ? ' · last error: ' + wh.last_error_message : '') + (wh.pending_update_count ? ' · pending: ' + wh.pending_update_count : '')),
        h('div', { class: 'row' }, hook, testBtn('telegram', 'Send test message'), testBtn('notify_email', 'Send test owner email'))),
      h('h2', null, 'Deployment secrets (set with wrangler, not here)'),
      h('div', { class: 'card small' }, Object.entries(d.worker_secrets).map(([k, v]) => h('div', null, (v ? '✅ ' : '❌ ') + k)),
        h('p', { class: 'muted' }, 'Owner email binding: ' + (d.owner_mail_binding ? 'configured' : 'not configured') + ' · NOTIFY_FROM: ' + (d.notify_from || 'not set') + ' · Cloudflare Access: ' + (d.access.configured ? d.access.team : 'not configured')),
        h('div', { class: 'row' }, reenc)),
    ];
  };

  screens.portfolio = async () => {
    const d = await api('GET', '/api/portfolio');
    const imp = h('button', { class: 'btn' }, '⟳ Import from ' + d.portfolio_url);
    imp.addEventListener('click', () => act(imp, api('POST', '/api/portfolio/import'), (r) => r.ok ? `Found ${r.found}, added ${r.added} (unverified)` : 'Import failed: ' + r.error).then(route));
    const rev = h('button', { class: 'btn' }, 'Mark reviewed');
    rev.addEventListener('click', () => act(rev, api('POST', '/api/portfolio/reviewed'), 'Marked reviewed').then(route));
    const li = d.meta.last_imported;
    const row = (kind, x, fields) => {
      const els = Object.fromEntries(fields.map((f) => [f, f === 'summary' || f === 'description' ? h('textarea', { value: x[f] || '' }) : h('input', { type: 'text', value: x[f] || '' })]));
      const ver = h('input', { type: 'checkbox', checked: x.verified === 1 });
      const save = h('button', { class: 'btn primary small' }, 'Save');
      save.addEventListener('click', () => act(save, api('PATCH', `/api/portfolio/${kind}/${x.id}`, { ...Object.fromEntries(Object.entries(els).map(([k, e]) => [k, e.value])), verified: ver.checked }), 'Saved').then(route));
      const del = h('button', { class: 'btn danger small' }, 'Delete');
      del.addEventListener('click', async () => { if (confirm('Delete?')) { await act(del, api('DELETE', `/api/portfolio/${kind}/${x.id}`), 'Deleted'); route(); } });
      return h('details', { class: 'card' }, h('summary', null, x.name, ' ', x.verified ? badge('verified', 'ok') : badge('unverified: not used in pitches', 'warn'), x.origin ? ' ' : null, x.origin ? badge(x.origin) : null),
        fields.map((f) => [h('label', null, f.replace('_', ' ')), els[f]]), h('label', { class: 'check' }, ver, 'Verified: this is accurate and may be used in pitches'), h('div', { class: 'row' }, save, del));
    };
    const newProj = h('button', { class: 'btn small' }, '+ Add project');
    newProj.addEventListener('click', async () => { const name = prompt('Project name'); if (name) { await act(newProj, api('POST', '/api/portfolio/projects', { name }), 'Added'); route(); } });
    const newSvc = h('button', { class: 'btn small' }, '+ Add service');
    newSvc.addEventListener('click', async () => { const name = prompt('Service name'); if (name) { await act(newSvc, api('POST', '/api/portfolio/services', { name }), 'Added'); route(); } });
    const { settings: s } = await api('GET', '/api/settings');
    return [
      h('h1', null, 'Portfolio & pitch'),
      h('div', { class: 'notice small' }, 'The AI may only use items marked verified. Seeded items came from your instructions and could not be checked against devsarun.io at build time, so review each one, fill in a summary and URL, and tick verified. Prices are starting points and negotiable; the AI never quotes them as final.'),
      h('div', { class: 'card small' }, `Last import: ${li ? fmt(li.at) + (li.ok ? ` · found ${li.found}, added ${li.added}` : ' · failed: ' + (li.errors || []).join('; ')) : 'never'} · Last reviewed: ${fmt(d.meta.last_reviewed_at)}`, h('div', { class: 'row' }, imp, rev)),
      h('h2', null, 'Services'), d.services.map((x) => row('services', x, ['name', 'description', 'starting_price', 'keywords'])), newSvc,
      h('h2', null, 'Projects'), d.projects.map((x) => row('projects', x, ['name', 'url', 'summary', 'tags'])), newProj,
      settingsForm('Pitch style & guardrails', 'pitch', s.pitch, [['tone', 'Tone', 'string'], ['signature', 'Signature', 'text'], ['max_words', 'Max words', 'number'], ['guardrails', 'Guardrails (shown to the AI; enforced checks also run in code)', 'list']]),
    ];
  };

  screens.audit = async () => {
    const [a, j] = await Promise.all([api('GET', '/api/audit?limit=200'), api('GET', '/api/jobs')]);
    const runBtns = ['discovery', 'qualify', 'send', 'followups', 'inbound_retry', 'maintenance'].map((job) => { const b = h('button', { class: 'btn small' }, 'Run ' + job); b.addEventListener('click', () => act(b, api('POST', '/api/jobs/run', { job }), (r) => job + ': ' + JSON.stringify(r.result).slice(0, 180)).then(route)); return b; });
    return [
      h('h1', null, 'Audit & diagnostics'),
      h('div', { class: 'card small' }, `Cron: ${j.cron} · last tick: ${j.last_tick ? fmt(j.last_tick.at) : 'never'}`, h('div', { class: 'row' }, runBtns), h('p', { class: 'muted' }, '"Run send" ignores the send window but still honours pause, dry-run, caps, suppression and approvals.')),
      h('h2', null, 'Job runs'),
      h('div', { class: 'card table-wrap small' }, h('table', null, h('tr', null, h('th', null, 'Job'), h('th', null, 'Started'), h('th', null, 'Status'), h('th', null, 'Detail')),
        j.runs.map((r) => h('tr', null, h('td', null, r.job), h('td', null, fmt(r.started_at)), h('td', null, statusBadge(r.status)), h('td', null, h('code', null, (r.detail || '').slice(0, 300))))))),
      h('h2', null, 'Send attempts'),
      h('div', { class: 'card table-wrap small' }, h('table', null, h('tr', null, h('th', null, 'To'), h('th', null, 'Status'), h('th', null, 'Attempts'), h('th', null, 'When'), h('th', null, 'Error')),
        j.sends.map((m) => h('tr', null, h('td', null, m.to_addr || m.channel), h('td', null, statusBadge(m.status)), h('td', null, String(m.attempts)), h('td', null, fmt(m.sent_at || m.created_at)), h('td', null, m.last_error || ''))))),
      h('h2', null, 'Audit log'),
      h('div', { class: 'card small' }, a.audit.map((x) => h('div', { class: 'list-item' }, h('span', { class: 'muted' }, fmt(x.at) + ' · ' + x.actor + ' · '), h('b', null, x.action), x.entity_id ? ' ' + x.entity_id : '', h('div', null, h('code', null, x.detail))))),
    ];
  };

  screens.data = async () => {
    const [sup, { settings: s }] = await Promise.all([api('GET', '/api/suppression'), api('GET', '/api/settings')]);
    const addr = h('input', { type: 'text', placeholder: 'email@example.com or @domain.com' });
    const add = h('button', { class: 'btn small' }, 'Add to suppression list');
    add.addEventListener('click', () => act(add, api('POST', '/api/suppression', { address: addr.value }), 'Added').then(route));
    const exp = (type) => h('a', { class: 'btn small', href: '#', onclick: async (e) => {
      e.preventDefault();
      const headers = token ? { Authorization: 'Bearer ' + token } : { 'X-Requested-With': 'fl-dashboard' };
      const res = await fetch('/api/export?type=' + type, { headers, credentials: 'same-origin' });
      if (!res.ok) { toast('Export failed'); return; }
      const blob = await res.blob();
      const a = h('a', { href: URL.createObjectURL(blob), download: `freelance-leads-${type}.json` });
      document.body.append(a); a.click(); a.remove();
    } }, 'Export ' + type);
    const delAll = h('button', { class: 'btn danger' }, 'Delete all leads & messages');
    delAll.addEventListener('click', async () => {
      const c = prompt('This permanently deletes all leads, drafts, messages and handoffs (suppression list is kept). Type DELETE ALL LEADS to confirm.');
      if (c === 'DELETE ALL LEADS') { await act(delAll, api('POST', '/api/data/delete-all', { confirm: c, keep_suppression: true }), 'Deleted'); route(); }
    });
    return [
      h('h1', null, 'Data controls'),
      h('div', { class: 'card' }, h('h3', null, 'Export'), h('div', { class: 'row' }, exp('leads'), exp('messages'), exp('all'))),
      settingsForm('Retention', 'retention', s.retention, [['rejected_lead_days', 'Delete rejected leads after (days)', 'number'], ['message_days', 'Delete messages after (days)', 'number'], ['audit_days', 'Delete audit entries after (days)', 'number']]),
      h('div', { class: 'card' }, h('h3', null, 'Suppression list'), h('p', { class: 'muted small' }, 'Addresses and domains here are never contacted. Opt-outs and hard bounces are added automatically.'),
        h('div', { class: 'row' }, addr, add),
        sup.suppression.map((x) => { const b = h('button', { class: 'btn small danger' }, 'Remove'); b.addEventListener('click', async () => { if (confirm('Remove ' + x.address + '? Only do this if they asked to be contacted again.')) { await act(b, api('DELETE', '/api/suppression?address=' + encodeURIComponent(x.address)), 'Removed'); route(); } }); return h('div', { class: 'list-item small row' }, h('b', null, x.address), h('span', { class: 'muted' }, x.reason + ' · ' + fmt(x.created_at)), h('span', { class: 'spacer' }), b); })),
      h('div', { class: 'card' }, h('h3', null, 'Delete data'), h('p', { class: 'muted small' }, 'Delete a single lead from its detail page. This removes everything at once.'), delAll),
    ];
  };

  // ---------- router ----------
  async function route() {
    const hash = location.hash.replace(/^#\/?/, '') || 'overview';
    const [path] = hash.split('?');
    const [name, id] = path.split('/');
    const fn = screens[name] || screens.overview;
    for (const a of document.querySelectorAll('#nav a')) a.classList.toggle('active', a.getAttribute('href') === '#/' + name);
    document.getElementById('nav').classList.remove('open');
    view.replaceChildren(h('p', { class: 'muted' }, 'Loading…'));
    try {
      const content = await fn(id);
      view.replaceChildren(...[content].flat(5).filter(Boolean));
      if (!state.automation) api('GET', '/api/settings').then((r) => { state.automation = r.settings.automation; renderChrome(); }).catch(() => {});
    } catch (e) {
      view.replaceChildren(h('div', { class: 'notice bad' }, 'Error: ' + e.message));
    }
  }
  window.addEventListener('hashchange', route);

  (async function start() {
    try {
      if (IS_MINIAPP && !token) await miniAppLogin();
      await route();
    } catch (e) {
      view.replaceChildren(h('div', { class: 'notice bad' }, e.message));
    }
  })();
})();
