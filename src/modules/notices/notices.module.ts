import { Body, Controller, Get, HttpCode, Injectable, Logger, Module, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Notice as NoticeDto, NoticeAudience as AudienceDto, NoticeCategory as CategoryDto } from '@rm/shared/domain';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { CurrentUser, Roles } from '../../core/auth/auth.decorators';
import { badRequest, notFound } from '../../core/errors';
import { cast, displayName, iso, isoOpt, opt } from '../../core/mappers';
import { PrismaService } from '../../core/prisma.service';
import { PushService } from '../../core/push.service';
import { RealtimeService } from '../../core/realtime/realtime.service';
import type { AuthUser } from '../../core/request-context';
import { SocietyLookup } from '../../core/society-lookup.service';
import {
  NoticeAudience,
  NoticeCategory,
  Occupancy,
  Prisma,
  ResidentType,
  Role,
  type Notice,
  type NoticeAttachment,
  type NoticeRead,
} from '../../generated/prisma/client';

class AttachmentDto {
  @IsString() @Length(1, 120) name!: string;
  @IsIn(['image', 'pdf']) kind!: 'image' | 'pdf';
  @IsString() @MaxLength(500) previewUrl!: string;
  @IsInt() @Min(1) @Max(10_240) sizeKb!: number;
  @IsOptional() @IsInt() @Min(1) pages?: number;
}

class CreateNoticeDto {
  @IsString() @Length(5, 160) title!: string;
  @IsString() @Length(1, 5000) body!: string;
  @IsEnum(NoticeCategory) category!: NoticeCategory;
  @IsEnum(NoticeAudience) audience!: NoticeAudience;
  @IsOptional() @IsArray() @ArrayMaxSize(10) @IsString({ each: true }) wingNames?: string[];
  @IsBoolean() pinned!: boolean;
  @IsBoolean() requiresAck!: boolean;
  @IsOptional() @IsDateString() expiresAt?: string;
  /** Scheduled publishing: a future time hides the notice until then. */
  @IsOptional() @IsDateString() publishAt?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(5) @ValidateNested({ each: true }) @Type(() => AttachmentDto) attachments?: AttachmentDto[];
}

class NoticeQueryDto {
  @IsOptional() @IsEnum(NoticeCategory) category?: NoticeCategory;
  @IsOptional() @IsString() @MaxLength(100) search?: string;
}

type NoticeWithReads = Notice & { attachments: NoticeAttachment[]; reads: NoticeRead[]; _count: { reads: number } };

@Injectable()
export class NoticesService {
  private readonly logger = new Logger('Notices');

  constructor(
    private readonly prisma: PrismaService,
    private readonly lookup: SocietyLookup,
    private readonly realtime: RealtimeService,
    private readonly push: PushService,
  ) {}

  async list(user: AuthUser, query: NoticeQueryDto): Promise<NoticeDto[]> {
    const where = await this.visibleWhere(user);
    const search = query.search?.trim();
    const rows = await this.prisma.notice.findMany({
      where: {
        AND: [
          where,
          query.category ? { category: query.category } : {},
          search
            ? { OR: [{ title: { contains: search, mode: 'insensitive' } }, { body: { contains: search, mode: 'insensitive' } }] }
            : {},
        ],
      },
      include: this.include(user),
      orderBy: [{ pinned: 'desc' }, { publishedAt: 'desc' }],
      take: 100,
    });
    return this.toDtos(rows);
  }

  async get(user: AuthUser, id: string): Promise<NoticeDto> {
    return (await this.toDtos([await this.find(user, id)]))[0];
  }

  /** Opening a notice records the read for the flat ("Seen by X of Y flats"). */
  async markRead(user: AuthUser, id: string): Promise<NoticeDto> {
    const notice = await this.find(user, id);
    if (user.flatId) {
      await this.prisma.noticeRead.upsert({
        where: { noticeId_flatId: { noticeId: notice.id, flatId: user.flatId } },
        create: { noticeId: notice.id, flatId: user.flatId },
        update: {},
      });
    }
    return this.get(user, id);
  }

