import type { Env } from '../env.ts';
import { getSecret } from '../lib/secrets.ts';
import { getState, setState, type Settings } from '../lib/settings.ts';
import { nowIso, sleep, utcDay, withTimeout } from '../lib/util.ts';

export type ProviderName = 'groq' | 'workers_ai';

export class AiUnavailable extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'AiUnavailable';
  }
}

export interface AiRequest {
  system: string;
  user: string;
  maxTokens?: number;
  temperature?: number;
}

export interface AiResponse {
  text: string;
  provider: ProviderName;
  model: string;
  tokensIn: number;
  tokensOut: number;
}

interface ProviderError extends Error {
  status?: number;
  retryAfterSec?: number;
  quota?: boolean;
}

function perr(msg: string, status?: number, retryAfterSec?: number, quota = false): ProviderError {
  const e = new Error(msg) as ProviderError;
  e.status = status;
  e.retryAfterSec = retryAfterSec;
  e.quota = quota;
  return e;
}

export async function usageToday(env: Env, provider: ProviderName) {
  return (
    (await env.DB.prepare('SELECT requests, tokens_in, tokens_out, errors, last_error FROM ai_usage WHERE day=? AND provider=?')
      .bind(utcDay(), provider)
      .first<{ requests: number; tokens_in: number; tokens_out: number; errors: number; last_error: string | null }>()) ?? {
      requests: 0,
      tokens_in: 0,
      tokens_out: 0,
      errors: 0,
      last_error: null,
    }
  );
}

async function recordUsage(env: Env, provider: ProviderName, tin: number, tout: number, error: string | null) {
  await env.DB.prepare(
    `INSERT INTO ai_usage (day, provider, requests, tokens_in, tokens_out, errors, last_error) VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(day, provider) DO UPDATE SET requests=requests+excluded.requests, tokens_in=tokens_in+excluded.tokens_in,
       tokens_out=tokens_out+excluded.tokens_out, errors=errors+excluded.errors,
       last_error=COALESCE(excluded.last_error, ai_usage.last_error)`,
  )
    .bind(utcDay(), provider, 1, tin, tout, error ? 1 : 0, error ? error.slice(0, 300) : null)
    .run();
}

export async function providerPausedUntil(env: Env, p: ProviderName): Promise<string | null> {
  const until = await getState<string | null>(env, `ai_paused_until:${p}`, null);
  return until && until > nowIso() ? until : null;
}

async function callGroq(env: Env, s: Settings, req: AiRequest): Promise<AiResponse> {
  const key = await getSecret(env, 'groq_api_key');
  if (!key) throw perr('Groq API key not configured');
  const f = env.__fetch ?? fetch;
  const res = await withTimeout(
    f('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: s.ai.groq_model,
        messages: [
          { role: 'system', content: req.system },
          { role: 'user', content: req.user },
        ],
        temperature: req.temperature ?? s.ai.temperature,
        max_completion_tokens: req.maxTokens ?? s.ai.max_output_tokens,
      }),
    }),
    25_000,
    'Groq request',
  );
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const ra = Number(res.headers.get('retry-after') || '0');
    // Groq error bodies never contain our key, but trim anyway.
    const msg = `Groq HTTP ${res.status}: ${body.slice(0, 200)}`;
    const quota = res.status === 429 && /per day|daily|TPD|RPD/i.test(body);
    throw perr(msg, res.status, ra || undefined, quota);
  }
  const data = (await res.json()) as {
    choices?: { message?: { content?: string } }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  return {
    text: data.choices?.[0]?.message?.content ?? '',
    provider: 'groq',
    model: s.ai.groq_model,
    tokensIn: data.usage?.prompt_tokens ?? 0,
    tokensOut: data.usage?.completion_tokens ?? 0,
  };
}

