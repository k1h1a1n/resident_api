import { Body, Controller, Get, HttpCode, Injectable, Module, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type {
  ChatAttachment,
  ChatMessage,
  Conversation as ConversationDto,
  ConversationType as TypeDto,
  GroupKind as GroupKindDto,
  MessageKind as KindDto,
  MessagePage,
} from '@rm/shared/domain';
import { CHAT_PAGE_SIZE, MessageStatus } from '@rm/shared/domain';
import { Type } from 'class-transformer';
import { IsBoolean, IsEnum, IsInt, IsOptional, IsString, IsUUID, Length, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { CurrentUser } from '../../core/auth/auth.decorators';
import { badRequest, forbidden, notFound } from '../../core/errors';
import { ChatMessageSentEvent, ChatTypingInEvent, DomainEvent } from '../../core/events';
import { cast, iso } from '../../core/mappers';
import { PrismaService } from '../../core/prisma.service';
import { PushService } from '../../core/push.service';
import { RealtimeService, room } from '../../core/realtime/realtime.service';
import type { AuthUser } from '../../core/request-context';
import { SocietyLookup } from '../../core/society-lookup.service';
import {
  ConversationType,
  MessageKind,
  type Conversation,
  type ConversationMember,
  type Message,
  type User,
} from '../../generated/prisma/client';

class AttachmentDto implements ChatAttachment {
  @IsString() @MaxLength(500) url!: string;
  @IsString() @Length(1, 120) name!: string;
  @IsInt() @Min(1) @Max(10_240) sizeKb!: number;
  @IsString() @MaxLength(100) mime!: string;
}

class SendDto {
  @IsString() @Length(4, 64) clientId!: string;
  @IsEnum(MessageKind) kind!: MessageKind;
  @IsOptional() @IsString() @MaxLength(4000) text?: string;
  @IsOptional() @ValidateNested() @Type(() => AttachmentDto) attachment?: AttachmentDto;
}

class PageQuery {
  @IsOptional() @IsUUID() before?: string;
}

class DirectDto {
  @IsUUID() userId!: string;
}

class BlockDto {
  @IsBoolean() blocked!: boolean;
}

class ReportDto {
  @IsString() @Length(3, 500) reason!: string;
}

type ConvRow = Conversation & { members: (ConversationMember & { user: User })[] };

const EPOCH = new Date(0);
const maxDate = (dates: (Date | null)[]) => dates.reduce<Date>((m, d) => (d && d > m ? d : m), EPOCH);

@Injectable()
export class ChatService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeService,
    private readonly push: PushService,
    private readonly lookup: SocietyLookup,
    private readonly events: EventEmitter2,
  ) {}

  async conversations(user: AuthUser): Promise<ConversationDto[]> {
    const memberships = await this.prisma.conversationMember.findMany({
      where: { userId: user.id },
      include: { conversation: { include: { members: { include: { user: true } } } } },
    });
    await this.markDelivered(user.id, memberships.map((m) => m.conversationId));
    const dtos = await Promise.all(memberships.map((m) => this.toDto(m.conversation, user.id)));
    return dtos.sort((a, b) => (b.lastMessage?.createdAt ?? '').localeCompare(a.lastMessage?.createdAt ?? ''));
  }

  async conversation(user: AuthUser, id: string): Promise<ConversationDto> {
    return this.toDto(await this.findMember(user.id, id), user.id);
  }

  async messages(user: AuthUser, conversationId: string, beforeId?: string): Promise<MessagePage> {
    const conv = await this.findMember(user.id, conversationId);
    const cursor = beforeId ? await this.prisma.message.findFirst({ where: { id: beforeId, conversationId } }) : null;
    const rows = await this.prisma.message.findMany({
      where: {
        conversationId,
        ...(cursor ? { OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] } : {}),
      },
      include: { sender: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: CHAT_PAGE_SIZE + 1,
    });
    if (!beforeId) await this.markDelivered(user.id, [conversationId]);
    const page = rows.slice(0, CHAT_PAGE_SIZE).reverse();
    return { items: page.map((m) => this.toMessage(m, conv, user.id)), hasMore: rows.length > CHAT_PAGE_SIZE };
  }

  async send(user: AuthUser, conversationId: string, dto: SendDto): Promise<ChatMessage> {
    const conv = await this.findMember(user.id, conversationId);
    // Retries from the device outbox carry the same clientId: return the stored message.
    const existing = await this.prisma.message.findUnique({
      where: { senderId_clientId: { senderId: user.id, clientId: dto.clientId } },
      include: { sender: true },
    });
    if (existing) return this.toMessage(existing, await this.findMember(user.id, conversationId), user.id);
    const text = dto.text?.trim();
    if (dto.kind === MessageKind.TEXT && !text) throw badRequest('Message is empty');
    if (dto.kind !== MessageKind.TEXT && !dto.attachment) throw badRequest('Attachment missing');
    if (dto.attachment?.url.startsWith('data:')) throw badRequest('Upload the file first');

    const others = conv.members.filter((m) => m.userId !== user.id).map((m) => m.userId);
    let recipients = others;
    if (conv.type === ConversationType.DIRECT && others[0]) {
      if (await this.isBlocked(user.id, others[0])) throw forbidden('You blocked this person. Unblock them to send messages.');
      if (await this.isBlocked(others[0], user.id)) recipients = []; // silently not delivered
    }
    const now = new Date();
    const online = recipients.filter((id) => this.realtime.isOnline(id));
    const row = await this.prisma.$transaction(async (tx) => {
      const m = await tx.message.create({
        data: {
          conversationId,
          senderId: user.id,
          clientId: dto.clientId,
          kind: dto.kind,
          text,
          attachment: dto.attachment ? { url: dto.attachment.url, name: dto.attachment.name, sizeKb: dto.attachment.sizeKb, mime: dto.attachment.mime } : undefined,
          createdAt: now,
        },
        include: { sender: true },
      });
      await tx.conversation.update({ where: { id: conversationId }, data: { lastMessageAt: now } });
      await tx.conversationMember.update({
        where: { conversationId_userId: { conversationId, userId: user.id } },
        data: { lastReadAt: now, lastDeliveredAt: now },
      });
      if (online.length) {
        await tx.conversationMember.updateMany({ where: { conversationId, userId: { in: online } }, data: { lastDeliveredAt: now } });
      }
      return m;
    });
    const fresh = await this.findMember(user.id, conversationId);
    const message = this.toMessage(row, fresh, user.id);
    this.realtime.toUsers([...recipients, user.id], { type: 'chat.message', message: { ...message, status: MessageStatus.Sent } });
    if (online.length) this.realtime.toUsers([user.id], { type: 'chat.status', conversationId, messageIds: [row.id], status: MessageStatus.Delivered });
    await this.push.sendToUsers(recipients, { title: conv.type === ConversationType.GROUP ? `${user.name} · ${conv.title}` : user.name, body: this.preview(message) });
    this.events.emit(DomainEvent.ChatMessageSent, {
      message,
      societyId: user.societyId,
      conversationType: conv.type,
      memberIds: conv.members.map((m) => m.userId),
    } satisfies ChatMessageSentEvent);
    return message;
  }

  async markRead(userId: string, conversationId: string): Promise<void> {
    const conv = await this.findMember(userId, conversationId);
    const me = conv.members.find((m) => m.userId === userId);
    const prev = me?.lastReadAt ?? EPOCH;
    const now = new Date();
    await this.prisma.conversationMember.update({
      where: { conversationId_userId: { conversationId, userId } },
      data: { lastReadAt: now, lastDeliveredAt: now },
    });
    await this.emitStatus(conversationId, userId, prev, now, MessageStatus.Read);
  }

  async startDirect(user: AuthUser, otherId: string): Promise<ConversationDto> {
    if (otherId === user.id) throw badRequest('You can’t message yourself');
    const other = await this.prisma.user.findFirst({ where: { id: otherId, societyId: user.societyId, deletedAt: null } });
    if (!other) throw notFound('Resident');
    const conv = await this.ensureDirect(user.societyId, user.id, other.id);
    return this.toDto(conv, user.id);
  }

  async ensureDirect(societyId: string, a: string, b: string): Promise<ConvRow> {
    const directKey = [a, b].sort().join(':');
    const existing = await this.prisma.conversation.findUnique({ where: { directKey }, include: { members: { include: { user: true } } } });
    if (existing) return existing;
    return this.prisma.conversation.create({
      data: { societyId, type: ConversationType.DIRECT, directKey, members: { create: [{ userId: a }, { userId: b }] } },
      include: { members: { include: { user: true } } },
    });
  }

  async unreadTotal(user: AuthUser): Promise<number> {
    const memberships = await this.prisma.conversationMember.findMany({ where: { userId: user.id } });
    const counts = await Promise.all(
      memberships.map((m) =>
        this.prisma.message.count({ where: { conversationId: m.conversationId, senderId: { not: user.id }, createdAt: { gt: m.lastReadAt ?? EPOCH } } }),
      ),
    );
    return counts.reduce((a, b) => a + b, 0);
  }

  async setBlocked(user: AuthUser, otherId: string, blocked: boolean): Promise<void> {
    if (blocked) {
      await this.prisma.userBlock.upsert({
        where: { blockerId_blockedId: { blockerId: user.id, blockedId: otherId } },
        create: { blockerId: user.id, blockedId: otherId },
        update: {},
      });
    } else {
      await this.prisma.userBlock.deleteMany({ where: { blockerId: user.id, blockedId: otherId } });
    }
  }

  async report(user: AuthUser, otherId: string, reason: string): Promise<void> {
    const other = await this.prisma.user.findFirst({ where: { id: otherId, societyId: user.societyId } });
    if (!other) throw notFound('Resident');
    await this.prisma.userReport.create({ data: { societyId: user.societyId, reporterId: user.id, reportedId: otherId, reason: reason.trim() } });
  }

  /** Relays typing signals from the socket to the other members (never stored). */
  @OnEvent(DomainEvent.ChatTyping)
  async relayTyping(e: ChatTypingInEvent): Promise<void> {
    const conv = await this.prisma.conversation.findFirst({
      where: { id: e.conversationId, members: { some: { userId: e.userId } } },
      include: { members: { include: { user: true } } },
    });
    if (!conv) return;
    const me = conv.members.find((m) => m.userId === e.userId);
    this.typingAs(conv, e.userId, me?.user.name ?? '', e.typing);
  }

  typingAs(conv: ConvRow, userId: string, name: string, typing: boolean): void {
    const others = conv.members.filter((m) => m.userId !== userId).map((m) => m.userId);
    this.realtime.toUsers(others, { type: 'chat.typing', conversationId: conv.id, userId, name: name.split(' ')[0], typing });
  }

  async findMember(userId: string, conversationId: string): Promise<ConvRow> {
    const conv = await this.prisma.conversation.findFirst({
      where: { id: conversationId, members: { some: { userId } } },
      include: { members: { include: { user: true } } },
    });
    if (!conv) throw notFound('Conversation');
    return conv;
  }

  // ── Internals ───────────────────────────────────────────────────────────

  private async markDelivered(userId: string, conversationIds: string[]): Promise<void> {
    if (!conversationIds.length) return;
    const memberships = await this.prisma.conversationMember.findMany({ where: { userId, conversationId: { in: conversationIds } }, include: { conversation: true } });
    const now = new Date();
    for (const m of memberships) {
      const prev = m.lastDeliveredAt ?? EPOCH;
      if (!m.conversation.lastMessageAt || m.conversation.lastMessageAt <= prev) continue;
      await this.prisma.conversationMember.update({ where: { conversationId_userId: { conversationId: m.conversationId, userId } }, data: { lastDeliveredAt: now } });
      await this.emitStatus(m.conversationId, userId, prev, now, MessageStatus.Delivered);
    }
  }

  /** Tells senders that their messages in (from, to] were delivered to / read by `userId`. */
  private async emitStatus(conversationId: string, userId: string, from: Date, to: Date, status: MessageStatus): Promise<void> {
    const msgs = await this.prisma.message.findMany({
      where: { conversationId, senderId: { not: userId }, createdAt: { gt: from, lte: to } },
      select: { id: true, senderId: true },
    });
    const bySender = new Map<string, string[]>();
    for (const m of msgs) bySender.set(m.senderId, [...(bySender.get(m.senderId) ?? []), m.id]);
    for (const [senderId, messageIds] of bySender) {
      this.realtime.emit(room.user(senderId), { type: 'chat.status', conversationId, messageIds, status });
    }
  }

  private async isBlocked(blockerId: string, blockedId: string): Promise<boolean> {
    return !!(await this.prisma.userBlock.findUnique({ where: { blockerId_blockedId: { blockerId, blockedId } } }));
  }

  private async toDto(conv: ConvRow, meId: string): Promise<ConversationDto> {
    const me = conv.members.find((m) => m.userId === meId);
    const peerMember = conv.type === ConversationType.DIRECT ? conv.members.find((m) => m.userId !== meId) : undefined;
    const [last, unreadCount, blocked, peerFlat] = await Promise.all([
      this.prisma.message.findFirst({ where: { conversationId: conv.id }, include: { sender: true }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }),
      this.prisma.message.count({ where: { conversationId: conv.id, senderId: { not: meId }, createdAt: { gt: me?.lastReadAt ?? EPOCH } } }),
      peerMember ? this.isBlocked(meId, peerMember.userId) : Promise.resolve(false),
      peerMember?.user.flatId ? this.prisma.flat.findUnique({ where: { id: peerMember.user.flatId } }) : Promise.resolve(null),
    ]);
    const peer = peerMember?.user;
    return {
      id: conv.id,
      type: cast<TypeDto>(conv.type),
      groupKind: cast<GroupKindDto | undefined>(conv.groupKind ?? undefined),
      title: peer?.name ?? conv.title ?? 'Chat',
      subtitle: peer ? peerFlat?.label : (conv.subtitle ?? undefined),
      memberCount: conv.members.length,
      peer: peer
        ? {
            userId: peer.id,
            name: peer.name,
            flatLabel: peerFlat?.label,
            online: this.realtime.isOnline(peer.id),
            lastSeenAt: peer.lastSeenAt ? iso(peer.lastSeenAt) : undefined,
          }
        : undefined,
      lastMessage: last ? this.toMessage(last, conv, meId) : undefined,
      unreadCount,
      blocked,
    };
  }

  /** Status of the viewer's own messages comes from the other members' delivered/read times. */
  private toMessage(m: Message & { sender: User }, conv: ConvRow, meId: string): ChatMessage {
    let status = MessageStatus.Read;
    if (m.senderId === meId) {
      const others = conv.members.filter((x) => x.userId !== meId);
      if (m.createdAt <= maxDate(others.map((o) => o.lastReadAt))) status = MessageStatus.Read;
      else if (m.createdAt <= maxDate(others.map((o) => o.lastDeliveredAt))) status = MessageStatus.Delivered;
      else status = MessageStatus.Sent;
    }
    return {
      id: m.id,
      clientId: m.clientId,
      conversationId: m.conversationId,
      senderId: m.senderId,
      senderName: m.sender.name,
      kind: cast<KindDto>(m.kind),
      text: m.text ?? undefined,
      attachment: (m.attachment as ChatAttachment | null) ?? undefined,
      createdAt: iso(m.createdAt),
      status,
    };
  }

  private preview(m: ChatMessage): string {
    if (m.kind === cast<KindDto>(MessageKind.IMAGE)) return '📷 Photo';
    if (m.kind === cast<KindDto>(MessageKind.DOCUMENT)) return `📄 ${m.attachment?.name ?? 'Document'}`;
    return m.text ?? '';
  }

  /** Society id of a user (used by the dev simulation). */
  async societyOf(userId: string): Promise<string> {
    return (await this.lookup.user(userId)).societyId;
  }
}

