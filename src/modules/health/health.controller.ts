import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Public } from '../../core/auth/auth.decorators';
import { PrismaService } from '../../core/prisma.service';

@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(private readonly prisma: PrismaService) {}

  @Public()
  @Get()
  async health(): Promise<{ status: 'ok' | 'degraded'; db: 'up' | 'down'; time: string }> {
    const db = await this.prisma.$queryRaw`SELECT 1`.then(() => 'up' as const).catch(() => 'down' as const);
    return { status: db === 'up' ? 'ok' : 'degraded', db, time: new Date().toISOString() };
  }
}
