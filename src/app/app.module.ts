import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { ClsModule } from 'nestjs-cls';
import { LoggerModule } from 'nestjs-pino';
import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import { AllExceptionsFilter } from '../core/all-exceptions.filter';
import { AuthGuard } from '../core/auth/auth.guard';
import { CoreModule } from '../core/core.module';
import { AuthModule } from '../modules/auth/auth.module';
import { BillingModule } from '../modules/billing/billing.module';
import { ChatModule } from '../modules/chat/chat.module';
import { CommitteeModule } from '../modules/committee/committee.module';
import { ComplaintsModule } from '../modules/complaints/complaints.module';
import { DevModule } from '../modules/dev/dev.module';
import { DirectoryModule } from '../modules/directory/directory.module';
import { FilesModule } from '../modules/files/files.module';
import { HealthController } from '../modules/health/health.controller';
import { NoticesModule } from '../modules/notices/notices.module';
import { PollsModule } from '../modules/polls/polls.module';
import { SocietyModule } from '../modules/society/society.module';
import { SosModule } from '../modules/sos/sos.module';
import { VisitorsModule } from '../modules/visitors/visitors.module';

const isProd = process.env['NODE_ENV'] === 'production';
// Human-readable logs for local development; JSON (one line per entry) in production and in containers (LOG_PRETTY=false).
const prettyLogs = !isProd && process.env['LOG_PRETTY'] !== 'false';

@Module({
  imports: [
    LoggerModule.forRoot({
      pinoHttp: {
        level: process.env['LOG_LEVEL'] ?? (isProd ? 'info' : 'debug'),
        genReqId: (req) => (req.headers['x-request-id'] as string | undefined) ?? randomUUID(),
        autoLogging: { ignore: (req) => req.url === '/api/v1/health' },
        redact: ['req.headers.authorization', 'req.headers.cookie'],
        transport: !prettyLogs ? undefined : { target: 'pino-pretty', options: { singleLine: true, translateTime: 'HH:MM:ss', ignore: 'pid,hostname,req.headers,res.headers' } },
      },
    }),
    ClsModule.forRoot({
      global: true,
      middleware: {
        mount: true,
        generateId: true,
        idGenerator: (req: Request) => (req.headers['x-request-id'] as string | undefined) ?? randomUUID(),
        setup: (cls, req: Request) => {
          cls.set('requestId', cls.getId());
          cls.set('ip', req.ip);
        },
      },
    }),
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 300 }]),
    ScheduleModule.forRoot(),
    EventEmitterModule.forRoot(),
    CoreModule,
    AuthModule,
    SocietyModule,
    NoticesModule,
    VisitorsModule,
    BillingModule,
    PollsModule,
    DirectoryModule,
    ComplaintsModule,
    SosModule,
    CommitteeModule,
    ChatModule,
    FilesModule,
    DevModule,
  ],
  controllers: [HealthController],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
})
export class AppModule {}
