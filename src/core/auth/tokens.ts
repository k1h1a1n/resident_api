import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Role } from '../../generated/prisma/client';
import { AuthUser } from '../request-context';

/** Claims carried in the access token. */
export interface AccessClaims {
  sub: string;
  sid: string;
  name: string;
  roles: Role[];
  fid?: string;
  rt?: string;
}

export const claimsToUser = (c: AccessClaims): AuthUser => ({
  id: c.sub,
  societyId: c.sid,
  name: c.name,
  roles: c.roles,
  flatId: c.fid,
  residentType: c.rt,
});

export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

export const randomToken = (bytes = 48) => randomBytes(bytes).toString('base64url');

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
