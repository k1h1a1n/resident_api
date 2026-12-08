import { Body, Controller, Delete, Get, HttpCode, Injectable, Module, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Flat, FlatMember, FlatProfile, MemberRelation as MemberRelationDto, VehicleType, Wing } from '@rm/shared/domain';
import { normalizeIndianPhone } from '@rm/shared/util';
import { IsIn, IsOptional, IsString, IsUUID, Length } from 'class-validator';
import { CurrentUser } from '../../core/auth/auth.decorators';
import { badRequest, forbidden, notFound } from '../../core/errors';
import { cast, iso, opt, toFlatDto } from '../../core/mappers';
import { PrismaService } from '../../core/prisma.service';
import type { AuthUser } from '../../core/request-context';
import { SocietyLookup } from '../../core/society-lookup.service';
import { MemberRelation, type FlatMember as FlatMemberRow } from '../../generated/prisma/client';

class AddMemberDto {
  @IsString()
  @Length(2, 80)
  name!: string;

  @IsIn([MemberRelation.SPOUSE, MemberRelation.CHILD, MemberRelation.PARENT, MemberRelation.OTHER])
  relation!: MemberRelation;

  @IsOptional()
  @IsString()
  phone?: string;
}

class FlatsQuery {
  @IsOptional()
  @IsUUID()
  wingId?: string;
}

const toMemberDto = (m: FlatMemberRow): FlatMember => ({
  id: m.id,
  flatId: m.flatId,
  userId: opt(m.userId),
  name: m.name,
  relation: cast<MemberRelationDto>(m.relation),
  phone: opt(m.phone),
  addedAt: iso(m.createdAt),
});

@Injectable()
export class SocietyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly lookup: SocietyLookup,
  ) {}

  async wings(user: AuthUser): Promise<Wing[]> {
    const wings = await this.prisma.wing.findMany({ where: { societyId: user.societyId }, orderBy: { name: 'asc' } });
    return wings.map((w) => ({ id: w.id, name: w.name, floors: w.floors }));
  }

  async flats(user: AuthUser, wingId?: string): Promise<Flat[]> {
    const flats = await this.prisma.flat.findMany({
      where: { societyId: user.societyId, wingId },
      include: { wing: true },
      orderBy: [{ wing: { name: 'asc' } }, { floor: 'asc' }, { label: 'asc' }],
    });
    return flats.map(toFlatDto);
  }

  async myFlat(user: AuthUser): Promise<FlatProfile> {
    const flat = await this.lookup.flat(user.societyId, user.flatId);
    const [members, vehicles, slots] = await Promise.all([
      this.prisma.flatMember.findMany({ where: { flatId: flat.id, deletedAt: null }, orderBy: { createdAt: 'asc' } }),
      this.prisma.vehicle.findMany({ where: { flatId: flat.id, deletedAt: null }, orderBy: { createdAt: 'asc' } }),
      this.prisma.parkingSlot.findMany({ where: { flatId: flat.id }, orderBy: { code: 'asc' } }),
    ]);
    return {
      flat: toFlatDto(flat),
      members: members.map(toMemberDto),
      vehicles: vehicles.map((v) => ({
        id: v.id,
        flatId: v.flatId,
        type: cast<VehicleType>(v.type),
        number: v.number,
        model: v.model,
        parkingSlot: opt(v.parkingSlot),
      })),
      parkingSlots: slots.map((s) => `${s.code} (${s.kind})`),
    };
  }

  async addMember(user: AuthUser, dto: AddMemberDto): Promise<FlatMember> {
    if (user.residentType === 'FAMILY') throw forbidden('Only the owner or tenant can add family members');
    const flat = await this.lookup.flat(user.societyId, user.flatId);
    let phone: string | undefined;
    if (dto.phone?.trim()) {
      phone = normalizeIndianPhone(dto.phone) ?? undefined;
      if (!phone) throw badRequest('Enter a valid 10-digit mobile number');
    }
    const member = await this.prisma.tx((tx) =>
      tx.flatMember.create({
        data: { societyId: user.societyId, flatId: flat.id, name: dto.name.trim(), relation: dto.relation, phone, createdById: user.id },
      }),
    );
    return toMemberDto(member);
  }

  async removeMember(user: AuthUser, memberId: string): Promise<void> {
    const member = await this.prisma.flatMember.findFirst({ where: { id: memberId, flatId: user.flatId ?? '-', deletedAt: null } });
    if (!member) throw notFound('Member');
    if (member.relation === MemberRelation.OWNER || member.relation === MemberRelation.TENANT) {
      throw badRequest('Owners and tenants can only be changed by the committee');
    }
    await this.prisma.tx((tx) => tx.flatMember.update({ where: { id: member.id }, data: { deletedAt: new Date() } }));
  }
}

@ApiTags('society')
@ApiBearerAuth()
@Controller()
export class SocietyController {
  constructor(private readonly society: SocietyService) {}

  @Get('society/wings')
  wings(@CurrentUser() user: AuthUser) {
    return this.society.wings(user);
  }

  @Get('society/flats')
  flats(@CurrentUser() user: AuthUser, @Query() query: FlatsQuery) {
    return this.society.flats(user, query.wingId);
  }

  @Get('flats/me')
  myFlat(@CurrentUser() user: AuthUser) {
    return this.society.myFlat(user);
  }

  @Post('flats/me/members')
  addMember(@CurrentUser() user: AuthUser, @Body() dto: AddMemberDto) {
    return this.society.addMember(user, dto);
  }

  @Delete('flats/me/members/:id')
  @HttpCode(204)
  removeMember(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.society.removeMember(user, id);
  }
}

@Module({ controllers: [SocietyController], providers: [SocietyService], exports: [SocietyService] })
export class SocietyModule {}