@ApiTags('chat')
@ApiBearerAuth()
@Controller()
export class ChatController {
  constructor(private readonly chat: ChatService) {}

  @Get('conversations')
  conversations(@CurrentUser() user: AuthUser) {
    return this.chat.conversations(user);
  }

  @Get('conversations/unread-count')
  async unread(@CurrentUser() user: AuthUser): Promise<{ count: number }> {
    return { count: await this.chat.unreadTotal(user) };
  }

  @Post('conversations/direct')
  direct(@CurrentUser() user: AuthUser, @Body() dto: DirectDto) {
    return this.chat.startDirect(user, dto.userId);
  }

  @Get('conversations/:id')
  conversation(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.chat.conversation(user, id);
  }

  @Get('conversations/:id/messages')
  messages(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Query() q: PageQuery) {
    return this.chat.messages(user, id, q.before);
  }

  @Post('conversations/:id/messages')
  send(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SendDto) {
    return this.chat.send(user, id, dto);
  }

  @Post('conversations/:id/read')
  @HttpCode(204)
  read(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.chat.markRead(user.id, id);
  }

  @Put('blocks/:userId')
  @HttpCode(204)
  block(@CurrentUser() user: AuthUser, @Param('userId', ParseUUIDPipe) userId: string, @Body() dto: BlockDto) {
    return this.chat.setBlocked(user, userId, dto.blocked);
  }

  @Post('reports/:userId')
  @HttpCode(204)
  report(@CurrentUser() user: AuthUser, @Param('userId', ParseUUIDPipe) userId: string, @Body() dto: ReportDto) {
    return this.chat.report(user, userId, dto.reason);
  }
}

@Module({ controllers: [ChatController], providers: [ChatService], exports: [ChatService] })
export class ChatModule {}
