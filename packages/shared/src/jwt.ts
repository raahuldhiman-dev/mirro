import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Minimal HS256 JWT. Written by hand (about 40 lines) so every check is visible:
 * the algorithm is pinned (so `alg: none` and RS/HS confusion are rejected), signature is
 * compared in constant time, and iss/aud/exp are always enforced.
 */
const ISS = 'mirro';
const AUD = 'mirro';

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export interface JwtClaims {
  typ: 'access' | 'board' | 'ws';
  sub: string;
  /** board id, for typ board|ws */
  bid?: string;
  role?: string;
  /** share link this guest token came from, so revoking the link ends it */
  lid?: string;
  /** single-use id, for typ ws */
  jti?: string;
  exp: number;
  iat: number;
  iss: string;
  aud: string;
}

export type JwtPayloadInput = Omit<JwtClaims, 'exp' | 'iat' | 'iss' | 'aud'>;

function sign(data: string, secret: string): string {
  return createHmac('sha256', secret).update(data).digest('base64url');
}

export function signJwt(payload: JwtPayloadInput, secret: string, ttlSeconds: number): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64(
    JSON.stringify({ ...payload, iat: now, exp: now + ttlSeconds, iss: ISS, aud: AUD }),
  );
  return `${header}.${body}.${sign(`${header}.${body}`, secret)}`;
}

/** Returns the claims, or null for anything wrong (never throws). */
export function verifyJwt(token: string, secret: string, expectedTyp?: JwtClaims['typ']) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [h, p, s] = parts as [string, string, string];
    const header = JSON.parse(Buffer.from(h, 'base64url').toString());
    if (header.alg !== 'HS256') return null;
    const want = Buffer.from(sign(`${h}.${p}`, secret));
    const got = Buffer.from(s);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
    const c = JSON.parse(Buffer.from(p, 'base64url').toString()) as JwtClaims;
    if (c.iss !== ISS || c.aud !== AUD) return null;
    if (typeof c.exp !== 'number' || c.exp < Math.floor(Date.now() / 1000)) return null;
    if (expectedTyp && c.typ !== expectedTyp) return null;
    return c;
  } catch {
    return null;
  }
}
