// Bindings and variables available to the Worker. Secrets (marked) are set
// with `wrangler secret put` and never appear in wrangler.jsonc or Git.

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta: { changes?: number; last_row_id?: number; [k: string]: unknown };
}
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(col?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run(): Promise<D1Result>;
}
export interface D1Database {
  prepare(sql: string): D1PreparedStatement;
  batch(stmts: D1PreparedStatement[]): Promise<D1Result[]>;
}

export interface AiBinding {
  run(model: string, input: unknown): Promise<unknown>;
}

export interface SendEmailBinding {
  send(message: unknown): Promise<unknown>;
}

export interface AssetsBinding {
  fetch(req: Request): Promise<Response>;
}

export interface Env {
  DB: D1Database;
  AI?: AiBinding;
  ASSETS?: AssetsBinding;
  OWNER_MAIL?: SendEmailBinding;

  OWNER_NAME: string;
  OWNER_EMAIL: string;
  PORTFOLIO_URL: string;
  TELEGRAM_OWNER_ID: string;
  NOTIFY_FROM?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;

  // --- secrets ---
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  SECRETS_ENCRYPTION_KEY?: string;          // base64, 32 bytes
  SECRETS_ENCRYPTION_KEY_PREVIOUS?: string; // only during rotation
  SESSION_SIGNING_KEY?: string;             // base64, >= 32 bytes (unsubscribe links)

  // Test hooks (never set in production).
  __fetch?: typeof fetch;
  __connect?: unknown;
}

export type Actor = 'owner' | 'telegram' | 'system' | 'ai' | 'inbound';
