import { Body, Controller, Get, Injectable, Logger, Module, OnModuleDestroy, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type {
  Poll as PollDto,
  PollEligibility as EligibilityDto,
  PollOption as OptionDto,
  PollType as TypeDto,
  ResidentType as ResidentTypeDto,
  ResultVisibility as VisibilityDto,
  VoteScope as ScopeDto,
} from '@rm/shared/domain';
import { canSeeResults, canVote, validateSelection } from '@rm/shared/util';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { CurrentUser, Roles } from '../../core/auth/auth.decorators';
import { AppError, badRequest, conflict, notFound } from '../../core/errors';
import { cast, displayName, iso } from '../../core/mappers';
import { PrismaService } from '../../core/prisma.service';
import { RealtimeService, room } from '../../core/realtime/realtime.service';
import type { AuthUser } from '../../core/request-context';
import { SocietyLookup } from '../../core/society-lookup.service';
import {
  PollEligibility,
  PollType,
  ResidentType,
  ResultVisibility,
  Role,
  VoteScope,
  type Poll,
  type PollOption,
} from '../../generated/prisma/client';

class VoteDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(20) @IsUUID('all', { each: true }) optionIds!: string[];
}

class CreatePollDto {
  @IsString() @Length(5, 200) title!: string;
  @IsOptional() @IsString() @MaxLength(1000) description?: string;
  @IsEnum(PollType) type!: PollType;
  @IsArray() @ArrayMaxSize(10) @IsString({ each: true }) @MaxLength(120, { each: true }) options!: string[];
  @IsEnum(PollEligibility) eligibility!: PollEligibility;
  @IsEnum(VoteScope) voteScope!: VoteScope;
  @IsBoolean() anonymous!: boolean;
  @IsEnum(ResultVisibility) resultVisibility!: ResultVisibility;
  @IsBoolean() allowVoteChange!: boolean;
  @IsDateString() startsAt!: string;
  @IsDateString() endsAt!: string;
  @IsOptional() @IsInt() @Min(1) @Max(100) quorumPercent?: number;
}

type PollRow = Poll & { options: PollOption[] };

export interface PollVoter {
  id: string;
  name: string;
  flatId?: string;
  residentType?: string;
}

