import { Body, Controller, Get, Injectable, Module, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type {
  Complaint as ComplaintDto,
  ComplaintCategory as CategoryDto,
  ComplaintScope as ScopeDto,
  ComplaintStatus as StatusDto,
  StaffMember,
} from '@rm/shared/domain';
import { ArrayMaxSize, IsArray, IsEnum, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Max, MaxLength, Min } from 'class-validator';
import { CurrentUser, Roles } from '../../core/auth/auth.decorators';
import { badRequest, conflict, forbidden, notFound } from '../../core/errors';
import { ComplaintCreatedEvent, DomainEvent } from '../../core/events';
import { cast, displayName, iso, opt } from '../../core/mappers';
import { PrismaService } from '../../core/prisma.service';
import { PushService } from '../../core/push.service';
import { RealtimeService } from '../../core/realtime/realtime.service';
import type { AuthUser } from '../../core/request-context';
import { SocietyLookup } from '../../core/society-lookup.service';
import {
  ComplaintCategory,
  ComplaintScope,
  ComplaintStatus,
  Prisma,
  Role,
  type Complaint,
  type ComplaintUpdate,
  type Flat,
  type Staff,
} from '../../generated/prisma/client';

class CreateComplaintDto {
  @IsString() @Length(4, 120) title!: string;
  @IsString() @Length(1, 2000) description!: string;
  @IsEnum(ComplaintCategory) category!: ComplaintCategory;
  @IsEnum(ComplaintScope) scope!: ComplaintScope;
  @IsArray() @ArrayMaxSize(3) @IsString({ each: true }) @MaxLength(500, { each: true }) photoUrls!: string[];
}

class ComplaintQueryDto {
  @IsOptional() @IsEnum(ComplaintScope) scope?: ComplaintScope;
  @IsOptional() @IsIn(['true', 'false']) mine?: string;
  @IsOptional() @IsEnum(ComplaintStatus) status?: ComplaintStatus;
}

class RateDto {
  @IsInt() @Min(1) @Max(5) rating!: number;
  @IsOptional() @IsString() @MaxLength(500) feedback?: string;
}

class AssignDto {
  @IsUUID() staffId!: string;
}

class StatusDtoIn {
  @IsEnum(ComplaintStatus) status!: ComplaintStatus;
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}

const NEXT_STATUS: Partial<Record<ComplaintStatus, ComplaintStatus[]>> = {
  OPEN: [ComplaintStatus.ASSIGNED],
  ASSIGNED: [ComplaintStatus.IN_PROGRESS, ComplaintStatus.RESOLVED],
  IN_PROGRESS: [ComplaintStatus.RESOLVED],
  RESOLVED: [ComplaintStatus.CLOSED],
};

const STATUS_LABEL: Record<ComplaintStatus, string> = {
  OPEN: 'Open',
  ASSIGNED: 'Assigned',
  IN_PROGRESS: 'In progress',
  RESOLVED: 'Resolved',
  CLOSED: 'Closed',
};

type ComplaintRow = Complaint & { flat: Flat; assignedTo: Staff | null; updates: ComplaintUpdate[] };
const include = { flat: true, assignedTo: true, updates: { orderBy: { at: 'asc' as const } } } satisfies Prisma.ComplaintInclude;

@Injectable()
export class ComplaintsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly lookup: SocietyLookup,
    private readonly realtime: RealtimeService,
    private readonly push: PushService,
    private readonly events: EventEmitter2,
  ) {}

  async list(user: AuthUser, q: ComplaintQueryDto): Promise<ComplaintDto[]> {
    const committee = user.roles.includes(Role.COMMITTEE);
    let where: Prisma.ComplaintWhereInput;
    if (q.scope === ComplaintScope.COMMON_AREA) where = { scope: ComplaintScope.COMMON_AREA };
    else if (q.mine === 'true' || !committee) {
      where = { OR: [{ raisedById: user.id }, { scope: ComplaintScope.PERSONAL, flatId: user.flatId ?? '-' }] };
    } else where = {};
    const rows = await this.prisma.complaint.findMany({
      where: { AND: [{ societyId: user.societyId }, where, q.status ? { status: q.status } : {}] },
      include,
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    return rows.map((c) => this.toDto(c));
  }

  async get(user: AuthUser, id: string): Promise<ComplaintDto> {
    return this.toDto(await this.findVisible(user, id));
  }

  async create(user: AuthUser, dto: CreateComplaintDto): Promise<ComplaintDto> {
    if (!user.flatId) throw forbidden('This needs a flat linked to your account');
    const now = new Date();
    const row = await this.prisma.tx(async (tx) => {
      const seq = await this.lookup.next(tx, user.societyId, 'ticket', 1031);
      return tx.complaint.create({
        data: {
          societyId: user.societyId,
          ticketNo: `GVR-${seq}`,
          title: dto.title.trim(),
          description: dto.description.trim(),
          category: dto.category,
          scope: dto.scope,
          flatId: user.flatId!,
          raisedById: user.id,
          raisedByName: user.name,
          photoUrls: dto.photoUrls,
          updates: { create: { status: ComplaintStatus.OPEN, note: 'Ticket raised', by: user.name, byId: user.id, at: now } },
        },
        include,
      });
    });
    const complaint = this.toDto(row);
    this.events.emit(DomainEvent.ComplaintCreated, { complaint, societyId: user.societyId } satisfies ComplaintCreatedEvent);
    return complaint;
  }

  async rate(user: AuthUser, id: string, rating: number, feedback?: string): Promise<ComplaintDto> {
    const c = await this.findVisible(user, id);
    if (c.raisedById !== user.id) throw forbidden('Only the person who raised it can rate it');
    if (c.status !== ComplaintStatus.RESOLVED) throw conflict('You can rate once it is resolved');
    await this.prisma.complaint.update({ where: { id }, data: { rating, feedback: feedback?.trim() || null } });
    return this.apply(id, ComplaintStatus.CLOSED, `Rated ${rating}★ by resident`, { id: user.id, name: user.name });
  }

  async staff(user: AuthUser): Promise<StaffMember[]> {
    const rows = await this.prisma.staff.findMany({ where: { societyId: user.societyId, deletedAt: null }, orderBy: { createdAt: 'asc' } });
    return rows.map((s) => ({ id: s.id, name: s.name, role: s.role, phone: s.phone }));
  }

  async assign(user: AuthUser, id: string, staffId: string): Promise<ComplaintDto> {
    const c = await this.findVisible(user, id);
    const staff = await this.prisma.staff.findFirst({ where: { id: staffId, societyId: user.societyId, deletedAt: null } });
    if (!staff) throw notFound('Staff member');
    return this.assignTo(c.id, staff, await this.actor(user));
  }

  /** Also used by the dev simulation. */
  async assignTo(id: string, staff: Staff, by: { id?: string; name: string }): Promise<ComplaintDto> {
    const c = await this.prisma.complaint.findUniqueOrThrow({ where: { id } });
    if (c.status !== ComplaintStatus.OPEN && c.status !== ComplaintStatus.ASSIGNED) throw conflict('Work has already started on this ticket');
    await this.prisma.complaint.update({ where: { id }, data: { assignedToId: staff.id } });
    return this.apply(id, ComplaintStatus.ASSIGNED, `Assigned to ${staff.name} (${staff.role})`, by);
  }

  async updateStatus(user: AuthUser, id: string, status: ComplaintStatus, note?: string): Promise<ComplaintDto> {
    const c = await this.findVisible(user, id);
    if (!NEXT_STATUS[c.status]?.includes(status)) throw conflict('That status change is not allowed');
    return this.apply(id, status, note?.trim() || undefined, await this.actor(user));
  }

  /** Records a status change and tells the resident who raised the ticket. */
  async apply(id: string, status: ComplaintStatus, note: string | undefined, by: { id?: string; name: string }): Promise<ComplaintDto> {
    const row = await this.prisma.complaint.update({
      where: { id },
      data: { status, updates: { create: { status, note, by: by.name, byId: by.id } } },
      include,
    });
    const complaint = this.toDto(row);
    this.realtime.toUsers([row.raisedById], { type: 'complaint.updated', complaint, flatId: row.flatId });
    await this.push.sendToUsers([row.raisedById], { title: `Ticket ${row.ticketNo}: ${STATUS_LABEL[status]}`, body: note ?? row.title });
    return complaint;
  }

  private async actor(user: AuthUser): Promise<{ id: string; name: string }> {
    return { id: user.id, name: displayName(await this.lookup.user(user.id)) };
  }

  private async findVisible(user: AuthUser, id: string): Promise<ComplaintRow> {
    const c = await this.prisma.complaint.findFirst({ where: { id, societyId: user.societyId }, include });
    const visible = c && (user.roles.includes(Role.COMMITTEE) || c.scope === ComplaintScope.COMMON_AREA || c.flatId === user.flatId);
    if (!c || !visible) throw notFound('Complaint');
    return c;
  }

  toDto(c: ComplaintRow): ComplaintDto {
    return {
      id: c.id,
      ticketNo: c.ticketNo,
      title: c.title,
      description: c.description,
      category: cast<CategoryDto>(c.category),
      scope: cast<ScopeDto>(c.scope),
      flatId: c.flatId,
      flatLabel: c.flat.label,
      raisedBy: c.raisedByName,
      raisedByUserId: c.raisedById,
      photoUrls: c.photoUrls,
      status: cast<StatusDto>(c.status),
      assignedTo: c.assignedTo ? { id: c.assignedTo.id, name: c.assignedTo.name, role: c.assignedTo.role, phone: c.assignedTo.phone } : undefined,
      createdAt: iso(c.createdAt),
      updates: c.updates.map((u) => ({ status: cast<StatusDto>(u.status), note: opt(u.note), at: iso(u.at), by: u.by })),
      rating: opt(c.rating),
      feedback: opt(c.feedback),
    };
  }
}

@ApiTags('complaints')
@ApiBearerAuth()
@Controller()
export class ComplaintsController {
  constructor(private readonly complaints: ComplaintsService) {}

  @Get('complaints')
  list(@CurrentUser() user: AuthUser, @Query() q: ComplaintQueryDto) {
    return this.complaints.list(user, q);
  }

  @Get('complaints/:id')
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.complaints.get(user, id);
  }

  @Roles(Role.RESIDENT)
  @Post('complaints')
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateComplaintDto) {
    if (dto.photoUrls.some((u) => u.startsWith('data:'))) throw badRequest('Upload photos first');
    return this.complaints.create(user, dto);
  }

  @Post('complaints/:id/rating')
  rate(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RateDto) {
    return this.complaints.rate(user, id, dto.rating, dto.feedback);
  }

  @Get('staff')
  staff(@CurrentUser() user: AuthUser) {
    return this.complaints.staff(user);
  }

  @Roles(Role.COMMITTEE)
  @Post('complaints/:id/assign')
  assign(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AssignDto) {
    return this.complaints.assign(user, id, dto.staffId);
  }

  @Roles(Role.COMMITTEE)
  @Patch('complaints/:id/status')
  status(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: StatusDtoIn) {
    return this.complaints.updateStatus(user, id, dto.status, dto.note);
  }
}

@Module({ controllers: [ComplaintsController], providers: [ComplaintsService], exports: [ComplaintsService] })
export class ComplaintsModule {}
