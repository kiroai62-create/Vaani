import type { Actor, Env } from '../env.ts';
import { nowIso } from './util.ts';

const SENSITIVE_KEYS = /pass|secret|token|key|authorization|cookie|initdata/i;

/** Remove anything that looks like a credential before writing to the audit log. */
export function scrub(detail: unknown, depth = 0): unknown {
  if (depth > 4) return '[depth]';
  if (Array.isArray(detail)) return detail.slice(0, 50).map((d) => scrub(d, depth + 1));
  if (detail && typeof detail === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(detail as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEYS.test(k) ? '[redacted]' : scrub(v, depth + 1);
    }
    return out;
  }
  if (typeof detail === 'string') {
    return detail
      .replace(/\b(gsk|re|sk|xox[bp])_[A-Za-z0-9_-]{8,}/g, '[redacted]')
      .replace(/\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g, '[redacted-bot-token]')
      .slice(0, 4000);
  }
  return detail;
}

export async function audit(
  env: Env,
  actor: Actor,
  action: string,
  entityType: string | null,
  entityId: string | null,
  detail: Record<string, unknown> = {},
): Promise<void> {
  await env.DB.prepare('INSERT INTO audit_log (at, actor, action, entity_type, entity_id, detail) VALUES (?,?,?,?,?,?)')
    .bind(nowIso(), actor, action, entityType, entityId, JSON.stringify(scrub(detail)))
    .run();
}