@Injectable()
export class PollsService implements OnModuleDestroy {
  private readonly logger = new Logger('Polls');
  private readonly lastBroadcast = new Map<string, number>();
  private readonly queued = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly lookup: SocietyLookup,
    private readonly realtime: RealtimeService,
  ) {}

  onModuleDestroy(): void {
    this.queued.forEach((t) => clearTimeout(t));
  }

  async list(user: AuthUser): Promise<PollDto[]> {
    const rows = await this.prisma.poll.findMany({
      where: { societyId: user.societyId },
      include: { options: { orderBy: { position: 'asc' } } },
    });
    const now = Date.now();
    const rank = (p: Poll) => (p.startsAt.getTime() > now ? 1 : p.endsAt.getTime() <= now ? 2 : 0);
    rows.sort((a, b) => rank(a) - rank(b) || (rank(a) === 2 ? b.endsAt.getTime() - a.endsAt.getTime() : a.endsAt.getTime() - b.endsAt.getTime()));
    return Promise.all(rows.map((p) => this.toDto(p, user)));
  }

  async get(user: AuthUser, id: string): Promise<PollDto> {
    return this.toDto(await this.find(user.societyId, id), user);
  }

  async vote(user: AuthUser, id: string, optionIds: string[]): Promise<PollDto> {
    await this.castVote({ id: user.id, name: user.name, flatId: user.flatId, residentType: user.residentType }, user.societyId, id, optionIds);
    return this.get(user, id);
  }

  /** The single voting path (also used by the dev simulation). Rules come from @rm/shared/util. */
  async castVote(voter: PollVoter, societyId: string, pollId: string, optionIds: string[]): Promise<void> {
    const poll = await this.find(societyId, pollId);
    const mine = await this.prisma.pollBallot.findUnique({ where: { pollId_userId: { pollId, userId: voter.id } } });
    const flatBallot = voter.flatId ? await this.prisma.pollBallot.findFirst({ where: { pollId, flatId: voter.flatId } }) : null;
    const check = canVote(this.rules(poll), {
      residentType: cast<ResidentTypeDto | undefined>(voter.residentType),
      hasVoted: !!mine,
      flatHasVoted: !!flatBallot,
    });
    if (!check.allowed) throw new AppError(403, check.message, check.reason);
    const invalid = validateSelection({ type: cast<TypeDto>(poll.type), options: poll.options.map((o) => ({ id: o.id, label: o.label, votes: 0 })) }, optionIds);
    if (invalid) throw badRequest(invalid);

    try {
      await this.prisma.tx(async (tx) => {
        if (check.isChange && mine) {
          await tx.pollBallotChoice.deleteMany({ where: { ballotId: mine.id } });
          await tx.pollBallot.update({ where: { id: mine.id }, data: { updatedAt: new Date() } });
          await tx.pollBallotChoice.createMany({ data: optionIds.map((optionId) => ({ ballotId: mine.id, optionId })) });
        } else {
          const perFlat = poll.voteScope === VoteScope.PER_FLAT;
          await tx.pollBallot.create({
            data: {
              pollId,
              userId: voter.id,
              flatId: voter.flatId,
              flatLock: perFlat ? voter.flatId : null,
              choices: { create: optionIds.map((optionId) => ({ optionId })) },
            },
          });
        }
      }, voter.id);
    } catch (err) {
      // Unique (poll_id, flat_lock) or (poll_id, user_id): someone in the flat got there first.
      if ((err as { code?: string }).code === 'P2002') throw conflict('Your flat has already voted', 'FLAT_ALREADY_VOTED');
      throw err;
    }
    this.broadcast(pollId);
  }

  async create(user: AuthUser, dto: CreatePollDto): Promise<PollDto> {
    const labels =
      dto.type === PollType.YES_NO ? ['Yes', 'No'] : dto.type === PollType.RATING ? ['1', '2', '3', '4', '5'] : dto.options.map((o) => o.trim()).filter(Boolean);
    if (labels.length < 2) throw badRequest('Add at least two options');
    if (new Date(dto.endsAt) <= new Date(dto.startsAt)) throw badRequest('End time must be after start time');
    const author = await this.lookup.user(user.id);
    const poll = await this.prisma.tx((tx) =>
      tx.poll.create({
        data: {
          societyId: user.societyId,
          title: dto.title.trim(),
          description: dto.description?.trim() || null,
          type: dto.type,
          eligibility: dto.eligibility,
          voteScope: dto.voteScope,
          anonymous: dto.anonymous,
          resultVisibility: dto.resultVisibility,
          allowVoteChange: dto.allowVoteChange,
          startsAt: new Date(dto.startsAt),
          endsAt: new Date(dto.endsAt),
          quorumPercent: dto.quorumPercent ?? null,
          createdBy: displayName(author),
          createdById: user.id,
          options: { create: labels.map((label, position) => ({ label, position })) },
        },
      }),
    );
    return this.get(user, poll.id);
  }

  /** Flats (per-flat) or members (per-member) entitled to vote. */
  async eligibleCount(poll: Poll): Promise<number> {
    const owners = poll.eligibility === PollEligibility.OWNERS_ONLY;
    if (poll.voteScope === VoteScope.PER_FLAT) {
      return owners ? this.lookup.flatCount(poll.societyId) : this.lookup.occupiedFlatCount(poll.societyId);
    }
    return this.prisma.user.count({
      where: { societyId: poll.societyId, deletedAt: null, roles: { has: Role.RESIDENT }, ...(owners ? { residentType: ResidentType.OWNER } : {}) },
    });
  }

  /** Live totals for everyone watching, at most once a second; hidden results stay hidden. */
  broadcast(pollId: string): void {
    const since = Date.now() - (this.lastBroadcast.get(pollId) ?? 0);
    if (since >= 1000) {
      void this.sendResults(pollId).catch((e) => this.logger.error(e));
    } else if (!this.queued.has(pollId)) {
      this.queued.set(
        pollId,
        setTimeout(() => {
          this.queued.delete(pollId);
          void this.sendResults(pollId).catch((e) => this.logger.error(e));
        }, 1000 - since),
      );
    }
  }

  private async sendResults(pollId: string): Promise<void> {
    this.lastBroadcast.set(pollId, Date.now());
    const poll = await this.prisma.poll.findUnique({ where: { id: pollId }, include: { options: { orderBy: { position: 'asc' } } } });
    if (!poll) return;
    const [counts, participantCount, sockets] = await Promise.all([
      this.optionCounts(pollId),
      this.prisma.pollBallot.count({ where: { pollId } }),
      this.realtime.socketsIn(room.poll(pollId)),
    ]);
    if (!sockets.length) return;
    const voters = new Set((await this.prisma.pollBallot.findMany({ where: { pollId }, select: { userId: true } })).map((b) => b.userId));
    const options = poll.options.map((o) => ({ id: o.id, label: o.label, votes: counts.get(o.id) ?? 0 }));
    const hidden = options.map((o) => ({ ...o, votes: 0 }));
    for (const s of sockets) {
      const visible = canSeeResults(this.rules(poll), voters.has(s.data.user?.id ?? ''));
      s.emit('event', { type: 'poll.results', results: { pollId, options: visible ? options : hidden, participantCount } });
    }
  }

  async find(societyId: string, id: string): Promise<PollRow> {
    const poll = await this.prisma.poll.findFirst({ where: { id, societyId }, include: { options: { orderBy: { position: 'asc' } } } });
    if (!poll) throw notFound('Poll');
    return poll;
  }

  private async optionCounts(pollId: string): Promise<Map<string, number>> {
    const rows = await this.prisma.pollBallotChoice.groupBy({ by: ['optionId'], where: { ballot: { pollId } }, _count: { _all: true } });
    return new Map(rows.map((r) => [r.optionId, r._count._all]));
  }

  private rules(p: Poll) {
    return {
      startsAt: iso(p.startsAt),
      endsAt: iso(p.endsAt),
      eligibility: cast<EligibilityDto>(p.eligibility),
      voteScope: cast<ScopeDto>(p.voteScope),
      allowVoteChange: p.allowVoteChange,
      resultVisibility: cast<VisibilityDto>(p.resultVisibility),
    };
  }

  private async toDto(p: PollRow, user: AuthUser): Promise<PollDto> {
    const [counts, participantCount, eligibleCount, mine, flatBallot] = await Promise.all([
      this.optionCounts(p.id),
      this.prisma.pollBallot.count({ where: { pollId: p.id } }),
      this.eligibleCount(p),
      this.prisma.pollBallot.findUnique({ where: { pollId_userId: { pollId: p.id, userId: user.id } }, include: { choices: true } }),
      user.flatId ? this.prisma.pollBallot.findFirst({ where: { pollId: p.id, flatId: user.flatId }, select: { id: true } }) : null,
    ]);
    const myVote = mine?.choices.map((c) => c.optionId);
    const visible = canSeeResults(this.rules(p), !!myVote);
    const options: OptionDto[] = p.options.map((o) => ({ id: o.id, label: o.label, votes: visible ? (counts.get(o.id) ?? 0) : 0 }));
    return {
      id: p.id,
      title: p.title,
      description: p.description ?? undefined,
      type: cast<TypeDto>(p.type),
      options,
      eligibility: cast<EligibilityDto>(p.eligibility),
      voteScope: cast<ScopeDto>(p.voteScope),
      anonymous: p.anonymous,
      resultVisibility: cast<VisibilityDto>(p.resultVisibility),
      allowVoteChange: p.allowVoteChange,
      startsAt: iso(p.startsAt),
      endsAt: iso(p.endsAt),
      quorumPercent: p.quorumPercent ?? undefined,
      eligibleCount,
      participantCount,
      createdBy: p.createdBy,
      myVote,
      flatHasVoted: !!flatBallot,
    };
  }
}

@ApiTags('polls')
@ApiBearerAuth()
@Controller('polls')
export class PollsController {
  constructor(private readonly polls: PollsService) {}

  @Get()
  list(@CurrentUser() user: AuthUser) {
    return this.polls.list(user);
  }

  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.polls.get(user, id);
  }

  @Post(':id/votes')
  vote(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: VoteDto) {
    return this.polls.vote(user, id, dto.optionIds);
  }

  @Roles(Role.COMMITTEE)
  @Post()
  create(@CurrentUser() user: AuthUser, @Body() dto: CreatePollDto) {
    return this.polls.create(user, dto);
  }
}

@Module({ controllers: [PollsController], providers: [PollsService], exports: [PollsService] })
export class PollsModule {}
