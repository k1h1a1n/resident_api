import { Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
} from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';
import { Role } from '../../generated/prisma/client';
import { AccessClaims, claimsToUser } from '../auth/tokens';
import { DomainEvent, PollRoomJoinedEvent, ChatTypingInEvent } from '../events';
import { PrismaService } from '../prisma.service';
import { AuthUser } from '../request-context';
import { RealtimeService, room } from './realtime.service';

const origins =
  process.env['NODE_ENV'] === 'production' ? (process.env['CORS_ORIGINS'] ?? '').split(',').map((o) => o.trim()) : true;

/**
 * Socket.IO entry point. Clients connect with { auth: { token } } and are placed in rooms:
 * user, society, flat, guards (guards), committee (committee members); polls on demand.
 */
@WebSocketGateway({ cors: { origin: origins }, path: '/socket.io' })
export class RealtimeGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger('Realtime');

  constructor(
    private readonly jwt: JwtService,
    private readonly realtime: RealtimeService,
    private readonly prisma: PrismaService,
    private readonly events: EventEmitter2,
  ) {}

  afterInit(server: Server): void {
    this.realtime.attach(server);
  }

  async handleConnection(socket: Socket): Promise<void> {
    const token = (socket.handshake.auth as { token?: string } | undefined)?.token;
    let user: AuthUser;
    try {
      user = claimsToUser(await this.jwt.verifyAsync<AccessClaims>(token ?? ''));
    } catch {
      socket.emit('auth_error', { message: 'Session expired' });
      socket.disconnect(true);
      return;
    }
    socket.data = { user };
    const rooms = [room.user(user.id), room.society(user.societyId)];
    if (user.flatId) rooms.push(room.flat(user.flatId));
    if (user.roles.includes(Role.GUARD)) rooms.push(room.guards(user.societyId));
    if (user.roles.includes(Role.COMMITTEE)) rooms.push(room.committee(user.societyId));
    await socket.join(rooms);
    this.realtime.connected(user.id, socket.id);
  }

  async handleDisconnect(socket: Socket): Promise<void> {
    const user = (socket.data as { user?: AuthUser } | undefined)?.user;
    if (!user) return;
    if (this.realtime.disconnected(user.id, socket.id)) {
      await this.prisma.user.update({ where: { id: user.id }, data: { lastSeenAt: new Date() } }).catch(() => undefined);
    }
  }

  @SubscribeMessage('poll.join')
  async joinPoll(@ConnectedSocket() socket: Socket, @MessageBody() body: { pollId?: string }): Promise<void> {
    const user = (socket.data as { user?: AuthUser }).user;
    if (!user || !body?.pollId) return;
    const poll = await this.prisma.poll.findFirst({ where: { id: body.pollId, societyId: user.societyId }, select: { id: true } });
    if (!poll) return;
    await socket.join(room.poll(poll.id));
    this.events.emit(DomainEvent.PollRoomJoined, { pollId: poll.id, societyId: user.societyId } satisfies PollRoomJoinedEvent);
  }

  @SubscribeMessage('poll.leave')
  async leavePoll(@ConnectedSocket() socket: Socket, @MessageBody() body: { pollId?: string }): Promise<void> {
    if (body?.pollId) await socket.leave(room.poll(body.pollId));
  }

  @SubscribeMessage('chat.typing')
  typing(@ConnectedSocket() socket: Socket, @MessageBody() body: { conversationId?: string; typing?: boolean }): void {
    const user = (socket.data as { user?: AuthUser }).user;
    if (!user || !body?.conversationId) return;
    this.events.emit(DomainEvent.ChatTyping, {
      userId: user.id,
      conversationId: body.conversationId,
      typing: !!body.typing,
    } satisfies ChatTypingInEvent);
  }
}
