import { HttpError } from './http.ts';

export function str(v: unknown, field: string, opts: { max?: number; min?: number; optional?: boolean } = {}): string {
  const max = opts.max ?? 5000;
  if (v === undefined || v === null || v === '') {
    if (opts.optional) return '';
    throw new HttpError(400, `${field} is required`);
  }
  if (typeof v !== 'string') throw new HttpError(400, `${field} must be a string`);
  const s = v.trim();
  if (s.length > max) throw new HttpError(400, `${field} is too long (max ${max})`);
  if (opts.min && s.length < opts.min) throw new HttpError(400, `${field} is too short`);
  return s;
}

export function int(v: unknown, field: string, min: number, max: number, fallback?: number): number {
  if ((v === undefined || v === null || v === '') && fallback !== undefined) return fallback;
  const n = typeof v === 'string' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) {
    throw new HttpError(400, `${field} must be an integer between ${min} and ${max}`);
  }
  return n;
}

export function bool(v: unknown, field: string, fallback?: boolean): boolean {
  if (v === undefined && fallback !== undefined) return fallback;
  if (typeof v !== 'boolean') throw new HttpError(400, `${field} must be true or false`);
  return v;
}

export function oneOf<T extends string>(v: unknown, field: string, allowed: readonly T[]): T {
  if (typeof v !== 'string' || !allowed.includes(v as T)) {
    throw new HttpError(400, `${field} must be one of: ${allowed.join(', ')}`);
  }
  return v as T;
}

export function strList(v: unknown, field: string, maxItems = 200, maxLen = 200): string[] {
  if (v === undefined || v === null) return [];
  const arr = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[\n,]/) : null;
  if (!arr) throw new HttpError(400, `${field} must be a list`);
  const out = arr.map((x) => String(x).trim()).filter(Boolean);
  if (out.length > maxItems) throw new HttpError(400, `${field} has too many items`);
  for (const s of out) if (s.length > maxLen) throw new HttpError(400, `${field} item too long`);
  return out;
}

export function idParam(v: unknown, field = 'id'): string {
  if (typeof v !== 'string' || !/^[a-z]{2,8}_[a-z0-9]{2,40}$/.test(v)) throw new HttpError(400, `Invalid ${field}`);
  return v;
}