async function callWorkersAi(env: Env, s: Settings, req: AiRequest): Promise<AiResponse> {
  if (!env.AI) throw perr('Workers AI binding (AI) is not configured');
  let out: unknown;
  try {
    out = await withTimeout(
      env.AI.run(s.ai.workers_ai_model, {
        messages: [
          { role: 'system', content: req.system },
          { role: 'user', content: req.user },
        ],
        max_tokens: req.maxTokens ?? s.ai.max_output_tokens,
        temperature: req.temperature ?? s.ai.temperature,
      }),
      25_000,
      'Workers AI request',
    );
  } catch (e) {
    const msg = String((e as Error).message || e);
    // 4006 = daily free allocation exhausted (Workers Free plan).
    const quota = /4006|neurons|daily free allocation|account limited/i.test(msg);
    throw perr(`Workers AI: ${msg.slice(0, 200)}`, quota ? 429 : 500, undefined, quota);
  }
  const o = out as { response?: unknown; usage?: { prompt_tokens?: number; completion_tokens?: number } };
  const text = typeof o?.response === 'string' ? o.response : o?.response ? JSON.stringify(o.response) : '';
  return {
    text,
    provider: 'workers_ai',
    model: s.ai.workers_ai_model,
    tokensIn: o?.usage?.prompt_tokens ?? 0,
    tokensOut: o?.usage?.completion_tokens ?? 0,
  };
}

async function tryProvider(env: Env, s: Settings, p: ProviderName, req: AiRequest): Promise<AiResponse> {
  const paused = await providerPausedUntil(env, p);
  if (paused) throw perr(`${p} paused until ${paused} (quota)`, 429, undefined, true);
  const budget = p === 'groq' ? s.ai.daily_budget_groq : s.ai.daily_budget_workers_ai;
  const used = await usageToday(env, p);
  if (used.requests >= budget) throw perr(`${p} daily budget of ${budget} requests reached`, 429, undefined, true);

  const maxAttempts = 3;
  let lastErr: ProviderError | null = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const r = p === 'groq' ? await callGroq(env, s, req) : await callWorkersAi(env, s, req);
      await recordUsage(env, p, r.tokensIn, r.tokensOut, null);
      return r;
    } catch (e) {
      lastErr = e as ProviderError;
      await recordUsage(env, p, 0, 0, lastErr.message);
      if (lastErr.quota) {
        // Pause this provider until next UTC midnight.
        const d = new Date();
        d.setUTCHours(24, 0, 0, 0);
        await setState(env, `ai_paused_until:${p}`, d.toISOString());
        throw lastErr;
      }
      const retryable = lastErr.status === 429 || (lastErr.status !== undefined && lastErr.status >= 500) || /timed out/.test(lastErr.message);
      if (!retryable || attempt === maxAttempts) throw lastErr;
      const wait = Math.min(lastErr.retryAfterSec ? lastErr.retryAfterSec * 1000 : 500 * 2 ** attempt, 5000);
      await sleep(wait);
    }
  }
  throw lastErr ?? perr('unknown AI error');
}

/** Call the primary provider, then the fallback. Throws AiUnavailable if neither works. */
export async function callAi(env: Env, s: Settings, req: AiRequest): Promise<AiResponse> {
  const order: ProviderName[] = [s.ai.primary];
  if (s.ai.fallback !== 'none' && s.ai.fallback !== s.ai.primary) order.push(s.ai.fallback);
  const errors: string[] = [];
  for (const p of order) {
    try {
      return await tryProvider(env, s, p, req);
    } catch (e) {
      errors.push((e as Error).message);
    }
  }
  throw new AiUnavailable(errors.join(' | '));
}

export async function testProvider(env: Env, s: Settings, p: ProviderName): Promise<{ ok: boolean; message: string }> {
  try {
    const r = await tryProvider(env, s, p, { system: 'Reply with the JSON {"ok":true} only.', user: 'ping', maxTokens: 20 });
    return { ok: true, message: `${r.model} responded (${r.tokensIn}+${r.tokensOut} tokens)` };
  } catch (e) {
    return { ok: false, message: (e as Error).message.slice(0, 300) };
  }
}

export async function listGroqModels(env: Env): Promise<string[]> {
  const key = await getSecret(env, 'groq_api_key');
  if (!key) throw new Error('Groq API key not configured');
  const f = env.__fetch ?? fetch;
  const res = await f('https://api.groq.com/openai/v1/models', { headers: { Authorization: `Bearer ${key}` } });
  if (!res.ok) throw new Error(`Groq HTTP ${res.status}`);
  const data = (await res.json()) as { data?: { id: string; active?: boolean }[] };
  return (data.data ?? []).filter((m) => m.active !== false).map((m) => m.id).sort();
}
