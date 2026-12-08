import { Global, Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { AppConfig } from '../config/app-config';
import { PrismaService } from './prisma.service';
import { PushService } from './push.service';
import { RealtimeGateway } from './realtime/realtime.gateway';
import { RealtimeService } from './realtime/realtime.service';
import { SocietyLookup } from './society-lookup.service';

/** Shared infrastructure available to every feature module. */
@Global()
@Module({
  imports: [
    JwtModule.registerAsync({
      global: true,
      inject: [AppConfig],
      useFactory: (config: AppConfig) => ({
        secret: config.jwtAccessSecret,
        signOptions: { expiresIn: config.accessTtlSec },
      }),
    }),
  ],
  providers: [AppConfig, PrismaService, RealtimeService, RealtimeGateway, PushService, SocietyLookup],
  exports: [AppConfig, PrismaService, RealtimeService, PushService, SocietyLookup],
})
export class CoreModule {}
