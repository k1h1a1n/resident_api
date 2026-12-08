import { Body, Controller, Get, Injectable, Module, Param, ParseUUIDPipe, Patch, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type {
  CommitteeDesignation as DesignationDto,
  EmergencyContact,
  EmergencyKind as KindDto,
  NearbyService,
  ResidentDirectoryEntry,
  ResidentType as ResidentTypeDto,
  ServiceCategory as CategoryDto,
  StaffContact,
  User,
} from '@rm/shared/domain';
import { IsBoolean, IsEnum, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { CurrentUser } from '../../core/auth/auth.decorators';
import { notFound } from '../../core/errors';
import { cast, opt, toUserDto } from '../../core/mappers';
import { PrismaService } from '../../core/prisma.service';
import type { AuthUser } from '../../core/request-context';
import { Role, ServiceCategory } from '../../generated/prisma/client';

class ResidentsQuery {
  @IsOptional() @IsString() @MaxLength(60) search?: string;
}

class ServicesQuery {
  @IsOptional() @IsEnum(ServiceCategory) category?: ServiceCategory;
}

class RatingDto {
  @IsInt() @Min(1) @Max(5) rating!: number;
}

class PrivacyDto {
  @IsBoolean() showPhoneInDirectory!: boolean;
}

@Injectable()
export class DirectoryService {
  constructor(private readonly prisma: PrismaService) {}

  async residents(user: AuthUser, search?: string): Promise<ResidentDirectoryEntry[]> {
    const term = search?.trim();
    const rows = await this.prisma.user.findMany({
      where: {
        societyId: user.societyId,
        deletedAt: null,
        roles: { has: Role.RESIDENT },
        flatId: { not: null },
        residentType: { not: null },
        ...(term
          ? { OR: [{ name: { contains: term, mode: 'insensitive' } }, { flat: { label: { contains: term, mode: 'insensitive' } } }] }
          : {}),
      },
      include: { flat: { include: { wing: true } } },
    });
    return rows
      .map((u) => ({
        userId: u.id,
        name: u.name,
        flatLabel: u.flat?.label ?? '',
        wingName: u.flat?.wing.name ?? '',
        residentType: cast<ResidentTypeDto>(u.residentType),
        // Privacy: residents decide whether their number is shown.
        phone: u.showPhoneInDirectory ? u.phone : null,
        designation: cast<DesignationDto | undefined>(opt(u.designation)),
      }))
      .sort((a, b) => a.flatLabel.localeCompare(b.flatLabel, 'en', { numeric: true }) || a.name.localeCompare(b.name));
  }

  async contacts(user: AuthUser): Promise<StaffContact[]> {
    const [committee, office, staff] = await Promise.all([
      this.prisma.user.findMany({
        where: { societyId: user.societyId, deletedAt: null, roles: { has: Role.COMMITTEE } },
        include: { flat: true },
        orderBy: { designation: 'asc' },
      }),
      this.prisma.societyContact.findMany({ where: { societyId: user.societyId }, orderBy: { position: 'asc' } }),
      this.prisma.staff.findMany({ where: { societyId: user.societyId, deletedAt: null }, orderBy: { createdAt: 'asc' } }),
    ]);
    return [
      ...committee.map((u) => ({
        id: `committee-${u.id}`,
        name: u.name,
        role: 'Committee',
        phone: u.phone,
        designation: cast<DesignationDto | undefined>(opt(u.designation)),
        flatLabel: u.flat?.label,
      })),
      ...office.map((c) => ({ id: c.id, name: c.name, role: c.role, phone: c.phone })),
      ...staff.map((s) => ({ id: s.id, name: s.name, role: s.role, phone: s.phone })),
    ];
  }

  async services(user: AuthUser, category?: ServiceCategory): Promise<NearbyService[]> {
    const rows = await this.prisma.serviceListing.findMany({
      where: { societyId: user.societyId, deletedAt: null, category },
      orderBy: { distanceKm: 'asc' },
    });
    return this.withRatings(rows, user);
  }

  async rate(user: AuthUser, id: string, rating: number): Promise<NearbyService> {
    const service = await this.prisma.serviceListing.findFirst({ where: { id, societyId: user.societyId, deletedAt: null } });
    if (!service) throw notFound('Service');
    await this.prisma.serviceRating.upsert({
      where: { serviceId_userId: { serviceId: id, userId: user.id } },
      create: { serviceId: id, userId: user.id, rating },
      update: { rating },
    });
    return (await this.withRatings([service], user))[0];
  }

  async emergency(user: AuthUser): Promise<EmergencyContact[]> {
    const rows = await this.prisma.emergencyContact.findMany({ where: { societyId: user.societyId }, orderBy: { position: 'asc' } });
    return rows.map((e) => ({ id: e.id, label: e.label, number: e.number, kind: cast<KindDto>(e.kind), note: opt(e.note) }));
  }

  async setPrivacy(user: AuthUser, show: boolean): Promise<User> {
    return toUserDto(await this.prisma.user.update({ where: { id: user.id }, data: { showPhoneInDirectory: show } }));
  }

  private async withRatings(
    rows: { id: string; name: string; category: ServiceCategory; phone: string; address: string; distanceKm: number }[],
    user: AuthUser,
  ): Promise<NearbyService[]> {
    const ids = rows.map((r) => r.id);
    const [stats, mine] = await Promise.all([
      this.prisma.serviceRating.groupBy({ by: ['serviceId'], where: { serviceId: { in: ids } }, _avg: { rating: true }, _count: { _all: true } }),
      this.prisma.serviceRating.findMany({ where: { serviceId: { in: ids }, userId: user.id } }),
    ]);
    const byId = new Map(stats.map((s) => [s.serviceId, s]));
    const myRating = new Map(mine.map((m) => [m.serviceId, m.rating]));
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      category: cast<CategoryDto>(r.category),
      phone: r.phone,
      address: r.address,
      distanceKm: r.distanceKm,
      rating: Math.round((byId.get(r.id)?._avg.rating ?? 0) * 10) / 10,
      ratingCount: byId.get(r.id)?._count._all ?? 0,
      myRating: myRating.get(r.id),
    }));
  }
}

@ApiTags('directory')
@ApiBearerAuth()
@Controller()
export class DirectoryController {
  constructor(private readonly directory: DirectoryService) {}

  @Get('directory/residents')
  residents(@CurrentUser() user: AuthUser, @Query() q: ResidentsQuery) {
    return this.directory.residents(user, q.search);
  }

  @Get('directory/contacts')
  contacts(@CurrentUser() user: AuthUser) {
    return this.directory.contacts(user);
  }

  @Get('services')
  services(@CurrentUser() user: AuthUser, @Query() q: ServicesQuery) {
    return this.directory.services(user, q.category);
  }

  @Put('services/:id/rating')
  rate(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RatingDto) {
    return this.directory.rate(user, id, dto.rating);
  }

  @Get('emergency-contacts')
  emergency(@CurrentUser() user: AuthUser) {
    return this.directory.emergency(user);
  }

  @Patch('me/privacy')
  privacy(@CurrentUser() user: AuthUser, @Body() dto: PrivacyDto) {
    return this.directory.setPrivacy(user, dto.showPhoneInDirectory);
  }
}

@Module({ controllers: [DirectoryController], providers: [DirectoryService] })
export class DirectoryModule {}
