import { createHash, randomBytes } from 'node:crypto';

/**
 * UUID v7: 48-bit Unix time in milliseconds, then random bits.
 * IDs created later sort later, which keeps sync logs and diffs readable.
 */
export function uuidv7(now = Date.now()): string {
  const b = randomBytes(16);
  b[0] = (now / 2 ** 40) & 0xff;
  b[1] = (now / 2 ** 32) & 0xff;
  b[2] = (now / 2 ** 24) & 0xff;
  b[3] = (now / 2 ** 16) & 0xff;
  b[4] = (now / 2 ** 8) & 0xff;
  b[5] = now & 0xff;
  b[6] = (b[6] & 0x0f) | 0x70; // version 7
  b[8] = (b[8] & 0x3f) | 0x80; // RFC 4122 variant
  return format(b);
}

/**
 * ID for an item in an older file that has none yet.
 *
 * It is derived from the item's kind and location, so it stays the same on
 * every load (and on every machine) until a save writes it into the file.
 * Local state keyed by such an ID therefore survives until then and after.
 * Version nibble 8 ("custom") marks it as derived.
 */
export function legacyId(kind: string, key: string): string {
  const b = createHash('sha256').update(`apitest:${kind}:${key}`).digest().subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x80;
  b[8] = (b[8] & 0x3f) | 0x80;
  return format(b);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isId = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);

function format(b: Buffer): string {
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}
