import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import { Role } from '../../generated/prisma/client';
import { AuthUser } from '../request-context';

export const IS_PUBLIC = 'isPublic';
export const ROLES = 'roles';

/** Route needs no access token (login, webhooks, signed file URLs). */
export const Public = () => SetMetadata(IS_PUBLIC, true);

/** Route needs at least one of these roles. */
export const Roles = (...roles: Role[]) => SetMetadata(ROLES, roles);

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthUser => {
  return ctx.switchToHttp().getRequest<{ user: AuthUser }>().user;
});
