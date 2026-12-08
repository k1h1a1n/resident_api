import { Body, Controller, Delete, Get, HttpCode, Injectable, Param, ParseUUIDPipe, Patch, Post, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Flat, FlatPerson, ManagedFlat, MemberRelation as MemberRelationDto } from '@rm/shared/domain';
import { formatIndianPhone, normalizeIndianPhone } from '@rm/shared/util';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Max, MaxLength, Min } from 'class-validator';
import { CurrentUser, Roles } from '../../core/auth/auth.decorators';
import { badRequest, conflict, notFound } from '../../core/errors';
import { cast, iso, opt, toFlatDto } from '../../core/mappers';
import { PrismaService, type Tx } from '../../core/prisma.service';
import type { AuthUser } from '../../core/request-context';
import { MemberRelation, Occupancy, ResidentType, Role, type FlatMember, type User } from '../../generated/prisma/client';

class SavePersonDto {
  @IsString() @Length(2, 80) name!: string;
  @IsIn(Object.values(MemberRelation)) relation!: MemberRelation;
  @IsOptional() @IsString() @MaxLength(20) phone?: string;
  @IsBoolean() appAccess!: boolean;
  @IsOptional() @IsUUID() flatId?: string;
}

class UpdateFlatDto {
  @IsOptional() @IsInt() @Min(100) @Max(20_000) areaSqft?: number;
  @IsOptional() @IsIn(Object.values(Occupancy)) occupancy?: Occupancy;
}

const RESIDENT_TYPE: Record<MemberRelation, ResidentType> = {
  OWNER: ResidentType.OWNER,
  TENANT: ResidentType.TENANT,
  SPOUSE: ResidentType.FAMILY,
  CHILD: ResidentType.FAMILY,
  PARENT: ResidentType.FAMILY,
  OTHER: ResidentType.FAMILY,
};

type Account = Pick<User, 'id' | 'roles'>;

const toPerson = (m: FlatMember, account?: Account | null): FlatPerson => ({
  id: m.id,
  flatId: m.flatId,
  userId: account ? account.id : undefined,
  name: m.name,
  relation: cast<MemberRelationDto>(m.relation),
  phone: opt(m.phone),
  hasAccount: !!account,
  hasOtherRoles: !!account && account.roles.some((r) => r !== Role.RESIDENT),
  addedAt: iso(m.createdAt),
});

/**
 * The committee's register of who lives where: owners, tenants and family, and who may sign in.
 * A person is a flat-member record; with app access they also have a user account (a login by
 * phone). Removing someone keeps the records (soft delete) and ends their sessions.
 */
@Injectable()
export class FlatAdminService {
  constructor(private readonly prisma: PrismaService) {}

  async flats(user: AuthUser): Promise<ManagedFlat[]> {
    const [flats, members] = await Promise.all([
      this.prisma.flat.findMany({
        where: { societyId: user.societyId },
        include: { wing: true },
        orderBy: [{ wing: { name: 'asc' } }, { floor: 'asc' }, { label: 'asc' }],
      }),
      this.prisma.flatMember.findMany({ where: { societyId: user.societyId, deletedAt: null }, orderBy: { createdAt: 'asc' } }),
    ]);
    const accounts = await this.accountsOf(members);
    const byFlat = new Map<string, FlatPerson[]>();
    for (const m of members) byFlat.set(m.flatId, [...(byFlat.get(m.flatId) ?? []), toPerson(m, m.userId ? accounts.get(m.userId) : null)]);
    return flats.map((f) => ({ ...toFlatDto(f), people: byFlat.get(f.id) ?? [] }));
  }

  async addPerson(user: AuthUser, flatId: string, dto: SavePersonDto): Promise<FlatPerson> {
    await this.flat(user, flatId);
    const name = dto.name.trim();
    const phone = this.phone(dto);
    return this.prisma.tx(async (tx) => {
      const account = dto.appAccess ? await this.grantAccess(tx, user.societyId, { name, phone: phone!, relation: dto.relation, flatId }) : null;
      const member = await tx.flatMember.create({
        data: { societyId: user.societyId, flatId, userId: account?.id, name, relation: dto.relation, phone, createdById: user.id },
      });
      await this.syncOccupancy(tx, flatId);
      return toPerson(member, account);
    });
  }