  async acknowledge(user: AuthUser, id: string): Promise<NoticeDto> {
    const notice = await this.find(user, id);
    if (!notice.requiresAck) throw badRequest('This notice does not need acknowledgement');
    if (!user.flatId) throw badRequest('Only residents can acknowledge notices');
    const now = new Date();
    await this.prisma.noticeRead.upsert({
      where: { noticeId_flatId: { noticeId: notice.id, flatId: user.flatId } },
      create: { noticeId: notice.id, flatId: user.flatId, acknowledgedAt: now, acknowledgedById: user.id },
      update: {},
    });
    await this.prisma.noticeRead.updateMany({
      where: { noticeId: notice.id, flatId: user.flatId, acknowledgedAt: null },
      data: { acknowledgedAt: now, acknowledgedById: user.id },
    });
    return this.get(user, id);
  }

  async unreadCount(user: AuthUser): Promise<number> {
    if (!user.flatId) return 0;
    return this.prisma.notice.count({ where: { AND: [await this.visibleWhere(user), { reads: { none: { flatId: user.flatId } } }] } });
  }

  async create(user: AuthUser, dto: CreateNoticeDto): Promise<NoticeDto> {
    const author = await this.lookup.user(user.id);
    return this.publish(user.societyId, dto, displayName(author), user.id);
  }

  /** Stores a notice and, unless scheduled for later, notifies the targeted residents. */
  async publish(societyId: string, dto: CreateNoticeDto, postedBy: string, createdById?: string): Promise<NoticeDto> {
    if (dto.audience === NoticeAudience.WING && !dto.wingNames?.length) throw badRequest('Pick at least one wing');
    const publishedAt = dto.publishAt ? new Date(dto.publishAt) : new Date();
    const notice = await this.prisma.notice.create({
      data: {
        societyId,
        title: dto.title.trim(),
        body: dto.body.trim(),
        category: dto.category,
        audience: dto.audience,
        wingNames: dto.audience === NoticeAudience.WING ? (dto.wingNames ?? []) : [],
        pinned: dto.pinned,
        requiresAck: dto.requiresAck,
        publishedAt,
        expiresAt: dto.expiresAt ? new Date(dto.expiresAt) : null,
        targetCount: await this.targetCount(societyId, dto.audience, dto.wingNames ?? []),
        postedBy,
        createdById,
        attachments: dto.attachments?.length ? { create: dto.attachments } : undefined,
      },
      include: { attachments: true, reads: { where: { flatId: '00000000-0000-0000-0000-000000000000' } }, _count: { select: { reads: true } } },
    });
    if (publishedAt <= new Date()) await this.notify(notice.id);
    return (await this.toDtos([notice]))[0];
  }

  /** Sends scheduled notices whose time has come. */
  @Interval(60_000)
  async publishScheduled(): Promise<void> {
    const due = await this.prisma.notice.findMany({
      where: { notifiedAt: null, deletedAt: null, publishedAt: { lte: new Date() } },
      select: { id: true },
      take: 50,
    });
    for (const n of due) await this.notify(n.id).catch((e) => this.logger.error(e));
  }

  private async notify(noticeId: string): Promise<void> {
    const notice = await this.prisma.notice.update({
      where: { id: noticeId },
      data: { notifiedAt: new Date() },
      include: { attachments: true, reads: { take: 0 }, _count: { select: { reads: true } } },
    });
    const recipients = await this.prisma.user.findMany({
      where: {
        societyId: notice.societyId,
        deletedAt: null,
        roles: { has: Role.RESIDENT },
        ...this.audienceFilter(notice.audience, notice.wingNames),
      },
      select: { id: true },
    });
    const ids = recipients.map((r) => r.id);
    const [dto] = await this.toDtos([notice]);
    this.realtime.toUsers(ids, { type: 'notice.published', notice: dto });
    const urgent = notice.category === NoticeCategory.URGENT;
    await this.push.sendToUsers(ids, { title: urgent ? `Urgent: ${notice.title}` : 'New notice', body: urgent ? notice.body.slice(0, 120) : notice.title, highPriority: urgent });
  }

  private audienceFilter(audience: NoticeAudience, wingNames: string[]): Prisma.UserWhereInput {
    switch (audience) {
      case NoticeAudience.ALL:
        return {};
      case NoticeAudience.WING:
        return { flat: { wing: { name: { in: wingNames } } } };
      case NoticeAudience.OWNERS:
        return { residentType: ResidentType.OWNER };
      case NoticeAudience.TENANTS:
        return { residentType: ResidentType.TENANT };
    }
  }

