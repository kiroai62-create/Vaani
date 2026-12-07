import type { Env } from '../env.ts';
import { keyFingerprint, maskSecret, seal, unseal } from './crypto.ts';
import { HttpError } from './http.ts';
import { nowIso } from './util.ts';

// Credentials that can be managed from the dashboard. Anything that is needed
// to authenticate the owner (bot token, encryption key) must be a Worker
// secret instead, otherwise a lost key would lock you out.
export const MANAGED_SECRETS = ['groq_api_key', 'smtp_password', 'resend_api_key', 'brave_search_api_key'] as const;
export type SecretName = (typeof MANAGED_SECRETS)[number];

export function isManagedSecret(n: string): n is SecretName {
  return (MANAGED_SECRETS as readonly string[]).includes(n);
}

function requireKey(env: Env): string {
  if (!env.SECRETS_ENCRYPTION_KEY) {
    throw new HttpError(503, 'SECRETS_ENCRYPTION_KEY is not configured. Run `wrangler secret put SECRETS_ENCRYPTION_KEY`.');
  }
  return env.SECRETS_ENCRYPTION_KEY;
}

export async function putSecret(env: Env, name: SecretName, value: string): Promise<string> {
  if (!value || value.length > 4096) throw new HttpError(400, 'Secret value is empty or too long');
  const sealed = await seal(requireKey(env), value, name);
  const masked = maskSecret(value);
  await env.DB.prepare(
    `INSERT INTO secrets (name, ciphertext, iv, key_version, masked, updated_at) VALUES (?,?,?,?,?,?)
     ON CONFLICT(name) DO UPDATE SET ciphertext=excluded.ciphertext, iv=excluded.iv, key_version=excluded.key_version,
       masked=excluded.masked, updated_at=excluded.updated_at, last_test_at=NULL, last_test_ok=NULL, last_test_msg=NULL`,
  )
    .bind(name, sealed.ciphertext, sealed.iv, sealed.keyVersion, masked, nowIso())
    .run();
  return masked;
}

/** Server-side only. Never pass the return value to a Response. */
export async function getSecret(env: Env, name: SecretName): Promise<string | null> {
  const row = await env.DB.prepare('SELECT ciphertext, iv, key_version FROM secrets WHERE name = ?')
    .bind(name)
    .first<{ ciphertext: string; iv: string; key_version: string }>();
  if (!row) return null;
  const key = requireKey(env);
  const sealed = { ciphertext: row.ciphertext, iv: row.iv, keyVersion: row.key_version };
  const currentFp = await keyFingerprint(key);
  if (row.key_version === currentFp) return unseal(key, sealed, name);
  if (env.SECRETS_ENCRYPTION_KEY_PREVIOUS && row.key_version === (await keyFingerprint(env.SECRETS_ENCRYPTION_KEY_PREVIOUS))) {
    return unseal(env.SECRETS_ENCRYPTION_KEY_PREVIOUS, sealed, name);
  }
  throw new Error(`Secret ${name} was encrypted with an unknown key. Re-enter it in Integrations.`);
}

export async function deleteSecret(env: Env, name: SecretName): Promise<void> {
  await env.DB.prepare('DELETE FROM secrets WHERE name = ?').bind(name).run();
}

export async function recordSecretTest(env: Env, name: SecretName, ok: boolean, msg: string): Promise<void> {
  await env.DB.prepare('UPDATE secrets SET last_test_at=?, last_test_ok=?, last_test_msg=? WHERE name=?')
    .bind(nowIso(), ok ? 1 : 0, msg.slice(0, 300), name)
    .run();
}

export async function listSecretsMasked(env: Env) {
  const { results } = await env.DB.prepare(
    'SELECT name, masked, key_version, updated_at, last_test_at, last_test_ok, last_test_msg FROM secrets',
  ).all<Record<string, unknown>>();
  const byName = new Map(results.map((r) => [r.name as string, r]));
  const currentFp = env.SECRETS_ENCRYPTION_KEY ? await keyFingerprint(env.SECRETS_ENCRYPTION_KEY) : null;
  return MANAGED_SECRETS.map((n) => {
    const r = byName.get(n);
    return r
      ? { name: n, configured: true, masked: r.masked, updated_at: r.updated_at, last_test_at: r.last_test_at, last_test_ok: r.last_test_ok === null ? null : r.last_test_ok === 1, last_test_msg: r.last_test_msg, needs_reencrypt: currentFp !== null && r.key_version !== currentFp }
      : { name: n, configured: false };
  });
}

/** Re-encrypt every secret with the current key (used after key rotation). */
export async function reencryptAll(env: Env): Promise<{ reencrypted: number; failed: string[] }> {
  let reencrypted = 0;
  const failed: string[] = [];
  for (const n of MANAGED_SECRETS) {
    try {
      const v = await getSecret(env, n);
      if (v !== null) {
        await putSecret(env, n, v);
        reencrypted++;
      }
    } catch {
      failed.push(n);
    }
  }
  return { reencrypted, failed };
}
