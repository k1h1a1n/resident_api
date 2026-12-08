import { Body, Controller, Get, HttpCode, Injectable, Logger, Module, OnApplicationBootstrap, Post, Put } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { ApprovalDecision, MessageStatus, NoticeAudience as AudienceDto, VisitorPurpose as PurposeDto } from '@rm/shared/domain';
import { NESTORA_PHONES, PERSONA_PHONES } from '@rm/shared/demo-data';
import { decisionToEvent } from '@rm/shared/util';
import { IsBoolean, IsInt, IsOptional, Max, Min } from 'class-validator';
import { randomUUID } from 'node:crypto';
import { AppConfig } from '../../config/app-config';
import { CurrentUser } from '../../core/auth/auth.decorators';
import { AppError } from '../../core/errors';
import {
  ChatMessageSentEvent,
  ComplaintCreatedEvent,
  DomainEvent,
  PollRoomJoinedEvent,
  SosRaisedEvent,
  VisitorCreatedEvent,
} from '../../core/events';
import { cast, displayName } from '../../core/mappers';
import { PrismaService } from '../../core/prisma.service';
import { RealtimeService, room } from '../../core/realtime/realtime.service';
import type { AuthUser } from '../../core/request-context';
import { SocietyLookup } from '../../core/society-lookup.service';
import {
  CommitteeDesignation,
  ComplaintCategory,
  ComplaintStatus,
  ConversationType,
  MessageKind,
  NoticeAudience,
  NoticeCategory,
  PollEligibility,
  PollType,
  ResidentType,
  Role,
  VisitorPurpose,
  VoteScope,
  type User,
} from '../../generated/prisma/client';
import { ChatModule } from '../chat/chat.module';
import { ChatService } from '../chat/chat.module';
import { ComplaintsModule, ComplaintsService } from '../complaints/complaints.module';
import { NoticesModule, NoticesService } from '../notices/notices.module';
import { PollsModule, PollsService } from '../polls/polls.module';
import { SosModule, SosService } from '../sos/sos.module';
import { VisitorsModule } from '../visitors/visitors.module';
import { VisitorsService } from '../visitors/visitors.service';

// Demo logins (including the Nestora family and staff): never simulated as neighbours.
// Real testers (SEED_TESTERS) are added to these at start-up.
const PERSONAS = [...Object.values(PERSONA_PHONES), ...Object.values(NESTORA_PHONES)];
/** Seeded neighbours who are "online" in the demo (they read and reply in chat). */
const ALWAYS_ONLINE = new Set(['+919876500011', '+919876500012', '+919876500013']);
const DIRECT_REPLIES = ['Sure, I’ll check and get back to you.', 'Thanks for letting me know!', 'Okay, noted 👍', 'Can we discuss this at the AGM?', 'I’ll ask the office to look into it.', 'Sounds good!'];
const GROUP_REPLIES = ['Thanks!', '+1', 'Agreed 👍', 'Good idea.', 'Noted, thanks for sharing.', 'Same here.'];
const STAFF_ROLE: Record<ComplaintCategory, string> = {
  ELECTRICAL: 'Electrician',
  PLUMBING: 'Plumber',
  LIFT: 'Lift technician',
  SECURITY: 'Security supervisor',
  PARKING: 'Security supervisor',
  CLEANING: 'Housekeeping supervisor',
  OTHER: 'Facility manager',
};
const SAMPLE_VISITORS = [
  { name: 'Arjun', purpose: VisitorPurpose.DELIVERY, company: 'Swiggy', phone: '+919900112233' },
  { name: 'Kavita Joshi', purpose: VisitorPurpose.GUEST, phone: '+919900445566' },
  { name: 'Imran', purpose: VisitorPurpose.SERVICE, company: 'Urban Company', phone: '+919900778899' },
  { name: 'Ravi', purpose: VisitorPurpose.DELIVERY, company: 'Amazon', phone: '+919900334455' },
];

class SettingsDto {
  @IsOptional() @IsBoolean() fastTimers?: boolean;
  @IsOptional() @IsBoolean() simulateNeighbours?: boolean;
}

class DelayDto {
  @IsOptional() @IsInt() @Min(0) @Max(60_000) delayMs?: number;
}

const toAuth = (u: User): AuthUser => ({
  id: u.id,
  societyId: u.societyId,
  name: u.name,
  roles: u.roles,
  flatId: u.flatId ?? undefined,
  residentType: u.residentType ?? undefined,
});

/**
 * Simulated neighbours, so a single-device demo against the real API still feels alive: seeded
 * residents vote in open polls, reply in chat, answer visitors, and complaints and SOS alerts
 * move along. Off unless SIMULATE_NEIGHBOURS=true or switched on from the app's Demo Controls,
 * because with several real testers the extra activity looks like a bug.
 */