  async updatePerson(user: AuthUser, memberId: string, dto: SavePersonDto): Promise<FlatPerson> {
    const member = await this.member(user, memberId);
    const account = member.userId ? await this.prisma.user.findFirst({ where: { id: member.userId, deletedAt: null } }) : null;
    const flatId = dto.flatId ?? member.flatId;
    if (flatId !== member.flatId) await this.flat(user, flatId);
    if (account && !dto.appAccess) this.assertRemovable(user, account, 'revoke');
    const name = dto.name.trim();
    const phone = this.phone(dto);
    return this.prisma.tx(async (tx) => {
      let kept: Account | null = null;
      if (dto.appAccess) kept = await this.grantAccess(tx, user.societyId, { name, phone: phone!, relation: dto.relation, flatId }, account);
      else if (account) await this.revokeAccess(tx, account.id);
      const updated = await tx.flatMember.update({
        where: { id: member.id },
        data: { name, relation: dto.relation, phone: phone ?? null, flatId, userId: kept?.id ?? null },
      });
      await this.syncOccupancy(tx, member.flatId);
      if (flatId !== member.flatId) await this.syncOccupancy(tx, flatId);
      return toPerson(updated, kept);
    });
  }

  /** Moves someone out: the record stays (with its history) but they leave the flat and can't sign in. */
  async removePerson(user: AuthUser, memberId: string): Promise<void> {
    const member = await this.member(user, memberId);
    const account = member.userId ? await this.prisma.user.findFirst({ where: { id: member.userId, deletedAt: null } }) : null;
    if (account) this.assertRemovable(user, account, 'move-out');
    await this.prisma.tx(async (tx) => {
      await tx.flatMember.update({ where: { id: member.id }, data: { deletedAt: new Date() } });
      if (account) await this.revokeAccess(tx, account.id);
      await this.syncOccupancy(tx, member.flatId);
    });
  }

