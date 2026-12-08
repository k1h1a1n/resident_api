import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { ClsService } from 'nestjs-cls';
import { AppConfig } from '../config/app-config';
import { Prisma, PrismaClient } from '../generated/prisma/client';
import { dbPoolConfig } from './db-connection';
import { AppCls } from './request-context';

export type Tx = Prisma.TransactionClient;

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor(
    config: AppConfig,
    private readonly cls: ClsService<AppCls>,
  ) {
    super({ adapter: new PrismaPg(dbPoolConfig(config.databaseUrl, config.dbIamAuth)) });
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }

  /**
   * Interactive transaction that tells the audit trigger who is acting, so changes to
   * audited tables (billing, payments, votes, members…) are attributed. Use it for every
   * write to an audited table. `actorId` overrides the request user (jobs, simulations).
   */
  tx<T>(fn: (tx: Tx) => Promise<T>, actorId?: string | null): Promise<T> {
    const cls = this.cls.isActive() ? this.cls : null;
    const actor = actorId === undefined ? (cls?.get('user')?.id ?? null) : actorId;
    const requestId = cls?.get('requestId') ?? null;
    const ip = cls?.get('ip') ?? null;
    return this.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT set_config('app.actor_id', ${actor ?? ''}, true),
                                  set_config('app.request_id', ${requestId ?? ''}, true),
                                  set_config('app.ip', ${ip ?? ''}, true)`;
        return fn(tx);
      },
      { timeout: 15_000 },
    );
  }
}
