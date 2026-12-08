import { ClsStore } from 'nestjs-cls';
import { Role } from '../generated/prisma/client';

/** The signed-in user, as carried in the access token. */
export interface AuthUser {
  id: string;
  societyId: string;
  name: string;
  roles: Role[];
  flatId?: string;
  residentType?: string;
}

/** Per-request context (AsyncLocalStorage via nestjs-cls). */
export interface AppCls extends ClsStore {
  requestId?: string;
  ip?: string;
  user?: AuthUser;
}
