import { Body, Controller, Get, HttpCode, Injectable, Module, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type {
  CommitteeStats,
  Defaulter,
  FlatDues,
  PendingRegistration,
  RegistrationStatus as StatusDto,
  ResidentType as ResidentTypeDto,
} from '@rm/shared/domain';
import { BillStatus } from '@rm/shared/domain';
import { billTotal, istDate } from '@rm/shared/util';
import { ArrayMaxSize, IsArray, IsBoolean, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { CurrentUser, Roles } from '../../core/auth/auth.decorators';
import { badRequest, conflict, notFound } from '../../core/errors';
import { cast, iso, opt } from '../../core/mappers';
import { PrismaService } from '../../core/prisma.service';
import { PushService } from '../../core/push.service';
import type { AuthUser } from '../../core/request-context';
import { SocietyLookup } from '../../core/society-lookup.service';
import {
  ComplaintStatus,
  MemberRelation,
  Occupancy,
  PaymentStatus,
  RegistrationStatus,
  ResidentType,
  Role,
  type Registration,
} from '../../generated/prisma/client';
import { BillingModule } from '../billing/billing.module';
import { BillingService } from '../billing/billing.service';
import { FlatAdminController, FlatAdminService } from './flat-admin';

class DecisionDto {
  @IsBoolean() approve!: boolean;
  @IsOptional() @IsString() @MaxLength(300) reason?: string;
}

class RemindersDto {
  @IsArray() @ArrayMaxSize(500) @IsUUID('all', { each: true }) flatIds!: string[];
}

const toDto = (r: Registration): PendingRegistration => ({
  id: r.id,
  name: r.name,
  phone: r.phone,
  flatLabel: r.flatLabel,
  residentType: cast<ResidentTypeDto>(r.residentType),
  submittedAt: iso(r.submittedAt),
  documentName: r.documentName,
  status: cast<StatusDto>(r.status),
  rejectionReason: opt(r.rejectionReason),
});

@Injectable()
export class CommitteeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly billing: BillingService,
    private readonly lookup: SocietyLookup,
    private readonly push: PushService,
  ) {}

  async stats(user: AuthUser): Promise<CommitteeStats> {
    const sid = user.societyId;
    const month = istDate().slice(0, 7);
    const monthStart = new Date(`${month}-01T00:00:00+05:30`);
    const todayStart = new Date(`${istDate()}T00:00:00+05:30`);
    const [collected, bills, totalFlats, openComplaints, todaysVisitors, pendingApprovals] = await Promise.all([
      this.prisma.payment.aggregate({ where: { societyId: sid, status: PaymentStatus.CAPTURED, paidAt: { gte: monthStart } }, _sum: { amountPaise: true } }),
      this.billing.societyBills(sid),
      this.lookup.flatCount(sid),
      this.prisma.complaint.count({ where: { societyId: sid, status: { notIn: [ComplaintStatus.RESOLVED, ComplaintStatus.CLOSED] } } }),
      this.prisma.visitor.count({ where: { societyId: sid, createdAt: { gte: todayStart } } }),
      this.prisma.registration.count({ where: { societyId: sid, status: RegistrationStatus.PENDING } }),
    ]);
    return {
      collectedThisMonthPaise: collected._sum.amountPaise ?? 0,
      pendingDuesPaise: bills.filter((b) => b.status !== BillStatus.Paid).reduce((s, b) => s + billTotal(b), 0),
      flatsPaidThisMonth: bills.filter((b) => b.period === month && b.status === BillStatus.Paid).length,
      totalFlats,
      openComplaints,
      todaysVisitors,
      pendingApprovals,
    };
  }

  async registrations(user: AuthUser): Promise<PendingRegistration[]> {
    const rows = await this.prisma.registration.findMany({ where: { societyId: user.societyId }, orderBy: { submittedAt: 'desc' } });
    rows.sort((a, b) => Number(b.status === RegistrationStatus.PENDING) - Number(a.status === RegistrationStatus.PENDING));
    return rows.map(toDto);
  }

  /** Approving creates the resident's account and links them to the flat. */
  async decide(user: AuthUser, id: string, approve: boolean, reason?: string): Promise<PendingRegistration> {
    const reg = await this.prisma.registration.findFirst({ where: { id, societyId: user.societyId } });
    if (!reg) throw notFound('Registration');
    if (reg.status !== RegistrationStatus.PENDING) throw conflict('Already decided');
    if (!approve && !reason?.trim()) throw badRequest('Give a reason for rejecting');
    const updated = await this.prisma.tx(async (tx) => {
      if (approve) {
        const flat = await tx.flat.findFirst({ where: { societyId: user.societyId, label: reg.flatLabel } });
        if (!flat) throw badRequest(`Flat ${reg.flatLabel} does not exist`);
        if (await tx.user.findUnique({ where: { phone: reg.phone } })) throw conflict('This number already has an account');
        const resident = await tx.user.create({
          data: {
            societyId: user.societyId,
            name: reg.name,
            phone: reg.phone,
            roles: [Role.RESIDENT],
            residentType: reg.residentType,
            flatId: flat.id,
          },
        });
        await tx.flatMember.create({
          data: {
            societyId: user.societyId,
            flatId: flat.id,
            userId: resident.id,
            name: reg.name,
            relation: reg.residentType === ResidentType.TENANT ? MemberRelation.TENANT : MemberRelation.OWNER,
            phone: reg.phone,
            createdById: user.id,
          },
        });
      }
      return tx.registration.update({
        where: { id },
        data: {
          status: approve ? RegistrationStatus.APPROVED : RegistrationStatus.REJECTED,
          rejectionReason: approve ? null : reason?.trim(),
          decidedById: user.id,
          decidedAt: new Date(),
        },
      });
    });
    return toDto(updated);
  }

  async defaulters(user: AuthUser): Promise<Defaulter[]> {
    const bills = await this.billing.societyBills(user.societyId);
    const byFlat = new Map<string, Defaulter>();
    for (const b of bills) {
      if (b.status !== BillStatus.Overdue) continue;
      const d = byFlat.get(b.flatId) ?? { flatId: b.flatId, flatLabel: b.flatLabel, ownerName: '', outstandingPaise: 0, monthsDue: 0 };
      d.outstandingPaise += billTotal(b);
      d.monthsDue++;
      byFlat.set(b.flatId, d);
    }
    const flatIds = [...byFlat.keys()];
    const owners = await this.prisma.flatMember.findMany({
      where: { flatId: { in: flatIds }, deletedAt: null, relation: MemberRelation.OWNER },
      orderBy: { createdAt: 'asc' },
    });
    for (const o of owners) {
      const d = byFlat.get(o.flatId);
      if (d && !d.ownerName) d.ownerName = o.name;
    }
    return [...byFlat.values()].map((d) => ({ ...d, ownerName: d.ownerName || 'Owner' })).sort((a, b) => b.outstandingPaise - a.outstandingPaise);
  }

  /** Every flat's dues for the collections ledger: Paid when nothing is unpaid, Overdue when any unpaid bill is past due. */
  async ledger(user: AuthUser): Promise<FlatDues[]> {
    const [flats, bills, owners] = await Promise.all([
      this.prisma.flat.findMany({
        where: { societyId: user.societyId },
        include: { wing: true },
        orderBy: [{ wing: { name: 'asc' } }, { floor: 'asc' }, { label: 'asc' }],
      }),
      this.billing.societyBills(user.societyId),
      this.prisma.flatMember.findMany({
        where: { societyId: user.societyId, deletedAt: null, relation: MemberRelation.OWNER },
        orderBy: { createdAt: 'asc' },
      }),
    ]);
    const ownerOf = new Map<string, string>();
    for (const o of owners) if (!ownerOf.has(o.flatId)) ownerOf.set(o.flatId, o.name);
    const rows = new Map<string, FlatDues>(
      flats.map((f) => [
        f.id,
        {
          flatId: f.id,
          flatLabel: f.label,
          wingName: f.wing.name,
          ownerName: ownerOf.get(f.id) ?? (f.occupancy === Occupancy.VACANT ? 'Vacant flat' : 'Owner'),
          areaSqft: f.areaSqft,
          outstandingPaise: 0,
          unpaidBills: 0,
          overdueBills: 0,
          status: BillStatus.Paid,
        },
      ]),
    );
    for (const b of bills) {
      const row = rows.get(b.flatId);
      if (!row || b.status === BillStatus.Paid) continue;
      row.outstandingPaise += billTotal(b);
      row.unpaidBills++;
      if (b.status === BillStatus.Overdue) row.overdueBills++;
      row.status = row.overdueBills ? BillStatus.Overdue : BillStatus.Due;
    }
    return [...rows.values()];
  }

  async remind(user: AuthUser, flatIds: string[]): Promise<{ sent: number }> {
    const flats = await this.prisma.flat.findMany({ where: { id: { in: flatIds }, societyId: user.societyId }, select: { id: true } });
    const residents = await this.lookup.residentIdsOf(flats.map((f) => f.id));
    await this.push.sendToUsers(residents, { title: 'Maintenance dues pending', body: 'Please clear your overdue maintenance bill to avoid further late fees.' });
    return { sent: flats.length };
  }
}

