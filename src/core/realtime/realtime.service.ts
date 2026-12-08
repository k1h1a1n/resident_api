import { Injectable, Logger } from '@nestjs/common';
import type { RealtimeEvent } from '@rm/shared/domain';
import type { RemoteSocket, Server } from 'socket.io';
import { AuthUser } from '../request-context';

type Rooms = { user: string; flat: string; guards: string; committee: string; society: string; poll: string };

export const room: { [K in keyof Rooms]: (id: string) => string } = {
  user: (id) => `user:${id}`,
  flat: (id) => `flat:${id}`,
  guards: (societyId) => `guards:${societyId}`,
  committee: (societyId) => `committee:${societyId}`,
  society: (societyId) => `society:${societyId}`,
  poll: (id) => `poll:${id}`,
};

export interface SocketData {
  user: AuthUser;
}

/** Server → client events: everything goes out on "event" as a RealtimeEvent. */
export interface ServerEvents {
  event: (payload: RealtimeEvent) => void;
}

/**
 * Pushes RealtimeEvents (the same union the app already consumes) to Socket.IO rooms.
 * Every event goes out on the single "event" channel.
 */
@Injectable()
export class RealtimeService {
  private readonly logger = new Logger('Realtime');
  private server?: Server;
  /** userId → connected socket ids. */
  private readonly online = new Map<string, Set<string>>();
  /** Users treated as online by the dev simulation (seeded neighbours). */
  readonly simulatedOnline = new Set<string>();

  attach(server: Server): void {
    this.server = server;
  }

  emit(rooms: string | string[], event: RealtimeEvent): void {
    const targets = (Array.isArray(rooms) ? rooms : [rooms]).filter(Boolean);
    if (!this.server || !targets.length) return;
    this.server.to(targets).emit('event', event);
  }

  toUsers(userIds: string[], event: RealtimeEvent): void {
    this.emit([...new Set(userIds)].map(room.user), event);
  }

  /** Sockets currently in a room (used for per-viewer poll results). */
  async socketsIn(roomName: string): Promise<RemoteSocket<ServerEvents, SocketData>[]> {
    if (!this.server) return [];
    return (await this.server.in(roomName).fetchSockets()) as unknown as RemoteSocket<ServerEvents, SocketData>[];
  }

  connected(userId: string, socketId: string): void {
    const set = this.online.get(userId) ?? new Set<string>();
    set.add(socketId);
    this.online.set(userId, set);
  }

  /** Returns true when the user has no sockets left. */
  disconnected(userId: string, socketId: string): boolean {
    const set = this.online.get(userId);
    set?.delete(socketId);
    if (set && set.size === 0) this.online.delete(userId);
    return !this.online.has(userId);
  }

  isOnline(userId: string): boolean {
    return this.online.has(userId) || this.simulatedOnline.has(userId);
  }

  isReallyConnected(userId: string): boolean {
    return this.online.has(userId);
  }

  log(message: string): void {
    this.logger.debug(message);
  }
}