  async updateFlat(user: AuthUser, flatId: string, dto: UpdateFlatDto): Promise<Flat> {
    await this.flat(user, flatId);
    const flat = await this.prisma.tx((tx) =>
      tx.flat.update({ where: { id: flatId }, data: { areaSqft: dto.areaSqft, occupancy: dto.occupancy }, include: { wing: true } }),
    );
    return toFlatDto(flat);
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  private async flat(user: AuthUser, flatId: string) {
    const flat = await this.prisma.flat.findFirst({ where: { id: flatId, societyId: user.societyId } });
    if (!flat) throw notFound('Flat');
    return flat;
  }

  private async member(user: AuthUser, memberId: string): Promise<FlatMember> {
    const member = await this.prisma.flatMember.findFirst({ where: { id: memberId, societyId: user.societyId, deletedAt: null } });
    if (!member) throw notFound('Person');
    return member;
  }

  private async accountsOf(members: FlatMember[]): Promise<Map<string, Account>> {
    const ids = members.map((m) => m.userId).filter((id): id is string => !!id);
    const users = await this.prisma.user.findMany({ where: { id: { in: ids }, deletedAt: null }, select: { id: true, roles: true } });
    return new Map(users.map((u) => [u.id, u]));
  }

  private phone(dto: SavePersonDto): string | undefined {
    if (!dto.phone?.trim()) {
      if (dto.appAccess) throw badRequest('Enter a mobile number: they sign in with it');
      return undefined;
    }
    const phone = normalizeIndianPhone(dto.phone);
    if (!phone) throw badRequest('Enter a valid 10-digit Indian mobile number');
    return phone;
  }

  private assertRemovable(user: AuthUser, account: User, action: 'move-out' | 'revoke'): void {
    if (account.id === user.id) {
      throw badRequest(action === 'move-out' ? "You can't move yourself out" : "You can't remove your own app access");
    }
    if (account.roles.some((r) => r !== Role.RESIDENT)) {
      const what = action === 'move-out' ? 'move them out' : 'remove their app access';
      throw badRequest(`${account.name} is also on the committee or staff. Change their role first, then ${what} here.`);
    }
  }

  /**
   * Gives the person a login with this number: updates their existing account, or re-opens a former
   * resident's account with the same number (numbers are unique), or creates a new one.
   */
  private async grantAccess(
    tx: Tx,
    societyId: string,
    p: { name: string; phone: string; relation: MemberRelation; flatId: string },
    existing?: User | null,
  ): Promise<Account> {
    const residentType = RESIDENT_TYPE[p.relation];
    const holder = await tx.user.findUnique({ where: { phone: p.phone } });
    if (holder && holder.id !== existing?.id) {
      if (!holder.deletedAt) {
        const where = holder.flatId ? await tx.flat.findUnique({ where: { id: holder.flatId }, select: { label: true } }) : null;
        throw conflict(`${formatIndianPhone(p.phone)} already belongs to ${holder.name}${where ? ` (${where.label})` : ''}`);
      }
      if (holder.societyId !== societyId) throw conflict('This number is registered with another society');
      if (existing) {
        // The existing account takes the number; the former resident's record keeps a marked copy.
        await tx.user.update({ where: { id: holder.id }, data: { phone: `${holder.phone}~${holder.id}` } });
      } else {
        return tx.user.update({
          where: { id: holder.id },
          data: { name: p.name, roles: [Role.RESIDENT], residentType, flatId: p.flatId, designation: null, post: null, deletedAt: null },
          select: { id: true, roles: true },
        });
      }
    }
    if (existing) {
      // Roles (committee, staff) stay as they are.
      return tx.user.update({
        where: { id: existing.id },
        data: { name: p.name, phone: p.phone, residentType, flatId: p.flatId },
        select: { id: true, roles: true },
      });
    }
    return tx.user.create({
      data: { societyId, name: p.name, phone: p.phone, roles: [Role.RESIDENT], residentType, flatId: p.flatId },
      select: { id: true, roles: true },
    });
  }

  /** Closes the account and ends every session (refresh tokens); the access token lapses within its TTL. */
  private async revokeAccess(tx: Tx, userId: string): Promise<void> {
    const now = new Date();
    await tx.user.update({ where: { id: userId }, data: { deletedAt: now } });
    await tx.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } });
  }

  /** Rented while a tenant is listed, owner-occupied while anyone else can sign in, otherwise vacant. */
  private async syncOccupancy(tx: Tx, flatId: string): Promise<void> {
    const people = await tx.flatMember.findMany({ where: { flatId, deletedAt: null }, select: { relation: true, userId: true } });
    const occupancy = people.some((p) => p.relation === MemberRelation.TENANT)
      ? Occupancy.RENTED
      : people.some((p) => p.userId)
        ? Occupancy.OWNER_OCCUPIED
        : Occupancy.VACANT;
    await tx.flat.update({ where: { id: flatId }, data: { occupancy } });
  }
}

@ApiTags('committee')
@ApiBearerAuth()
@Roles(Role.COMMITTEE)
@Controller('committee')
export class FlatAdminController {
  constructor(private readonly flats: FlatAdminService) {}

  @Get('flats')
  list(@CurrentUser() user: AuthUser) {
    return this.flats.flats(user);
  }

  @Patch('flats/:flatId')
  updateFlat(@CurrentUser() user: AuthUser, @Param('flatId', ParseUUIDPipe) flatId: string, @Body() dto: UpdateFlatDto) {
    return this.flats.updateFlat(user, flatId, dto);
  }

  @Post('flats/:flatId/people')
  add(@CurrentUser() user: AuthUser, @Param('flatId', ParseUUIDPipe) flatId: string, @Body() dto: SavePersonDto) {
    return this.flats.addPerson(user, flatId, dto);
  }

  @Put('people/:id')
  update(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SavePersonDto) {
    return this.flats.updatePerson(user, id, dto);
  }

  @Delete('people/:id')
  @HttpCode(204)
  remove(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.flats.removePerson(user, id);
  }
}
