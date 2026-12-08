import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from './prisma.service';
import { RealtimeService } from './realtime/realtime.service';

export interface PushMessage {
  title: string;
  body: string;
  /** High priority wakes the device (visitor at gate, urgent notice, SOS). */
  highPriority?: boolean;
  data?: Record<string, string>;
}

/**
 * Push notifications for users who are not connected. FCM delivery plugs in here once a
 * Firebase project exists; until then pushes are logged so flows can be followed.
 * Connected users already get the realtime event, and the app shows a local notification.
 */
@Injectable()
export class PushService {
  private readonly logger = new Logger('Push');

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeService,
  ) {}

  async sendToUsers(userIds: string[], message: PushMessage): Promise<number> {
    const offline = [...new Set(userIds)].filter((id) => !this.realtime.isReallyConnected(id));
    if (!offline.length) return 0;
    const tokens = await this.prisma.deviceToken.count({ where: { userId: { in: offline } } });
    this.logger.log(
      `${message.highPriority ? '[high] ' : ''}"${message.title}" → ${offline.length} offline user(s), ${tokens} device token(s)`,
    );
    return offline.length;
  }
}
