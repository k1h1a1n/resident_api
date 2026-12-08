import { Controller, Get, HttpCode, Injectable, Module, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { SosAlert as SosDto, SosStatus as StatusDto } from '@rm/shared/domain';
import { formatTime } from '@rm/shared/util';
import { CurrentUser, Roles } from '../../core/auth/auth.decorators';
import { forbidden, notFound } from '../../core/errors';
import { DomainEvent, SosRaisedEvent } from '../../core/events';
import { cast, displayName, iso, isoOpt, opt } from '../../core/mappers';
import { PrismaService } from '../../core/prisma.service';
import { PushService } from '../../core/push.service';
import { RealtimeService, room } from '../../core/realtime/realtime.service';
import type { AuthUser } from '../../core/request-context';
import { SocietyLookup } from '../../core/society-lookup.service';
import { Role, SosStatus, type SosAlert } from '../../generated/prisma/client';

@Injectable()
export class SosService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly lookup: SocietyLookup,
    private readonly realtime: RealtimeService,
    private readonly push: PushService,
    private readonly events: EventEmitter2,
  ) {}

  async raise(user: AuthUser): Promise<SosDto> {
    return this.raiseFor(user.id, false);
  }

  /** Alerts every guard and committee member of the society. */
  async raiseFor(userId: string, simulated: boolean): Promise<SosDto> {
    const user = await this.lookup.user(userId);
    if (!user.flatId) throw forbidden('SOS needs a flat linked to your account');
    const flat = await this.lookup.flat(user.societyId, user.flatId);
    const [guards, committee] = await Promise.all([
      this.lookup.idsWithRole(user.societyId, Role.GUARD),
      this.lookup.idsWithRole(user.societyId, Role.COMMITTEE),
    ]);
    const row = await this.prisma.sosAlert.create({
      data: {
        societyId: user.societyId,
        raisedById: user.id,
        raisedBy: user.name,
        flatId: flat.id,
        flatLabel: flat.label,
        notifiedGuards: guards.length,
        notifiedCommittee: committee.length,
      },
    });
    const alert = this.toDto(row);
    this.realtime.emit([room.guards(user.societyId), room.committee(user.societyId)], { type: 'sos.raised', alert });
    await this.push.sendToUsers([...guards, ...committee], {
      title: `SOS from ${flat.label}`,
      body: `${user.name} needs help · ${formatTime(row.raisedAt)}`,
      highPriority: true,
    });
    this.events.emit(DomainEvent.SosRaised, { alert, societyId: user.societyId, simulated } satisfies SosRaisedEvent);
    return alert;
  }

  async active(user: AuthUser): Promise<SosDto[]> {
    const rows = await this.prisma.sosAlert.findMany({
      where: { societyId: user.societyId, status: SosStatus.ACTIVE },
      orderBy: { raisedAt: 'desc' },
    });
    return rows.map((r) => this.toDto(r));
  }

  async acknowledge(user: AuthUser, id: string): Promise<SosDto> {
    const alert = await this.prisma.sosAlert.findFirst({ where: { id, societyId: user.societyId } });
    if (!alert) throw notFound('Alert');
    if (alert.status !== SosStatus.ACTIVE) return this.toDto(alert);
    return this.acknowledgeAs(id, { id: user.id, name: displayName(await this.lookup.user(user.id)) });
  }

  async acknowledgeAs(id: string, by: { id?: string; name: string }): Promise<SosDto> {
    const updated = await this.prisma.sosAlert.updateMany({
      where: { id, status: SosStatus.ACTIVE },
      data: { status: SosStatus.ACKNOWLEDGED, acknowledgedBy: by.name, acknowledgedById: by.id, acknowledgedAt: new Date() },
    });
    const row = await this.prisma.sosAlert.findUniqueOrThrow({ where: { id } });
    const alert = this.toDto(row);
    if (updated.count) {
      this.realtime.emit([room.user(row.raisedById), room.guards(row.societyId), room.committee(row.societyId)], { type: 'sos.updated', alert });
      await this.push.sendToUsers([row.raisedById], { title: 'Help is on the way', body: `SOS acknowledged by ${by.name}`, highPriority: true });
    }
    return alert;
  }

  private toDto(r: SosAlert): SosDto {
    return {
      id: r.id,
      raisedByUserId: r.raisedById,
      raisedBy: r.raisedBy,
      flatLabel: r.flatLabel,
      raisedAt: iso(r.raisedAt),
      status: cast<StatusDto>(r.status),
      notifiedGuards: r.notifiedGuards,
      notifiedCommittee: r.notifiedCommittee,
      acknowledgedBy: opt(r.acknowledgedBy),
      acknowledgedAt: isoOpt(r.acknowledgedAt),
    };
  }
}

@ApiTags('sos')
@ApiBearerAuth()
@Controller('sos')
export class SosController {
  constructor(private readonly sos: SosService) {}

  @Roles(Role.RESIDENT)
  @Post()
  raise(@CurrentUser() user: AuthUser) {
    return this.sos.raise(user);
  }

  @Roles(Role.GUARD, Role.COMMITTEE)
  @Get('active')
  active(@CurrentUser() user: AuthUser) {
    return this.sos.active(user);
  }

  @Roles(Role.GUARD, Role.COMMITTEE)
  @Post(':id/ack')
  @HttpCode(200)
  acknowledge(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.sos.acknowledge(user, id);
  }
}

@Module({ controllers: [SosController], providers: [SosService], exports: [SosService] })
export class SosModule {}