  private async targetCount(societyId: string, audience: NoticeAudience, wingNames: string[]): Promise<number> {
    switch (audience) {
      case NoticeAudience.ALL:
        return this.lookup.occupiedFlatCount(societyId);
      case NoticeAudience.WING:
        return this.prisma.flat.count({ where: { societyId, occupancy: { not: Occupancy.VACANT }, wing: { name: { in: wingNames } } } });
      case NoticeAudience.OWNERS:
        return this.lookup.flatCount(societyId);
      case NoticeAudience.TENANTS:
        return this.prisma.flat.count({ where: { societyId, occupancy: Occupancy.RENTED } });
    }
  }

  private async visibleWhere(user: AuthUser): Promise<Prisma.NoticeWhereInput> {
    const now = new Date();
    const base: Prisma.NoticeWhereInput = {
      societyId: user.societyId,
      deletedAt: null,
      publishedAt: { lte: now },
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    };
    if (user.roles.includes(Role.COMMITTEE)) return base;
    const flat = user.flatId ? await this.prisma.flat.findUnique({ where: { id: user.flatId }, include: { wing: true } }) : null;
    const audience: Prisma.NoticeWhereInput[] = [{ audience: NoticeAudience.ALL }];
    if (flat) audience.push({ audience: NoticeAudience.WING, wingNames: { has: flat.wing.name } });
    if (user.residentType === ResidentType.OWNER) audience.push({ audience: NoticeAudience.OWNERS });
    if (user.residentType === ResidentType.TENANT) audience.push({ audience: NoticeAudience.TENANTS });
    return { AND: [base, { OR: audience }] };
  }

  private include(user: AuthUser) {
    return {
      attachments: true,
      reads: { where: { flatId: user.flatId ?? '00000000-0000-0000-0000-000000000000' } },
      _count: { select: { reads: true } },
    } satisfies Prisma.NoticeInclude;
  }

  private async find(user: AuthUser, id: string): Promise<NoticeWithReads> {
    const notice = await this.prisma.notice.findFirst({ where: { AND: [await this.visibleWhere(user), { id }] }, include: this.include(user) });
    if (!notice) throw notFound('Notice');
    return notice;
  }

  private async toDtos(rows: NoticeWithReads[]): Promise<NoticeDto[]> {
    const acks = rows.length
      ? await this.prisma.noticeRead.groupBy({
          by: ['noticeId'],
          where: { noticeId: { in: rows.map((r) => r.id) }, acknowledgedAt: { not: null } },
          _count: { _all: true },
        })
      : [];
    const ackCount = new Map(acks.map((a) => [a.noticeId, a._count._all]));
    return rows.map((n) => {
      const mine = n.reads[0];
      return {
        id: n.id,
        title: n.title,
        body: n.body,
        category: cast<CategoryDto>(n.category),
        audience: cast<AudienceDto>(n.audience),
        wingNames: n.wingNames.length ? n.wingNames : undefined,
        pinned: n.pinned,
        requiresAck: n.requiresAck,
        attachments: n.attachments.map((a) => ({
          id: a.id,
          name: a.name,
          kind: a.kind === 'pdf' ? 'pdf' : 'image',
          previewUrl: a.previewUrl,
          sizeKb: a.sizeKb,
          pages: opt(a.pages),
        })),
        publishedAt: iso(n.publishedAt),
        expiresAt: isoOpt(n.expiresAt),
        postedBy: n.postedBy,
        readCount: Math.min(n.targetCount, n._count.reads),
        targetCount: n.targetCount,
        ackCount: ackCount.get(n.id) ?? 0,
        isRead: !!mine,
        acknowledgedAt: isoOpt(mine?.acknowledgedAt),
      };
    });
  }
}

@ApiTags('notices')
@ApiBearerAuth()
@Controller('notices')
export class NoticesController {
  constructor(private readonly notices: NoticesService) {}

  @Get()
  list(@CurrentUser() user: AuthUser, @Query() query: NoticeQueryDto) {
    return this.notices.list(user, query);
  }

  @Get('unread-count')
  async unreadCount(@CurrentUser() user: AuthUser): Promise<{ count: number }> {
    return { count: await this.notices.unreadCount(user) };
  }

  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.notices.get(user, id);
  }

  @Post(':id/read')
  @HttpCode(200)
  markRead(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.notices.markRead(user, id);
  }

  @Post(':id/ack')
  @HttpCode(200)
  acknowledge(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.notices.acknowledge(user, id);
  }

  @Roles(Role.COMMITTEE)
  @Post()
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateNoticeDto) {
    return this.notices.create(user, dto);
  }
}

@Module({ controllers: [NoticesController], providers: [NoticesService], exports: [NoticesService] })
export class NoticesModule {}

export { CreateNoticeDto };
