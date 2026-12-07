import { hmacSha256, timingSafeEqual, toHex } from '../lib/crypto.ts';

export interface InitDataResult {
  ok: boolean;
  reason?: string;
  userId?: string;
  authDate?: number;
}

/**
 * Validate Telegram Mini App initData server-side.
 * secret_key = HMAC_SHA256(key="WebAppData", msg=bot_token)
 * hash       = hex(HMAC_SHA256(key=secret_key, msg=data_check_string))
 * data_check_string = all fields except `hash`, sorted by key, "key=value" joined by "\n".
 */
export async function validateInitData(
  initData: string,
  botToken: string,
  ownerId: string,
  opts: { maxAgeSec?: number; nowSec?: number } = {},
): Promise<InitDataResult> {
  if (!initData || initData.length > 8192) return { ok: false, reason: 'missing or oversized initData' };
  if (!botToken) return { ok: false, reason: 'bot token not configured' };
  if (!/^\d{3,20}$/.test(ownerId)) return { ok: false, reason: 'TELEGRAM_OWNER_ID not configured' };

  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return { ok: false, reason: 'missing hash' };

  const pairs: string[] = [];
  for (const [k, v] of params) if (k !== 'hash') pairs.push(`${k}=${v}`);
  pairs.sort();
  const dataCheckString = pairs.join('\n');

  const secretKey = await hmacSha256('WebAppData', botToken);
  const expected = toHex(await hmacSha256(secretKey, dataCheckString));
  if (!timingSafeEqual(expected, hash)) return { ok: false, reason: 'bad signature' };

  const authDate = Number(params.get('auth_date'));
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const maxAge = opts.maxAgeSec ?? 3600;
  if (!Number.isFinite(authDate) || authDate <= 0) return { ok: false, reason: 'missing auth_date' };
  if (nowSec - authDate > maxAge) return { ok: false, reason: 'initData expired' };
  if (authDate - nowSec > 60) return { ok: false, reason: 'auth_date in the future' };

  let userId: string | undefined;
  try {
    const user = JSON.parse(params.get('user') || '{}');
    userId = user && user.id !== undefined ? String(user.id) : undefined;
  } catch {
    return { ok: false, reason: 'invalid user field' };
  }
  if (!userId) return { ok: false, reason: 'no user' };
  if (userId !== ownerId) return { ok: false, reason: 'not the owner', userId };
  return { ok: true, userId, authDate };
}

/** Webhook requests must carry the secret we registered with setWebhook. */
export function validateWebhookSecret(header: string | null, expected: string | undefined): boolean {
  if (!expected || expected.length < 16 || !header) return false;
  return timingSafeEqual(header, expected);
}
