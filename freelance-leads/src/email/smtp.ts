// Minimal SMTP client for Cloudflare Workers using `cloudflare:sockets`.
// Supports implicit TLS (port 465) and STARTTLS (port 587). Port 25 is blocked
// by Cloudflare for outbound connections, so it is rejected here.

import { b64encode } from '../lib/crypto.ts';
import { withTimeout } from '../lib/util.ts';

export interface SocketLike {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  opened?: Promise<unknown>;
  close(): Promise<void> | void;
  startTls?(): SocketLike;
}

export type ConnectFn = (
  addr: { hostname: string; port: number },
  opts: { secureTransport: 'off' | 'on' | 'starttls'; allowHalfOpen: boolean },
) => SocketLike;

export interface SmtpConfig {
  host: string;
  port: number;
  tls: 'implicit' | 'starttls';
  username: string;
  password: string;
  heloName?: string;
  timeoutMs?: number;
}

export class SmtpError extends Error {
  code: number;
  permanent: boolean;
  constructor(message: string, code = 0) {
    super(message);
    this.code = code;
    this.permanent = code >= 500 && code < 600;
  }
}

class Conn {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private writer: WritableStreamDefaultWriter<Uint8Array>;
  private buf = '';
  private dec = new TextDecoder();
  private enc = new TextEncoder();
  socket: SocketLike;
  private timeout: number;

  constructor(socket: SocketLike, timeout: number) {
    this.socket = socket;
    this.timeout = timeout;
    this.reader = socket.readable.getReader();
    this.writer = socket.writable.getWriter();
  }

  release() {
    try {
      this.reader.releaseLock();
    } catch {
      /* ignore */
    }
    try {
      this.writer.releaseLock();
    } catch {
      /* ignore */
    }
  }

  private async readLine(): Promise<string> {
    for (;;) {
      const i = this.buf.indexOf('\r\n');
      if (i >= 0) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 2);
        return line;
      }
      const { value, done } = await withTimeout(this.reader.read(), this.timeout, 'SMTP read');
      if (done) throw new SmtpError('SMTP connection closed by server');
      this.buf += this.dec.decode(value, { stream: true });
      if (this.buf.length > 100_000) throw new SmtpError('SMTP response too large');
    }
  }

  async response(): Promise<{ code: number; lines: string[] }> {
    const lines: string[] = [];
    for (;;) {
      const line = await this.readLine();
      lines.push(line);
      if (!/^\d{3}/.test(line)) throw new SmtpError(`Unexpected SMTP line: ${line.slice(0, 80)}`);
      if (line[3] !== '-') return { code: Number(line.slice(0, 3)), lines };
    }
  }

  async write(s: string) {
    await withTimeout(this.writer.write(this.enc.encode(s)), this.timeout, 'SMTP write');
  }

  async cmd(line: string, expect: number[], redactInError = false): Promise<{ code: number; lines: string[] }> {
    await this.write(line + '\r\n');
    const r = await this.response();
    if (!expect.includes(r.code)) {
      const sent = redactInError ? '[credentials]' : line.split(' ')[0];
      throw new SmtpError(`SMTP ${sent} failed: ${r.lines.join(' ').slice(0, 200)}`, r.code);
    }
    return r;
  }
}

async function loadConnect(injected?: unknown): Promise<ConnectFn> {
  if (injected) return injected as ConnectFn;
  // Resolved by the Workers runtime; not available in Node tests.
  const mod = (await import('cloudflare:sockets')) as unknown as { connect: ConnectFn };
  return mod.connect;
}

export function validateSmtpConfig(c: Partial<SmtpConfig>): string | null {
  if (!c.host || !/^[a-z0-9.-]+$/i.test(c.host)) return 'SMTP host is missing or invalid';
  if (c.port === 25) return 'Port 25 is blocked for outbound connections on Cloudflare Workers. Use 465 (implicit TLS) or 587 (STARTTLS).';
  if (c.port !== 465 && c.port !== 587 && c.port !== 2465 && c.port !== 2587) return 'Use port 465 (implicit TLS) or 587 (STARTTLS)';
  if (c.port === 465 && c.tls !== 'implicit') return 'Port 465 needs TLS mode "implicit"';
  if (c.port === 587 && c.tls !== 'starttls') return 'Port 587 needs TLS mode "starttls"';
  if (!c.username || !c.password) return 'SMTP username and password are required';
  return null;
}

