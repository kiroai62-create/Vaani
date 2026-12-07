export const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

// Telegram Mini Apps run inside telegram.org iframes on Telegram Web, so
// frame-ancestors must allow Telegram for the /tg/ shell and nobody else.
export function cspFor(path: string): string {
  const frame = path.startsWith('/tg') ? "frame-ancestors https://web.telegram.org https://*.telegram.org" : "frame-ancestors 'none'";
  return [
    "default-src 'self'",
    "script-src 'self' https://telegram.org",
    "style-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
    frame,
  ].join('; ');
}

export function withSecurityHeaders(res: Response, path: string): Response {
  const r = new Response(res.body, res);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) r.headers.set(k, v);
  r.headers.set('Content-Security-Policy', cspFor(path));
  if (!path.startsWith('/tg')) r.headers.set('X-Frame-Options', 'DENY');
  return r;
}

export function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra },
  });
}

export class HttpError extends Error {
  status: number;
  publicMessage: string;
  constructor(status: number, publicMessage: string) {
    super(publicMessage);
    this.status = status;
    this.publicMessage = publicMessage;
  }
}

export function html(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}

export async function readJson(req: Request, maxBytes = 200_000): Promise<Record<string, unknown>> {
  const len = Number(req.headers.get('content-length') || '0');
  if (len > maxBytes) throw new HttpError(413, 'Request body too large');
  const text = await req.text();
  if (text.length > maxBytes) throw new HttpError(413, 'Request body too large');
  if (!text) return {};
  try {
    const v = JSON.parse(text);
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not object');
    return v as Record<string, unknown>;
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}

export function getCookie(req: Request, name: string): string | null {
  const c = req.headers.get('cookie');
  if (!c) return null;
  for (const part of c.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return decodeURIComponent(rest.join('='));
  }
  return null;
}

export function clientIp(req: Request): string {
  return req.headers.get('cf-connecting-ip') || 'unknown';
}
