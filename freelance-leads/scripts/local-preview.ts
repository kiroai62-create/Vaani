// Local UI preview without Cloudflare: runs the real Worker fetch handler in
// Node with an in-memory SQLite D1 shim, migrations + sample data, and serves
// public/ as ASSETS. Every request is treated as the signed-in owner, so this
// is for local UI checks ONLY. Never expose this port.
//
//   node --experimental-strip-types --experimental-sqlite scripts/local-preview.ts
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join, extname } from 'node:path';
import worker from '../src/index.ts';
import { createSession, COOKIE_NAME } from '../src/auth/session.ts';
import { D1Shim, makeEnv } from '../test/helpers.ts';

const root = join(import.meta.dirname, '..');
const db = new D1Shim();
db.db.exec(readFileSync(join(root, 'seed', 'sample-data.sql'), 'utf8'));
const types: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const env = makeEnv(async () => new Response('network disabled in local preview', { status: 503 }), {
  DB: db,
  ASSETS: {
    async fetch(req: Request) {
      const p = new URL(req.url).pathname;
      try {
        return new Response(readFileSync(join(root, 'public', p)), { headers: { 'content-type': types[extname(p)] ?? 'application/octet-stream' } });
      } catch {
        return new Response('not found', { status: 404 });
      }
    },
  },
});
const { token } = await createSession(env, 'browser');
const ORIGIN = 'https://preview.local';
const port = Number(process.env.PORT || 8788);

createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
  headers.set('cookie', `${COOKIE_NAME}=${token}`);
  if (req.method !== 'GET') headers.set('origin', ORIGIN);
  const r = await worker.fetch(new Request(ORIGIN + req.url, { method: req.method, headers, body: req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks) }), env, { waitUntil: () => undefined });
  const out: Record<string, string> = {};
  r.headers.forEach((v, k) => { if (k !== 'strict-transport-security') out[k] = v; });
  res.writeHead(r.status, out);
  res.end(Buffer.from(await r.arrayBuffer()));
}).listen(port, '127.0.0.1', () => console.log(`Local preview on http://127.0.0.1:${port}/ (owner session injected; local only)`));
