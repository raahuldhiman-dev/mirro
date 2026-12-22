import { describe, it, expect } from 'vitest';
import { signJwt, verifyJwt } from './jwt.js';

const S = 's'.repeat(40);
describe('jwt', () => {
  it('round-trips and enforces typ', () => {
    const t = signJwt({ typ: 'access', sub: 'u1' }, S, 60);
    expect(verifyJwt(t, S, 'access')?.sub).toBe('u1');
    expect(verifyJwt(t, S, 'ws')).toBeNull();
  });
  it('rejects tampering, wrong key, expiry', () => {
    const t = signJwt({ typ: 'access', sub: 'u1' }, S, 60);
    const [h, p, s] = t.split('.');
    const forgedBody = Buffer.from(
      JSON.stringify({ typ: 'access', sub: 'admin', iss: 'mirro', aud: 'mirro', exp: 9e9 }),
    ).toString('base64url');
    expect(verifyJwt(`${h}.${forgedBody}.${s}`, S)).toBeNull();
    expect(verifyJwt(t, 'x'.repeat(40))).toBeNull();
    expect(verifyJwt(signJwt({ typ: 'access', sub: 'u1' }, S, -1), S)).toBeNull();
    expect(verifyJwt(`${h}.${p}`, S)).toBeNull();
  });
});
