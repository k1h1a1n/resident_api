import { HttpStatus, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Interval } from '@nestjs/schedule';
import type {
  DailyHelp as DailyHelpDto,
  DailyHelpType as DailyHelpTypeDto,
  PreApproval as PreApprovalDto,
  Visitor as VisitorDto,
  VisitorPurpose as PurposeDto,
  VisitorStatus as StatusDto,
} from '@rm/shared/domain';
import { ApprovalDecision } from '@rm/shared/domain';
import {
  addDays,
  decisionToEvent,
  formatTime,
  generateEntryCode,
  istDate,
  nextVisitorStatus,
  normalizeIndianPhone,
  VisitorEvent,
} from '@rm/shared/util';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../core/errors';
import { DomainEvent, VisitorCreatedEvent } from '../../core/events';
import { cast, dateOnly, displayName, iso, isoOpt, opt, toDateColumn } from '../../core/mappers';
import { PrismaService } from '../../core/prisma.service';
import { PushService } from '../../core/push.service';
import { RealtimeService, room } from '../../core/realtime/realtime.service';
import type { AuthUser } from '../../core/request-context';
import { SocietyLookup } from '../../core/society-lookup.service';
import {
  MemberRelation,
  Role,
  VisitorPurpose,
  VisitorStatus,
  type DailyHelp,
  type DailyHelpFlat,
  type Flat,
  type PreApproval,
  type Visitor,
} from '../../generated/prisma/client';
import { CreatePreApprovalDto, CreateVisitorDto, VisitorQueryDto } from './visitors.dto';

type VisitorRow = Visitor & { flat: Flat };
type HelpRow = DailyHelp & { flats: (DailyHelpFlat & { flat: Flat })[] };
export interface Actor {
  id?: string;
  name: string;
}

const PURPOSE_LABEL: Record<VisitorPurpose, string> = {
  GUEST: 'Guest',
  DELIVERY: 'Delivery',
  CAB: 'Cab',
  SERVICE: 'Service',
  DAILY_HELP: 'Daily help',
};

