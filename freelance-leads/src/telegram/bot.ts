import type { Env } from '../env.ts';
import { issueLoginToken } from '../auth/session.ts';
import { dailySummaryText } from '../jobs/scheduler.ts';
import { audit } from '../lib/audit.ts';
import { HttpError } from '../lib/http.ts';
import { getSettings, saveSection } from '../lib/settings.ts';
import { escapeHtml, nowIso, truncate } from '../lib/util.ts';
import { getDraft } from '../outreach/drafts.ts';
import { approveDraft, rejectDraft } from '../outreach/sender.ts';
import { healthReport } from '../api/health.ts';
import { tg, type InlineButton } from './api.ts';

interface TgUser {
  id: number;
}
interface TgUpdate {
  update_id: number;
  message?: { message_id: number; from?: TgUser; chat: { id: number; type: string }; text?: string };
  callback_query?: { id: string; from: TgUser; data?: string; message?: { message_id: number; chat: { id: number } } };
}

export const BOT_COMMANDS = [
  { command: 'dashboard', description: 'Open the dashboard (Mini App)' },
  { command: 'summary', description: 'Daily summary' },
  { command: 'leads', description: 'Recent leads' },
  { command: 'interested', description: 'Interested leads and handoffs' },
  { command: 'drafts', description: 'Drafts waiting for approval' },
  { command: 'pause', description: 'Pause all automation' },
  { command: 'resume', description: 'Resume automation' },
  { command: 'health', description: 'System and integration health' },
  { command: 'login', description: 'One-time browser login link' },
];

async function firstSeen(env: Env, key: string): Promise<boolean> {
  const r = await env.DB.prepare('INSERT INTO telegram_seen (key, seen_at) VALUES (?,?) ON CONFLICT(key) DO NOTHING').bind(key, nowIso()).run();
  return (r.meta.changes ?? 0) === 1;
}

function isOwner(env: Env, u?: TgUser): boolean {
  return !!u && /^\d+$/.test(env.TELEGRAM_OWNER_ID) && String(u.id) === env.TELEGRAM_OWNER_ID;
}

async function reply(env: Env, chatId: number, text: string, buttons?: InlineButton[][]) {
  return tg(env, 'sendMessage', {
    chat_id: chatId,
    text: text.slice(0, 4000),
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
    ...(buttons && buttons.length ? { reply_markup: { inline_keyboard: buttons } } : {}),
  });
}

export async function handleUpdate(env: Env, update: TgUpdate, baseUrl: string): Promise<void> {
  if (typeof update.update_id !== 'number' || !(await firstSeen(env, `u:${update.update_id}`))) return;

  if (update.callback_query) {
    const cq = update.callback_query;
    if (!isOwner(env, cq.from)) {
      await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'Not allowed' });
      return;
    }
    if (!(await firstSeen(env, `cb:${cq.id}`))) return;
    const chatId = cq.message?.chat.id ?? Number(env.TELEGRAM_OWNER_ID);
    const answer = (text: string) => tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: text.slice(0, 190) });
    try {
      await handleCallback(env, cq.data ?? '', chatId, answer);
    } catch (e) {
      const msg = e instanceof HttpError ? e.publicMessage : 'Action failed; see dashboard diagnostics';
      await answer(msg);
      await reply(env, chatId, `⚠️ ${escapeHtml(msg)}`);
    }
    return;
  }

  const m = update.message;
  if (!m || !m.text) return;
  if (!isOwner(env, m.from) || m.chat.type !== 'private') {
    if (m.chat.type === 'private') await reply(env, m.chat.id, 'This is a private bot.');
    return;
  }
  const cmd = m.text.trim().split(/\s+/)[0].replace(/@.*$/, '').toLowerCase();
  await audit(env, 'telegram', 'telegram.command', null, null, { cmd });
  const s = await getSettings(env);
  switch (cmd) {
    case '/start':
    case '/help':
    case '/dashboard':
      await reply(env, m.chat.id, 'Open your lead dashboard:', [[{ text: '📋 Open dashboard', web_app: { url: `${baseUrl}/tg/` } }]]);
      if (cmd !== '/dashboard') await reply(env, m.chat.id, BOT_COMMANDS.map((c) => `/${c.command} — ${c.description}`).join('\n'));
      return;
    case '/login': {
      const token = await issueLoginToken(env);
      await reply(env, m.chat.id, `One-time browser login link (valid 10 minutes, single use). Do not forward it.\n${baseUrl}/auth/link?t=${token}`);
      await audit(env, 'telegram', 'auth.login_link_issued', null, null, {});
      return;
    }
    case '/summary':
      await reply(env, m.chat.id, await dailySummaryText(env));
      return;
    case '/leads': {
      const { results } = await env.DB.prepare('SELECT id, title, status, match_score FROM leads ORDER BY discovered_at DESC LIMIT 8').all<{ id: string; title: string; status: string; match_score: number | null }>();
      await reply(env, m.chat.id, results.length ? results.map((l) => `• ${escapeHtml(truncate(l.title, 70))} — ${l.status}${l.match_score !== null ? ` (${l.match_score})` : ''}`).join('\n') : 'No leads yet.');
      return;
    }
    case '/interested': {
      const { results } = await env.DB.prepare("SELECT id, title, status, contact_email FROM leads WHERE status IN ('interested','handoff') ORDER BY updated_at DESC LIMIT 8").all<{ id: string; title: string; status: string; contact_email: string | null }>();
      await reply(
        env,
        m.chat.id,
        results.length ? results.map((l) => `• ${escapeHtml(truncate(l.title, 70))} — ${l.status === 'handoff' ? 'Ready for human discussion' : 'interested'}${l.contact_email ? ` · ${escapeHtml(l.contact_email)}` : ''}`).join('\n') : 'No interested leads right now.',
        results.slice(0, 4).map((l) => [{ text: truncate(l.title, 40), url: `${baseUrl}/#/leads/${l.id}` }]),
      );
      return;
    }
    case '/drafts': {
      const { results } = await env.DB.prepare("SELECT d.id, d.channel, d.subject, l.title FROM drafts d JOIN leads l ON l.id=d.lead_id WHERE d.status='draft' ORDER BY d.created_at DESC LIMIT 5").all<{ id: string; channel: string; subject: string; title: string }>();
      if (!results.length) {
        await reply(env, m.chat.id, 'No drafts waiting.');
        return;
      }
      for (const d of results) {
        await reply(env, m.chat.id, `📝 <b>${escapeHtml(truncate(d.title, 90))}</b>\n${escapeHtml(d.subject ?? '')} · ${d.channel}`, d.channel === 'manual' ? [[{ text: 'Open dashboard', url: `${baseUrl}/#/drafts` }]] : [[{ text: '👀 Preview / approve', callback_data: `pv:${d.id}` }, { text: '❌ Reject', callback_data: `rj:${d.id}` }]]);
      }
      return;
    }
    case '/pause':
      s.automation.global_pause = true;
      await saveSection(env, 'automation', s.automation);
      await audit(env, 'telegram', 'automation.paused', null, null, {});
      await reply(env, m.chat.id, '⏸ Automation paused. No discovery, sends, replies or form submissions will run.');
      return;
    case '/resume':
      await reply(env, m.chat.id, `Resume automation? Current mode: ${s.automation.mode}${s.automation.dry_run ? ' · dry-run' : ' · LIVE sending'}.`, [[{ text: '▶️ Yes, resume', callback_data: 'rs:yes' }, { text: 'Cancel', callback_data: 'rs:no' }]]);
      return;
    case '/health': {
      const h = await healthReport(env, s);
      await reply(env, m.chat.id, h.items.map((i) => `${i.ok ? '✅' : i.optional ? '⚪' : '❌'} ${escapeHtml(i.name)}: ${escapeHtml(i.detail)}`).join('\n'));
      return;
    }
    default:
      await reply(env, m.chat.id, 'Unknown command. Try /help.');
  }
}