@Injectable()
export class DevSimulationService implements OnApplicationBootstrap {
  private readonly logger = new Logger('DevSimulation');
  fastTimers = false;
  private simulate = false;
  private personaIds = new Set<string>();
  private personaFlats = new Set<string>();
  /** Seeded neighbours who look online (and read and reply in chat) while the simulation runs. */
  private readonly onlineNeighbours: string[] = [];
  private readonly pollLoops = new Set<string>();
  private replyIndex = 0;

  constructor(
    private readonly config: AppConfig,
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeService,
    private readonly lookup: SocietyLookup,
    private readonly visitors: VisitorsService,
    private readonly sos: SosService,
    private readonly complaints: ComplaintsService,
    private readonly chat: ChatService,
    private readonly polls: PollsService,
  ) {}

  get enabled(): boolean {
    return this.config.devTools;
  }

  /** True while seeded neighbours act on their own. */
  get simulating(): boolean {
    return this.enabled && this.simulate;
  }

  setSimulateNeighbours(on: boolean): void {
    this.simulate = this.enabled && on;
    this.realtime.simulatedOnline.clear();
    if (this.simulate) for (const id of this.onlineNeighbours) this.realtime.simulatedOnline.add(id);
    // Running poll loops see the switch on their next tick and stop by themselves.
  }

  async onApplicationBootstrap(): Promise<void> {
    if (!this.enabled) return;
    const personas = new Set([...PERSONAS, ...this.config.testers.map((t) => t.phone)]);
    const residents = await this.prisma.user.findMany({ where: { roles: { has: Role.RESIDENT }, deletedAt: null } });
    for (const u of residents) {
      if (personas.has(u.phone)) {
        this.personaIds.add(u.id);
        if (u.flatId) this.personaFlats.add(u.flatId);
      } else if (ALWAYS_ONLINE.has(u.phone) || parseInt(u.id.replace(/-/g, '').slice(-4), 16) % 3 === 0) {
        this.onlineNeighbours.push(u.id);
      }
    }
    this.setSimulateNeighbours(this.config.simulateNeighbours);
    this.logger.log(
      this.simulate
        ? `Dev tools on: neighbour simulation running, ${this.onlineNeighbours.length} neighbours online`
        : 'Dev tools on: neighbour simulation off (SIMULATE_NEIGHBOURS or the app\'s Demo Controls turn it on)',
    );
  }

  ms(normal: number, fast: number): number {
    return this.fastTimers ? fast : normal;
  }

  private later(ms: number, fn: () => Promise<unknown>): void {
    setTimeout(() => void fn().catch((e) => this.logger.warn(String(e?.message ?? e))), ms);
  }

  isSimulated(userId: string): boolean {
    return this.realtime.simulatedOnline.has(userId);
  }

  // ── Visitors: other flats answer; Wing C never does (shows "Call resident") ──

  @OnEvent(DomainEvent.VisitorCreated)
  onVisitor(e: VisitorCreatedEvent): void {
    if (!this.simulating || this.personaFlats.has(e.visitor.flatId) || e.wingName === 'C') return;
    this.later(this.ms(4000 + Math.random() * 3000, 2500), async () => {
      const resident = (await this.lookup.residentsOf(e.visitor.flatId))[0];
      const decision = e.visitor.purpose === cast<PurposeDto>(VisitorPurpose.DELIVERY) ? ApprovalDecision.LeaveAtGate : ApprovalDecision.Approve;
      await this.visitors.transition(e.visitor.id, decisionToEvent(decision), { id: resident?.id, name: resident?.name ?? 'Resident' });
    });
  }

  // ── SOS: a guard acknowledges resident alerts ──

  @OnEvent(DomainEvent.SosRaised)
  onSos(e: SosRaisedEvent): void {
    if (!this.simulating || e.simulated) return;
    this.later(this.ms(9000, 5000), async () => this.sos.acknowledgeAs(e.alert.id, await this.visitors.firstGuard(e.societyId)));
  }

  // ── Complaints: committee assigns, staff starts work ──

  @OnEvent(DomainEvent.ComplaintCreated)
  onComplaint(e: ComplaintCreatedEvent): void {
    if (!this.simulating) return;
    this.later(this.ms(9000, 4000), async () => {
      const current = await this.prisma.complaint.findUnique({ where: { id: e.complaint.id } });
      if (current?.status !== ComplaintStatus.OPEN) return;
      const staff = await this.prisma.staff.findFirst({ where: { societyId: e.societyId, role: STAFF_ROLE[current.category] } });
      if (!staff) return;
      const secretary = await this.prisma.user.findFirst({ where: { societyId: e.societyId, designation: CommitteeDesignation.SECRETARY } });
      await this.complaints.assignTo(current.id, staff, { id: secretary?.id, name: secretary ? displayName(secretary) : 'Committee' });
      this.later(this.ms(15000, 5000), async () => {
        const again = await this.prisma.complaint.findUnique({ where: { id: current.id } });
        if (again?.status === ComplaintStatus.ASSIGNED) {
          await this.complaints.apply(current.id, ComplaintStatus.IN_PROGRESS, 'On the way to your flat', { name: staff.name });
        }
      });
    });
  }

