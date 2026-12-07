const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64encode(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

export function b64decode(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function b64urlEncode(bytes: Uint8Array): string {
  return b64encode(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(s: string): Uint8Array<ArrayBuffer> {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  return b64decode(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
}

export function toHex(buf: ArrayBuffer | Uint8Array): string {
  const a = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  return [...a].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256Hex(s: string): Promise<string> {
  return toHex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
}

export async function hmacSha256(key: Uint8Array<ArrayBuffer> | string, data: string): Promise<Uint8Array<ArrayBuffer>> {
  const k = await crypto.subtle.importKey(
    'raw',
    typeof key === 'string' ? enc.encode(key) : key,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(data)));
}

/** Constant-time string comparison (length leak only). */
export function timingSafeEqual(a: string, b: string): boolean {
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  let diff = ab.length ^ bb.length;
  const n = Math.max(ab.length, bb.length);
  for (let i = 0; i < n; i++) diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  return diff === 0;
}

// ---------- AES-256-GCM for dashboard-managed credentials ----------

export interface Sealed {
  ciphertext: string;
  iv: string;
  keyVersion: string;
}

export async function keyFingerprint(b64Key: string): Promise<string> {
  return (await sha256Hex('kv:' + b64Key)).slice(0, 12);
}

async function importAesKey(b64Key: string): Promise<CryptoKey> {
  const raw = b64decode(b64Key);
  if (raw.length !== 32) throw new Error('SECRETS_ENCRYPTION_KEY must be 32 bytes, base64-encoded');
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/** `aad` binds the ciphertext to the secret's name so rows cannot be swapped. */
export async function seal(b64Key: string, plaintext: string, aad: string): Promise<Sealed> {
  const key = await importAesKey(b64Key);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, enc.encode(plaintext));
  return { ciphertext: b64encode(new Uint8Array(ct)), iv: b64encode(iv), keyVersion: await keyFingerprint(b64Key) };
}

export async function unseal(b64Key: string, s: Sealed, aad: string): Promise<string> {
  const key = await importAesKey(b64Key);
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64decode(s.iv), additionalData: enc.encode(aad) },
    key,
    b64decode(s.ciphertext),
  );
  return dec.decode(pt);
}

export function maskSecret(v: string): string {
  if (v.length <= 6) return '••••';
  return `${v.slice(0, Math.min(4, Math.floor(v.length / 4)))}••••${v.slice(-4)}`;
}