async function handleCallback(env: Env, data: string, chatId: number, answer: (t: string) => Promise<unknown>) {
  const [kind, arg] = data.split(':');
  const s = await getSettings(env);
  if (kind === 'pv' || kind === 'ap') {
    const d = await getDraft(env, arg);
    if (d.status !== 'draft') {
      await answer(`Draft is already ${d.status}`);
      return;
    }
    await answer('Preview below');
    const notes = JSON.parse(d.guardrail_notes || '[]') as string[];
    await reply(
      env,
      chatId,
      `<b>To:</b> ${escapeHtml(d.to_address ?? '(none)')} · ${d.channel}\n<b>Subject:</b> ${escapeHtml(d.subject ?? '')}\n\n${escapeHtml(truncate(d.body, 3000))}${notes.length ? `\n\n⚠️ ${escapeHtml(notes.join('; '))}` : ''}\n\n${s.automation.dry_run ? 'Dry-run is ON: approving will not actually send.' : '⚠️ LIVE: approving will send this message.'}`,
      [[{ text: '✅ Confirm send', callback_data: `cf:${d.id}` }, { text: '❌ Reject', callback_data: `rj:${d.id}` }]],
    );
    return;
  }
  if (kind === 'cf') {
    const r = await approveDraft(env, s, arg, 'telegram', 'owner');
    await answer(r.message);
    await reply(env, chatId, r.queued ? `✅ ${escapeHtml(r.message)}` : `ℹ️ ${escapeHtml(r.message)}`);
    return;
  }
  if (kind === 'rj') {
    const ok = await rejectDraft(env, arg, 'telegram', 'rejected from Telegram');
    await answer(ok ? 'Rejected' : 'Already processed');
    return;
  }
  if (kind === 'rs') {
    if (arg !== 'yes') {
      await answer('Cancelled');
      return;
    }
    s.automation.global_pause = false;
    await saveSection(env, 'automation', s.automation);
    await audit(env, 'telegram', 'automation.resumed', null, null, {});
    await answer('Resumed');
    await reply(env, chatId, '▶️ Automation resumed.');
    return;
  }
  await answer('Unknown action');
}

export async function registerWebhook(env: Env, baseUrl: string): Promise<{ ok: boolean; detail: string }> {
  if (!env.TELEGRAM_WEBHOOK_SECRET || !/^[A-Za-z0-9_-]{16,256}$/.test(env.TELEGRAM_WEBHOOK_SECRET)) {
    return { ok: false, detail: 'TELEGRAM_WEBHOOK_SECRET must be 16-256 chars of A-Z a-z 0-9 _ -' };
  }
  const r1 = await tg(env, 'setWebhook', {
    url: `${baseUrl}/telegram/webhook`,
    secret_token: env.TELEGRAM_WEBHOOK_SECRET,
    allowed_updates: ['message', 'callback_query'],
    drop_pending_updates: true,
    max_connections: 5,
  });
  if (!r1.ok) return { ok: false, detail: `setWebhook: ${r1.description}` };
  const r2 = await tg(env, 'setMyCommands', { commands: BOT_COMMANDS });
  const r3 = await tg(env, 'setChatMenuButton', { chat_id: Number(env.TELEGRAM_OWNER_ID), menu_button: { type: 'web_app', text: 'Dashboard', web_app: { url: `${baseUrl}/tg/` } } });
  return { ok: true, detail: `webhook set; commands: ${r2.ok ? 'ok' : r2.description}; menu button: ${r3.ok ? 'ok' : r3.description}` };
}