  // ── Chat: online neighbours read and reply ──

  @OnEvent(DomainEvent.ChatMessageSent)
  onChatMessage(e: ChatMessageSentEvent): void {
    if (!this.simulating || this.isSimulated(e.message.senderId) || e.message.clientId.startsWith('sim-')) return;
    const others = e.memberIds.filter((id) => id !== e.message.senderId && this.isSimulated(id));
    if (!others.length) return;
    const convId = e.message.conversationId;
    if (e.conversationType === ConversationType.DIRECT) {
      const peer = others[0];
      this.later(2000, () => this.chat.markRead(peer, convId));
      this.later(2600, () => this.reply(peer, convId, DIRECT_REPLIES[this.replyIndex++ % DIRECT_REPLIES.length], 2000));
      return;
    }
    const reader = others[Math.floor(Math.random() * others.length)];
    this.later(2500, () => this.chat.markRead(reader, convId));
    if (Math.random() < 0.6) {
      const replier = others[Math.floor(Math.random() * others.length)];
      this.later(3200, () => this.reply(replier, convId, GROUP_REPLIES[this.replyIndex++ % GROUP_REPLIES.length], 1800));
    }
  }

  /** Typing indicator, then a message from a seeded neighbour. */
  async reply(fromId: string, conversationId: string, text: string, typingMs: number): Promise<void> {
    const from = await this.lookup.user(fromId);
    const conv = await this.chat.findMember(fromId, conversationId);
    this.chat.typingAs(conv, from.id, from.name, true);
    await new Promise((r) => setTimeout(r, typingMs));
    this.chat.typingAs(conv, from.id, from.name, false);
    await this.chat.send(toAuth(from), conversationId, { clientId: `sim-${randomUUID()}`, kind: MessageKind.TEXT, text });
  }

  // ── Polls: other flats vote while someone watches ──

  @OnEvent(DomainEvent.PollRoomJoined)
  onPollJoined(e: PollRoomJoinedEvent): void {
    if (!this.simulating || this.pollLoops.has(e.pollId)) return;
    this.pollLoops.add(e.pollId);
    const tick = async (): Promise<void> => {
      const keepGoing = await this.simulateVote(e.pollId, e.societyId).catch(() => false);
      if (keepGoing) setTimeout(() => void tick(), 1200 + Math.random() * 1400);
      else this.pollLoops.delete(e.pollId);
    };
    setTimeout(() => void tick(), 1500);
  }

  private async simulateVote(pollId: string, societyId: string): Promise<boolean> {
    if (!this.simulating) return false;
    if (!(await this.realtime.socketsIn(room.poll(pollId))).length) return false;
    const poll = await this.polls.find(societyId, pollId);
    const now = new Date();
    if (poll.startsAt > now || poll.endsAt <= now) return false;
    const [ballots, eligible] = await Promise.all([
      this.prisma.pollBallot.findMany({ where: { pollId }, select: { userId: true, flatId: true } }),
      this.polls.eligibleCount(poll),
    ]);
    if (ballots.length >= eligible * 0.92) return false;
    const votedUsers = new Set(ballots.map((b) => b.userId));
    const votedFlats = new Set(ballots.map((b) => b.flatId));
    const candidates = await this.prisma.user.findMany({
      where: {
        societyId,
        deletedAt: null,
        roles: { has: Role.RESIDENT },
        flatId: { not: null },
        ...(poll.eligibility === PollEligibility.OWNERS_ONLY ? { residentType: ResidentType.OWNER } : {}),
      },
    });
    const pool = candidates.filter(
      (u) => !this.personaIds.has(u.id) && !votedUsers.has(u.id) && (poll.voteScope !== VoteScope.PER_FLAT || !votedFlats.has(u.flatId)),
    );
    if (!pool.length) return false;
    const voter = pool[Math.floor(Math.random() * pool.length)];
    const counts = await this.prisma.pollBallotChoice.groupBy({ by: ['optionId'], where: { ballot: { pollId } }, _count: { _all: true } });
    const weight = new Map(counts.map((c) => [c.optionId, c._count._all]));
    const pick = (exclude: Set<string>) => {
      const opts = poll.options.filter((o) => !exclude.has(o.id));
      let r = Math.random() * opts.reduce((s, o) => s + (weight.get(o.id) ?? 0) + 2, 0);
      return opts.find((o) => (r -= (weight.get(o.id) ?? 0) + 2) < 0) ?? opts[0];
    };
    const chosen = new Set<string>([pick(new Set()).id]);
    if (poll.type === PollType.MULTIPLE_CHOICE && Math.random() < 0.6 && poll.options.length > 1) chosen.add(pick(chosen).id);
    await this.polls.castVote(
      { id: voter.id, name: voter.name, flatId: voter.flatId ?? undefined, residentType: voter.residentType ?? undefined },
      societyId,
      pollId,
      [...chosen],
    );
    return true;
  }
}

