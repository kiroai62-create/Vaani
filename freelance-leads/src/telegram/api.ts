import type { Env } from '../env.ts';
import { withTimeout } from '../lib/util.ts';

export interface InlineButton {
  text: string;
  callback_data?: string;
  url?: string;
  web_app?: { url: string };
}

export async function tg(env: Env, method: string, payload: Record<string, unknown>): Promise<{ ok: boolean; result?: unknown; description?: string }> {
  if (!env.TELEGRAM_BOT_TOKEN) return { ok: false, description: 'TELEGRAM_BOT_TOKEN not configured' };
  const f = env.__fetch ?? fetch;
  try {
    const res = await withTimeout(
      f(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
      10_000,
      'Telegram API',
    );
    const data = (await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }))) as { ok: boolean; result?: unknown; description?: string };
    return data;
  } catch (e) {
    return { ok: false, description: (e as Error).message };
  }
}

/** Send to the owner only. Text is HTML-escaped by the caller where needed. */
export async function notifyOwner(env: Env, text: string, buttons?: InlineButton[][]): Promise<{ ok: boolean; description?: string }> {
  if (!/^\d+$/.test(env.TELEGRAM_OWNER_ID || '')) return { ok: false, description: 'TELEGRAM_OWNER_ID not configured' };
  return tg(env, 'sendMessage', {
    chat_id: env.TELEGRAM_OWNER_ID,
    text: text.slice(0, 4000),
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
    ...(buttons ? { reply_markup: { inline_keyboard: buttons } } : {}),
  });
}
