import { Injectable } from '@nestjs/common';
import { Flat, Occupancy, Role, User, Wing } from '../generated/prisma/client';
import { notFound } from './errors';
import { PrismaService, Tx } from './prisma.service';

/** Small lookups shared by feature modules (always scoped by society). */
@Injectable()
export class SocietyLookup {
  constructor(private readonly prisma: PrismaService) {}

  async user(id: string): Promise<User> {
    const user = await this.prisma.user.findFirst({ where: { id, deletedAt: null } });
    if (!user) throw notFound('User');
    return user;
  }

  async flat(societyId: string, flatId: string | undefined): Promise<Flat & { wing: Wing }> {
    if (!flatId) throw notFound('Flat');
    const flat = await this.prisma.flat.findFirst({ where: { id: flatId, societyId }, include: { wing: true } });
    if (!flat) throw notFound('Flat');
    return flat;
  }

  /** Residents (with app accounts) living in a flat. */
  async residentsOf(flatId: string): Promise<User[]> {
    return this.prisma.user.findMany({
      where: { flatId, deletedAt: null, roles: { has: Role.RESIDENT } },
      orderBy: [{ residentType: 'asc' }, { createdAt: 'asc' }],
    });
  }

  async residentIdsOf(flatIds: string[]): Promise<string[]> {
    const users = await this.prisma.user.findMany({
      where: { flatId: { in: flatIds }, deletedAt: null, roles: { has: Role.RESIDENT } },
      select: { id: true },
    });
    return users.map((u) => u.id);
  }

  async idsWithRole(societyId: string, role: Role): Promise<string[]> {
    const users = await this.prisma.user.findMany({
      where: { societyId, deletedAt: null, roles: { has: role } },
      select: { id: true },
    });
    return users.map((u) => u.id);
  }

  async occupiedFlatCount(societyId: string): Promise<number> {
    return this.prisma.flat.count({ where: { societyId, occupancy: { not: Occupancy.VACANT } } });
  }

  async flatCount(societyId: string): Promise<number> {
    return this.prisma.flat.count({ where: { societyId } });
  }

  /** Atomically increments a per-society sequence and returns the new value. */
  async next(tx: Tx, societyId: string, key: string, start: number): Promise<number> {
    const row = await tx.counter.upsert({
      where: { societyId_key: { societyId, key } },
      create: { societyId, key, value: start },
      update: { value: { increment: 1 } },
    });
    return row.value;
  }
}