/** Backs the app's "Demo controls" when it runs against the real API (DEV_TOOLS=true only). */
@ApiTags('dev')
@ApiBearerAuth()
@Controller('dev')
export class DevController {
  private sample = 0;

  constructor(
    private readonly sim: DevSimulationService,
    private readonly prisma: PrismaService,
    private readonly visitors: VisitorsService,
    private readonly notices: NoticesService,
    private readonly sos: SosService,
    private readonly chat: ChatService,
    private readonly config: AppConfig,
  ) {}

  @Get('status')
  status() {
    this.guard();
    return { devTools: true, fastTimers: this.sim.fastTimers, simulateNeighbours: this.sim.simulating };
  }

  @Put('settings')
  async settings(@CurrentUser() user: AuthUser, @Body() dto: SettingsDto) {
    this.guard();
    if (dto.fastTimers !== undefined) {
      this.sim.fastTimers = dto.fastTimers;
      await this.prisma.society.update({ where: { id: user.societyId }, data: { approvalTimeoutSec: dto.fastTimers ? 15 : 60 } });
    }
    if (dto.simulateNeighbours !== undefined) this.sim.setSimulateNeighbours(dto.simulateNeighbours);
    return { fastTimers: this.sim.fastTimers, simulateNeighbours: this.sim.simulating };
  }

  @Post('simulate/visitor')
  @HttpCode(202)
  simulateVisitor(@CurrentUser() user: AuthUser, @Body() dto: DelayDto) {
    this.guard();
    if (!user.flatId) throw new AppError(400, 'Log in as a resident to receive a visitor');
    const sample = SAMPLE_VISITORS[this.sample++ % SAMPLE_VISITORS.length];
    setTimeout(async () => {
      const guard = await this.visitors.firstGuard(user.societyId);
      await this.visitors.raise(user.societyId, { ...sample, flatId: user.flatId! }, guard).catch(() => undefined);
    }, dto.delayMs ?? 5000);
    return { scheduled: true };
  }

  @Post('simulate/urgent-notice')
  @HttpCode(202)
  async simulateNotice(@CurrentUser() user: AuthUser) {
    this.guard();
    const secretary = await this.prisma.user.findFirst({ where: { societyId: user.societyId, designation: CommitteeDesignation.SECRETARY } });
    await this.notices.publish(
      user.societyId,
      {
        title: 'Power shutdown in Wing A & B today, 3 PM – 4 PM',
        body: 'MSEDCL will carry out emergency transformer maintenance. Lifts will run on DG backup only. Please avoid using lifts during this hour if possible.',
        category: NoticeCategory.URGENT,
        audience: NoticeAudience.ALL,
        pinned: true,
        requiresAck: false,
      },
      secretary ? displayName(secretary) : 'Committee',
      secretary?.id,
    );
    return { scheduled: true, audience: cast<AudienceDto>(NoticeAudience.ALL) };
  }

  @Post('simulate/sos')
  @HttpCode(202)
  async simulateSos(@CurrentUser() user: AuthUser) {
    this.guard();
    const resident = await this.prisma.user.findFirst({ where: { societyId: user.societyId, phone: '+919876500015' } });
    if (resident) await this.sos.raiseFor(resident.id, true);
    return { scheduled: true };
  }

  @Post('simulate/chat-message')
  @HttpCode(202)
  simulateChat(@CurrentUser() user: AuthUser, @Body() dto: DelayDto) {
    this.guard();
    setTimeout(async () => {
      const fromPhone = user.name.startsWith('Sneha') ? PERSONA_PHONES.committee : '+919876500012';
      const from = await this.prisma.user.findFirst({ where: { societyId: user.societyId, phone: fromPhone } });
      if (!from) return;
      const conv = await this.chat.ensureDirect(user.societyId, user.id, from.id);
      await this.sim.reply(from.id, conv.id, 'Hi! Quick reminder about the AGM on Sunday, 6 PM at the clubhouse. See you there 🙂', 1800).catch(() => undefined);
    }, dto.delayMs ?? 4000);
    return { scheduled: true, status: MessageStatus.Sent };
  }

  private guard(): void {
    if (!this.config.devTools) throw new AppError(404, 'Not found');
  }
}

@Module({
  imports: [VisitorsModule, NoticesModule, SosModule, ComplaintsModule, ChatModule, PollsModule],
  controllers: [DevController],
  providers: [DevSimulationService],
})
export class DevModule {}
