// Test harness: a D1-compatible wrapper over node:sqlite running the real
// migrations, plus a programmable fetch mock and Env factory.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { D1Database, D1PreparedStatement, D1Result, Env } from '../src/env.ts';
import { b64encode } from '../src/lib/crypto.ts';

function norm(v: unknown): unknown {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v;
}

class Stmt implements D1PreparedStatement {
  db: DatabaseSync;
  sql: string;
  params: unknown[] = [];
  constructor(db: DatabaseSync, sql: string) {
    this.db = db;
    this.sql = sql;
  }
  bind(...values: unknown[]): D1PreparedStatement {
    const s = new Stmt(this.db, this.sql);
    s.params = values.map(norm);
    return s;
  }
  async first<T>(): Promise<T | null> {
    const rows = this.db.prepare(this.sql).all(...(this.params as never[]));
    return (rows[0] as T) ?? null;
  }
  async all<T>(): Promise<D1Result<T>> {
    const rows = this.db.prepare(this.sql).all(...(this.params as never[]));
    return { results: rows as T[], success: true, meta: {} };
  }
  async run(): Promise<D1Result> {
    if (/\bRETURNING\b/i.test(this.sql)) {
      const rows = this.db.prepare(this.sql).all(...(this.params as never[]));
      return { results: rows as never[], success: true, meta: { changes: rows.length } };
    }
    const r = this.db.prepare(this.sql).run(...(this.params as never[]));
    return { results: [], success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
  runSync(): D1Result {
    const r = this.db.prepare(this.sql).run(...(this.params as never[]));
    return { results: [], success: true, meta: { changes: Number(r.changes) } };
  }
}

export class D1Shim implements D1Database {
  db: DatabaseSync;
  constructor() {
    this.db = new DatabaseSync(':memory:');
    this.db.exec('PRAGMA foreign_keys = ON');
    const dir = join(import.meta.dirname, '..', 'migrations');
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) this.db.exec(readFileSync(join(dir, f), 'utf8'));
  }
  prepare(sql: string): D1PreparedStatement {
    return new Stmt(this.db, sql);
  }
  async batch(stmts: D1PreparedStatement[]): Promise<D1Result[]> {
    this.db.exec('BEGIN');
    try {
      const out = stmts.map((s) => (s as Stmt).runSync());
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
}

export interface FetchCall {
  url: string;
  method: string;
  body: string;
  headers: Record<string, string>;
}

export type FetchRoute = (call: FetchCall) => Response | Promise<Response> | null;

export function mockFetch(routes: FetchRoute[]) {
  const calls: FetchCall[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    const call: FetchCall = { url, method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : '', headers };
    calls.push(call);
    for (const r of routes) {
      const res = await r(call);
      if (res) return res;
    }
    return new Response('not mocked: ' + url, { status: 599 });
  }) as typeof fetch;
  return { fn, calls };
}

export const jsonRes = (o: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', ...headers } });

/** Routes Groq chat completions to a handler returning the assistant content. */
export function groqRoute(reply: (userPrompt: string, call: FetchCall) => string | object): FetchRoute {
  return (c) => {
    if (!c.url.startsWith('https://api.groq.com/openai/v1/chat/completions')) return null;
    const body = JSON.parse(c.body);
    const user = body.messages.find((m: { role: string }) => m.role === 'user').content as string;
    const out = reply(user, c);
    return jsonRes({ choices: [{ message: { content: typeof out === 'string' ? out : JSON.stringify(out) } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
  };
}

export function telegramRoute(): FetchRoute {
  return (c) => (c.url.startsWith('https://api.telegram.org/') ? jsonRes({ ok: true, result: {} }) : null);
}

export const TEST_BOT_TOKEN = '123456789:AAEexampleexampleexampleexampleexam';
export const OWNER_ID = '424242';

export function makeEnv(fetchFn?: typeof fetch, overrides: Partial<Env> = {}): Env {
  const key = new Uint8Array(32).fill(7);
  return {
    DB: new D1Shim(),
    OWNER_NAME: 'Arun',
    OWNER_EMAIL: 'itsdevsarun@gmail.com',
    PORTFOLIO_URL: 'https://devsarun.io/',
    TELEGRAM_OWNER_ID: OWNER_ID,
    TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
    TELEGRAM_WEBHOOK_SECRET: 'webhook_secret_value_1234567890',
    SECRETS_ENCRYPTION_KEY: b64encode(key),
    SESSION_SIGNING_KEY: 'signing-key-signing-key-signing-key-0123456789',
    __fetch: fetchFn,
    ...overrides,
  };
}

/** Insert a lead directly with sensible defaults. */
export async function insertLead(env: Env, over: Record<string, unknown> = {}): Promise<string> {
  const id = (over.id as string) ?? 'lead_' + Math.random().toString(16).slice(2, 14);
  const row: Record<string, unknown> = {
    id,
    source_id: null,
    source_url: 'https://example.org/job/' + id,
    dedupe_key: 'k:' + id,
    title: 'Need a landing page for my bakery',
    client_name: 'Bakery Co',
    contact_email: 'client@bakery.test',
    contact_method: 'email',
    discovered_at: new Date().toISOString(),
    status: 'qualified',
    match_score: 80,
    updated_at: new Date().toISOString(),
    ...over,
  };
  const keys = Object.keys(row);
  await env.DB.prepare(`INSERT INTO leads (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).bind(...keys.map((k) => row[k])).run();
  return id;
}

export async function setSettings(env: Env, section: string, patch: Record<string, unknown>) {
  const { getSettings, saveSection } = await import('../src/lib/settings.ts');
  const s = (await getSettings(env)) as unknown as Record<string, Record<string, unknown>>;
  await saveSection(env, section as never, { ...s[section], ...patch } as never);
}