@ApiTags('committee')
@ApiBearerAuth()
@Roles(Role.COMMITTEE)
@Controller()
export class CommitteeController {
  constructor(private readonly committee: CommitteeService) {}

  @Get('committee/stats')
  stats(@CurrentUser() user: AuthUser) {
    return this.committee.stats(user);
  }

  @Get('registrations')
  registrations(@CurrentUser() user: AuthUser) {
    return this.committee.registrations(user);
  }

  @Post('registrations/:id/decision')
  @HttpCode(200)
  decide(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DecisionDto) {
    return this.committee.decide(user, id, dto.approve, dto.reason);
  }

  @Get('committee/defaulters')
  defaulters(@CurrentUser() user: AuthUser) {
    return this.committee.defaulters(user);
  }

  @Get('committee/ledger')
  ledger(@CurrentUser() user: AuthUser) {
    return this.committee.ledger(user);
  }

  @Post('committee/reminders')
  @HttpCode(200)
  remind(@CurrentUser() user: AuthUser, @Body() dto: RemindersDto) {
    return this.committee.remind(user, dto.flatIds);
  }
}

@Module({ imports: [BillingModule], controllers: [CommitteeController, FlatAdminController], providers: [CommitteeService, FlatAdminService] })
export class CommitteeModule {}