@Injectable()
export class VisitorsService implements OnModuleDestroy {
  private readonly logger = new Logger('Visitors');
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly lookup: SocietyLookup,
    private readonly realtime: RealtimeService,
    private readonly push: PushService,
    private readonly events: EventEmitter2,
  ) {}

  onModuleDestroy(): void {
    this.timers.forEach((t) => clearTimeout(t));
  }

  // ── Visitors ────────────────────────────────────────────────────────────

  async list(user: AuthUser, q: VisitorQueryDto): Promise<VisitorDto[]> {
    const isGuard = user.roles.includes(Role.GUARD);
    if (!isGuard && !user.flatId) throw forbidden('This needs a flat linked to your account');
    const flatId = isGuard ? q.flatId : user.flatId;
    const rows = await this.prisma.visitor.findMany({
      where: {
        societyId: user.societyId,
        flatId,
        purpose: q.purpose ?? (isGuard ? { not: VisitorPurpose.DAILY_HELP } : undefined),
        createdAt: q.today === 'true' ? { gte: new Date(`${istDate()}T00:00:00+05:30`) } : undefined,
      },
      include: { flat: true },
      orderBy: { createdAt: 'desc' },
      take: 80,
    });
    return Promise.all(rows.map((r) => (isGuard ? this.withContact(r) : this.toDto(r))));
  }

  async pending(user: AuthUser): Promise<VisitorDto[]> {
    if (!user.flatId) return [];
    const recent = new Date(Date.now() - 15 * 60_000);
    const rows = await this.prisma.visitor.findMany({
      where: {
        flatId: user.flatId,
        OR: [{ status: VisitorStatus.PENDING }, { status: VisitorStatus.NO_RESPONSE, createdAt: { gt: recent } }],
      },
      include: { flat: true },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((r) => this.toDto(r));
  }

  async get(user: AuthUser, id: string): Promise<VisitorDto> {
    const row = await this.findVisible(user, id);
    return user.roles.includes(Role.GUARD) ? this.withContact(row) : this.toDto(row);
  }

  async create(guard: AuthUser, dto: CreateVisitorDto): Promise<VisitorDto> {
    if (dto.phone && !normalizeIndianPhone(dto.phone)) throw badRequest('Enter a valid mobile number');
    const visitor = await this.raise(guard.societyId, dto, { id: guard.id, name: guard.name });
    const row = await this.prisma.visitor.findUniqueOrThrow({ where: { id: visitor.id }, include: { flat: true } });
    return this.withContact(row);
  }

  /** Logs a visitor at the gate and asks the flat to approve (also used by the dev simulation). */
  async raise(societyId: string, dto: CreateVisitorDto, loggedBy: Actor): Promise<VisitorDto> {
    const flat = await this.prisma.flat.findFirst({ where: { id: dto.flatId, societyId }, include: { wing: true } });
    if (!flat) throw notFound('Flat');
    const society = await this.prisma.society.findUniqueOrThrow({ where: { id: societyId } });
    const now = new Date();
    const row = await this.prisma.visitor.create({
      data: {
        societyId,
        flatId: flat.id,
        name: dto.name.trim(),
        phone: dto.phone ? (normalizeIndianPhone(dto.phone) ?? null) : null,
        photoUrl: dto.photoUrl,
        purpose: dto.purpose,
        company: dto.company?.trim() || null,
        vehicleNumber: dto.vehicleNumber?.trim() || null,
        status: VisitorStatus.PENDING,
        approvalExpiresAt: new Date(now.getTime() + society.approvalTimeoutSec * 1000),
        loggedBy: loggedBy.name,
        loggedById: loggedBy.id,
      },
      include: { flat: true },
    });
    const visitor = this.toDto(row);
    this.realtime.emit([room.flat(flat.id), room.guards(societyId)], { type: 'visitor.pending', visitor });
    const residents = await this.lookup.residentIdsOf([flat.id]);
    await this.push.sendToUsers(residents, {
      title: 'Visitor at the gate',
      body: `${visitor.name}${visitor.company ? ` (${visitor.company})` : ''} · ${PURPOSE_LABEL[row.purpose]}`,
      highPriority: true,
      data: { kind: 'visitor', refId: visitor.id },
    });
    this.scheduleTimeout(row.id, society.approvalTimeoutSec * 1000);
    this.events.emit(DomainEvent.VisitorCreated, { visitor, societyId, wingName: flat.wing.name } satisfies VisitorCreatedEvent);
    return visitor;
  }

  async respond(user: AuthUser, id: string, decision: ApprovalDecision): Promise<VisitorDto> {
    const row = await this.findVisible(user, id);
    if (row.flatId !== user.flatId) throw forbidden('This visitor is not for your flat');
    const updated = await this.transition(row.id, decisionToEvent(decision), { id: user.id, name: user.name });
    if (!updated) throw conflict('This request has already been answered');
    return updated;
  }

  async checkIn(guard: AuthUser, id: string): Promise<VisitorDto> {
    await this.findVisible(guard, id);
    const updated = await this.transition(id, VisitorEvent.CheckIn, { id: guard.id, name: guard.name });
    if (!updated) throw conflict('Only approved visitors can be let in');
    return updated;
  }

  async checkOut(guard: AuthUser, id: string): Promise<VisitorDto> {
    await this.findVisible(guard, id);
    const updated = await this.transition(id, VisitorEvent.CheckOut, { id: guard.id, name: guard.name });
    if (!updated) throw conflict('This visitor is not inside');
    return updated;
  }

  /** Applies a state-machine event (shared rules); null when the transition isn't allowed. */
  async transition(id: string, event: VisitorEvent, by: Actor): Promise<VisitorDto | null> {
    const row = await this.prisma.visitor.findUnique({ where: { id }, include: { flat: true } });
    if (!row) return null;
    const next = nextVisitorStatus(cast<StatusDto>(row.status), event);
    if (!next) return null;
    const now = new Date();
    const data: Record<string, unknown> = { status: cast<VisitorStatus>(next) };
    if (event === VisitorEvent.Approve || event === VisitorEvent.Deny || event === VisitorEvent.LeaveAtGate) {
      Object.assign(data, { respondedAt: now, respondedBy: by.name, respondedById: by.id ?? null });
    } else if (event === VisitorEvent.CheckIn) {
      data['checkInAt'] = now;
      if (!row.respondedBy) Object.assign(data, { respondedAt: now, respondedBy: `${by.name} (after calling)` });
    } else if (event === VisitorEvent.CheckOut) {
      data['checkOutAt'] = now;
    }
    // Only move forward if nobody changed the row meanwhile.
    const result = await this.prisma.visitor.updateMany({ where: { id, status: row.status }, data });
    if (result.count === 0) return null;
    this.clearTimeout(id);
    const updated = await this.prisma.visitor.findUniqueOrThrow({ where: { id }, include: { flat: true } });
    const visitor = this.toDto(updated);
    this.realtime.emit([room.flat(updated.flatId), room.guards(updated.societyId)], { type: 'visitor.updated', visitor });
    return visitor;
  }

  // ── Approval timeouts ───────────────────────────────────────────────────

  private scheduleTimeout(id: string, ms: number): void {
    this.clearTimeout(id);
    this.timers.set(
      id,
      setTimeout(() => {
        this.timers.delete(id);
        void this.transition(id, VisitorEvent.Timeout, { name: 'System' }).catch((e) => this.logger.error(e));
      }, ms + 100),
    );
  }

  private clearTimeout(id: string): void {
    const t = this.timers.get(id);
    if (t) clearTimeout(t);
    this.timers.delete(id);
  }

  /** Backstop for restarts: anything still pending past its deadline becomes NO_RESPONSE. */
  @Interval(5_000)
  async expireOverdue(): Promise<void> {
    const overdue = await this.prisma.visitor.findMany({
      where: { status: VisitorStatus.PENDING, approvalExpiresAt: { lt: new Date(Date.now() - 1000) } },
      select: { id: true },
      take: 50,
    });
    for (const v of overdue) await this.transition(v.id, VisitorEvent.Timeout, { name: 'System' });
  }

  // ── Pre-approved guests ─────────────────────────────────────────────────

  async preApprovals(user: AuthUser): Promise<PreApprovalDto[]> {
    if (!user.flatId) return [];
    const rows = await this.prisma.preApproval.findMany({
      where: { flatId: user.flatId, deletedAt: null, validOn: { gte: toDateColumn(istDate()) } },
      include: { flat: true },
      orderBy: [{ validOn: 'asc' }, { createdAt: 'desc' }],
    });
    return rows.map((r) => this.toInviteDto(r));
  }

  async createPreApproval(user: AuthUser, dto: CreatePreApprovalDto): Promise<PreApprovalDto> {
    if (!user.flatId) throw forbidden('This needs a flat linked to your account');
    const today = istDate();
    if (dto.validOn < today || dto.validOn > addDays(today, 7)) throw badRequest('Pick a date within the next 7 days');
    let guestPhone: string | undefined;
    if (dto.guestPhone?.trim()) {
      guestPhone = normalizeIndianPhone(dto.guestPhone) ?? undefined;
      if (!guestPhone) throw badRequest('Enter a valid mobile number');
    }
    const active = await this.prisma.preApproval.findMany({
      where: { societyId: user.societyId, deletedAt: null, validOn: { gte: toDateColumn(today) } },
      select: { code: true },
    });
    const taken = new Set(active.map((a) => a.code));
    let code = generateEntryCode();
    while (taken.has(code)) code = generateEntryCode();
    const row = await this.prisma.preApproval.create({
      data: {
        societyId: user.societyId,
        flatId: user.flatId,
        guestName: dto.guestName.trim(),
        guestPhone,
        validOn: toDateColumn(dto.validOn),
        code,
        createdById: user.id,
      },
      include: { flat: true },
    });
    return this.toInviteDto(row);
  }

  async cancelPreApproval(user: AuthUser, id: string): Promise<void> {
    const row = await this.prisma.preApproval.findFirst({ where: { id, flatId: user.flatId ?? '-', deletedAt: null } });
    if (!row) throw notFound('Invitation');
    if (row.usedAt) throw conflict('This guest has already arrived');
    await this.prisma.preApproval.update({ where: { id }, data: { deletedAt: new Date() } });
  }

  async verifyCode(guard: AuthUser, code: string): Promise<PreApprovalDto> {
    const clean = code.replace(/\D/g, '');
    if (clean.length !== 6) throw badRequest('Enter the 6-digit code');
    const row = await this.prisma.preApproval.findFirst({
      where: { societyId: guard.societyId, code: clean, validOn: toDateColumn(istDate()), deletedAt: null },
      include: { flat: true },
    });
    if (!row) throw new AppError(HttpStatus.NOT_FOUND, 'Invalid or expired code');
    if (row.usedAt) throw conflict(`Code already used at ${formatTime(row.usedAt)}`);
    return this.toInviteDto(row);
  }

  async admitPreApproved(guard: AuthUser, id: string): Promise<VisitorDto> {
    const pre = await this.prisma.preApproval.findFirst({ where: { id, societyId: guard.societyId, deletedAt: null } });
    if (!pre) throw notFound('Invitation');
    if (pre.usedAt) throw conflict(`Code already used at ${formatTime(pre.usedAt)}`);
    const now = new Date();
    const used = await this.prisma.preApproval.updateMany({ where: { id, usedAt: null }, data: { usedAt: now } });
    if (!used.count) throw conflict('Code already used');
    const row = await this.prisma.visitor.create({
      data: {
        societyId: guard.societyId,
        flatId: pre.flatId,
        name: pre.guestName,
        phone: pre.guestPhone,
        purpose: VisitorPurpose.GUEST,
        status: VisitorStatus.CHECKED_IN,
        respondedAt: pre.createdAt,
        respondedBy: 'Pre-approved',
        checkInAt: now,
        preApprovalId: pre.id,
        loggedBy: guard.name,
        loggedById: guard.id,
      },
      include: { flat: true },
    });
    const visitor = this.toDto(row);
    this.realtime.emit([room.flat(row.flatId), room.guards(guard.societyId)], { type: 'visitor.updated', visitor });
    await this.push.sendToUsers(await this.lookup.residentIdsOf([row.flatId]), {
      title: 'Your guest has arrived',
      body: `${row.name} entered at ${formatTime(now)}`,
    });
    return visitor;
  }

  // ── Daily help ──────────────────────────────────────────────────────────

  async dailyHelp(user: AuthUser): Promise<DailyHelpDto[]> {
    const isGuard = user.roles.includes(Role.GUARD);
    if (!isGuard && !user.flatId) return [];
    const rows = await this.prisma.dailyHelp.findMany({
      where: { societyId: user.societyId, ...(isGuard ? {} : { flats: { some: { flatId: user.flatId } } }) },
      include: { flats: { include: { flat: true }, orderBy: { position: 'asc' } } },
      orderBy: { name: 'asc' },
    });
    return rows.map((r) => this.toHelpDto(r));
  }

  async markDailyHelp(guard: AuthUser, id: string, direction: 'in' | 'out'): Promise<DailyHelpDto> {
    const help = await this.prisma.dailyHelp.findFirst({
      where: { id, societyId: guard.societyId },
      include: { flats: { include: { flat: true }, orderBy: { position: 'asc' } } },
    });
    if (!help) throw notFound('Daily help');
    if (direction === 'in' && help.isInside) throw conflict(`${help.name} is already inside`);
    if (direction === 'out' && !help.isInside) throw conflict(`${help.name} is not inside`);
    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      const h = await tx.dailyHelp.update({
        where: { id },
        data: direction === 'in' ? { isInside: true, lastInAt: now } : { isInside: false, lastOutAt: now },
        include: { flats: { include: { flat: true }, orderBy: { position: 'asc' } } },
      });
      await tx.dailyHelpLog.create({ data: { dailyHelpId: id, direction: direction.toUpperCase(), at: now, loggedById: guard.id } });
      if (direction === 'in') {
        // Each served flat sees the entry in its visitor history.
        await tx.visitor.createMany({
          data: help.flats.map((f) => ({
            societyId: guard.societyId,
            flatId: f.flatId,
            name: help.name,
            phone: help.phone,
            purpose: VisitorPurpose.DAILY_HELP,
            company: help.type,
            status: VisitorStatus.CHECKED_IN,
            checkInAt: now,
            loggedBy: guard.name,
            loggedById: guard.id,
          })),
        });
      } else {
        await tx.visitor.updateMany({
          where: { societyId: guard.societyId, purpose: VisitorPurpose.DAILY_HELP, name: help.name, status: VisitorStatus.CHECKED_IN },
          data: { status: VisitorStatus.CHECKED_OUT, checkOutAt: now },
        });
      }
      return h;
    });
    const dto = this.toHelpDto(updated);
    this.realtime.emit([...help.flats.map((f) => room.flat(f.flatId)), room.guards(guard.societyId)], {
      type: 'dailyHelp.moved',
      help: dto,
      direction,
    });
    await this.push.sendToUsers(await this.lookup.residentIdsOf(help.flats.map((f) => f.flatId)), {
      title: `${help.name} ${direction === 'in' ? 'entered' : 'left'}`,
      body: formatTime(now),
    });
    return dto;
  }

  // ── Mapping ─────────────────────────────────────────────────────────────

  private async findVisible(user: AuthUser, id: string): Promise<VisitorRow> {
    const row = await this.prisma.visitor.findFirst({ where: { id, societyId: user.societyId }, include: { flat: true } });
    if (!row) throw notFound('Visitor');
    if (!user.roles.includes(Role.GUARD) && row.flatId !== user.flatId) throw notFound('Visitor');
    return row;
  }

  toDto(v: VisitorRow): VisitorDto {
    return {
      id: v.id,
      name: v.name,
      phone: opt(v.phone),
      photoUrl: opt(v.photoUrl),
      purpose: cast<PurposeDto>(v.purpose),
      company: opt(v.company),
      vehicleNumber: opt(v.vehicleNumber),
      flatId: v.flatId,
      flatLabel: v.flat.label,
      status: cast<StatusDto>(v.status),
      createdAt: iso(v.createdAt),
      approvalExpiresAt: isoOpt(v.approvalExpiresAt),
      respondedAt: isoOpt(v.respondedAt),
      respondedBy: opt(v.respondedBy),
      checkInAt: isoOpt(v.checkInAt),
      checkOutAt: isoOpt(v.checkOutAt),
      preApprovalId: opt(v.preApprovalId),
      loggedBy: opt(v.loggedBy),
    };
  }

  /** Guards also get the flat's primary contact, for "Call resident". */
  private async withContact(v: VisitorRow): Promise<VisitorDto> {
    const residents = await this.lookup.residentsOf(v.flatId);
    let contact = residents[0] ? { name: residents[0].name, phone: residents[0].phone } : undefined;
    if (!contact) {
      const owner = await this.prisma.flatMember.findFirst({
        where: { flatId: v.flatId, deletedAt: null, phone: { not: null }, relation: { in: [MemberRelation.OWNER, MemberRelation.TENANT] } },
      });
      if (owner?.phone) contact = { name: owner.name, phone: owner.phone };
    }
    return { ...this.toDto(v), flatContact: contact };
  }

  private toInviteDto(p: PreApproval & { flat: Flat }): PreApprovalDto {
    return {
      id: p.id,
      guestName: p.guestName,
      guestPhone: opt(p.guestPhone),
      flatId: p.flatId,
      flatLabel: p.flat.label,
      validOn: dateOnly(p.validOn),
      code: p.code,
      createdAt: iso(p.createdAt),
      usedAt: isoOpt(p.usedAt),
    };
  }

  private toHelpDto(h: HelpRow): DailyHelpDto {
    return {
      id: h.id,
      name: h.name,
      type: cast<DailyHelpTypeDto>(h.type),
      phone: h.phone,
      flatIds: h.flats.map((f) => f.flatId),
      flatLabels: h.flats.map((f) => f.flat.label),
      isInside: h.isInside,
      lastInAt: isoOpt(h.lastInAt),
      lastOutAt: isoOpt(h.lastOutAt),
    };
  }

  /** "Ramesh Yadav (Main Gate)" for the first guard; used by simulations. */
  async firstGuard(societyId: string): Promise<Actor> {
    const guard = await this.prisma.user.findFirst({ where: { societyId, roles: { has: Role.GUARD }, deletedAt: null }, orderBy: { createdAt: 'asc' } });
    return guard ? { id: guard.id, name: displayName(guard) } : { name: 'Security' };
  }
}