interface Session {
  conn: Conn;
}

async function open(cfg: SmtpConfig, connectImpl?: unknown): Promise<Session> {
  const err = validateSmtpConfig(cfg);
  if (err) throw new SmtpError(err);
  const connect = await loadConnect(connectImpl);
  const timeout = cfg.timeoutMs ?? 15_000;
  const helo = cfg.heloName || 'freelance-leads.workers.dev';
  let socket = connect({ hostname: cfg.host, port: cfg.port }, { secureTransport: cfg.tls === 'implicit' ? 'on' : 'starttls', allowHalfOpen: false });
  if (socket.opened) await withTimeout(socket.opened, timeout, 'SMTP connect');
  let conn = new Conn(socket, timeout);
  const greet = await conn.response();
  if (greet.code !== 220) throw new SmtpError(`SMTP greeting failed: ${greet.lines.join(' ').slice(0, 200)}`, greet.code);
  let ehlo = await conn.cmd(`EHLO ${helo}`, [250]);
  if (cfg.tls === 'starttls') {
    if (!ehlo.lines.some((l) => /STARTTLS/i.test(l))) throw new SmtpError('Server does not offer STARTTLS on this port');
    await conn.cmd('STARTTLS', [220]);
    if (!socket.startTls) throw new SmtpError('This runtime does not support startTls()');
    conn.release();
    socket = socket.startTls();
    conn = new Conn(socket, timeout);
    ehlo = await conn.cmd(`EHLO ${helo}`, [250]);
  }
  const authLine = ehlo.lines.find((l) => /AUTH[ =]/i.test(l)) || '';
  if (/PLAIN/i.test(authLine) || !authLine) {
    const token = b64encode(new TextEncoder().encode(`\u0000${cfg.username}\u0000${cfg.password}`));
    await conn.cmd(`AUTH PLAIN ${token}`, [235], true);
  } else if (/LOGIN/i.test(authLine)) {
    await conn.cmd('AUTH LOGIN', [334]);
    await conn.cmd(b64encode(new TextEncoder().encode(cfg.username)), [334], true);
    await conn.cmd(b64encode(new TextEncoder().encode(cfg.password)), [235], true);
  } else {
    throw new SmtpError(`No supported AUTH mechanism (server offers: ${authLine.slice(0, 80)})`);
  }
  return { conn };
}

async function close(s: Session) {
  try {
    await s.conn.cmd('QUIT', [221]);
  } catch {
    /* ignore */
  }
  try {
    await s.conn.socket.close();
  } catch {
    /* ignore */
  }
}

/** Connect, authenticate and quit. Does not send anything. */
export async function smtpTest(cfg: SmtpConfig, connectImpl?: unknown): Promise<string> {
  const s = await open(cfg, connectImpl);
  await close(s);
  return `Connected to ${cfg.host}:${cfg.port} and authenticated as ${cfg.username}`;
}

export function dotStuff(mime: string): string {
  return mime.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
}

/** Send one message. Resolves with the server's final response on 250 acceptance. */
export async function smtpSend(cfg: SmtpConfig, envelopeFrom: string, to: string, mime: string, connectImpl?: unknown): Promise<string> {
  const s = await open(cfg, connectImpl);
  try {
    await s.conn.cmd(`MAIL FROM:<${envelopeFrom.replace(/[<>\r\n]/g, '')}>`, [250]);
    await s.conn.cmd(`RCPT TO:<${to.replace(/[<>\r\n]/g, '')}>`, [250, 251]);
    await s.conn.cmd('DATA', [354]);
    await s.conn.write(dotStuff(mime).replace(/(\r\n)?$/, '\r\n') + '.\r\n');
    const r = await s.conn.response();
    if (r.code !== 250) throw new SmtpError(`SMTP message rejected: ${r.lines.join(' ').slice(0, 200)}`, r.code);
    return r.lines.join(' ').slice(0, 200);
  } finally {
    await close(s);
  }
}
