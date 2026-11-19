import { constants, createPublicKey, verify, type JsonWebKey, type KeyObject } from 'node:crypto';

/*
 * Verifies OIDC ID tokens (JWS compact form) with node:crypto only.
 * RS256/384/512, PS256/384/512 and ES256/384 — what Google, Microsoft and the
 * usual self-hosted providers (Keycloak, Authentik, Zitadel) sign with.
 */

export interface Jwk extends JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

const ALGS: Record<string, { hash: string; kind: 'rsa' | 'pss' | 'ec' }> = {
  RS256: { hash: 'sha256', kind: 'rsa' },
  RS384: { hash: 'sha384', kind: 'rsa' },
  RS512: { hash: 'sha512', kind: 'rsa' },
  PS256: { hash: 'sha256', kind: 'pss' },
  PS384: { hash: 'sha384', kind: 'pss' },
  PS512: { hash: 'sha512', kind: 'pss' },
  ES256: { hash: 'sha256', kind: 'ec' },
  ES384: { hash: 'sha384', kind: 'ec' },
};

const part = (s: string) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8')) as Record<string, unknown>;

export function decodeJwt(token: string): { header: Record<string, unknown>; payload: Record<string, unknown> } {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('The ID token is not a JWT');
  return { header: part(parts[0]), payload: part(parts[1]) };
}

/**
 * Checks the signature with the provider's keys (`getKeys(refresh)` may be
 * asked again with refresh=true when the key id is unknown, after a key rotation).
 */
export async function verifyJwtSignature(token: string, getKeys: (refresh: boolean) => Promise<Jwk[]>): Promise<Record<string, unknown>> {
  const [h, p, s] = token.split('.');
  const { header, payload } = decodeJwt(token);
  const alg = String(header.alg);
  const spec = ALGS[alg];
  if (!spec) throw new Error(`The ID token is signed with ${alg}, which is not supported`);
  const find = (keys: Jwk[]) => keys.find((k) => (header.kid ? k.kid === header.kid : true) && (!k.use || k.use === 'sig'));
  let jwk = find(await getKeys(false));
  if (!jwk) jwk = find(await getKeys(true));
  if (!jwk) throw new Error('The ID token was signed with an unknown key');
  const key: KeyObject = createPublicKey({ key: jwk, format: 'jwk' });
  const data = Buffer.from(`${h}.${p}`);
  const sig = Buffer.from(s, 'base64url');
  const ok =
    spec.kind === 'ec'
      ? verify(spec.hash, data, { key, dsaEncoding: 'ieee-p1363' }, sig)
      : spec.kind === 'pss'
        ? verify(spec.hash, data, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }, sig)
        : verify(spec.hash, data, key, sig);
  if (!ok) throw new Error('The ID token signature is not valid');
  return payload;
}
