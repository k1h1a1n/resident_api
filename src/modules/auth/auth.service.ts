import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { OtpRequestResult, Session } from '@rm/shared/domain';
import { maskIndianPhone, normalizeIndianPhone } from '@rm/shared/util';
import { randomInt, randomUUID } from 'node:crypto';
import { AppConfig } from '../../config/app-config';
import { AccessClaims, randomToken, safeEqual, sha256 } from '../../core/auth/tokens';
import { AppError, badRequest, tooMany, unauthorized } from '../../core/errors';
import { toFlatDto, toSocietyDto, toUserDto } from '../../core/mappers';
import { PrismaService } from '../../core/prisma.service';
import { AuthUser } from '../../core/request-context';
import { SocietyLookup } from '../../core/society-lookup.service';
import type { User } from '../../generated/prisma/client';

const OTP_TTL_MS = 5 * 60_000;
const OTP_MAX_ATTEMPTS = 5;
const OTP_MAX_PER_WINDOW = 5;
const OTP_WINDOW_MS = 10 * 60_000;
const RESEND_AFTER_SEC = 30;

export interface TokenPair {
  token: string;
  refreshToken: string;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger('Auth');

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: AppConfig,
    private readonly lookup: SocietyLookup,
  ) {}

  async requestOtp(rawPhone: string, ip?: string): Promise<OtpRequestResult> {
    const user = await this.findUser(rawPhone);
    const since = new Date(Date.now() - OTP_WINDOW_MS);
    // The per-number limit protects real SMS delivery; with the fixed dev code nothing is sent.
    if (!this.config.otpDevCode) {
      const recent = await this.prisma.otpRequest.count({ where: { phone: user.phone, createdAt: { gte: since } } });
      if (recent >= OTP_MAX_PER_WINDOW) throw tooMany('Too many codes requested. Please wait a few minutes.');
    }

    const code = this.config.otpDevCode ?? String(randomInt(0, 1_000_000)).padStart(6, '0');
    await this.prisma.otpRequest.create({
      data: { phone: user.phone, codeHash: this.hashOtp(user.phone, code), expiresAt: new Date(Date.now() + OTP_TTL_MS), ip },
    });
    // SMS gateway goes here (MSG91/Twilio). In development the code is logged instead.
    this.logger.log(`OTP for ${maskIndianPhone(user.phone)}: ${this.config.isProduction ? '******' : code}`);
    return { maskedPhone: maskIndianPhone(user.phone), resendAfterSec: RESEND_AFTER_SEC };
  }

  async verifyOtp(rawPhone: string, otp: string, userAgent?: string): Promise<Session> {
    const user = await this.findUser(rawPhone);
    const request = await this.prisma.otpRequest.findFirst({
      where: { phone: user.phone, consumedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    });
    if (!request) throw unauthorized('This code has expired. Request a new one.');
    if (request.attempts >= OTP_MAX_ATTEMPTS) throw tooMany('Too many wrong attempts. Request a new code.');
    if (!safeEqual(request.codeHash, this.hashOtp(user.phone, otp.trim()))) {
      await this.prisma.otpRequest.update({ where: { id: request.id }, data: { attempts: { increment: 1 } } });
      throw unauthorized('Incorrect OTP. Please check and try again.');
    }
    await this.prisma.otpRequest.update({ where: { id: request.id }, data: { consumedAt: new Date() } });
    const tokens = await this.issueTokens(user, randomUUID(), userAgent);
    return { ...tokens, ...(await this.sessionData(user)) };
  }

  /** Rotates a refresh token. Reusing an already-rotated token revokes the whole login. */
  async refresh(refreshToken: string, userAgent?: string): Promise<TokenPair> {
    const row = await this.prisma.refreshToken.findUnique({ where: { tokenHash: this.hashRefresh(refreshToken) } });
    if (!row) throw unauthorized();
    if (row.revokedAt) {
      await this.prisma.refreshToken.updateMany({ where: { familyId: row.familyId, revokedAt: null }, data: { revokedAt: new Date() } });
      this.logger.warn(`Refresh token reuse detected for user ${row.userId}; session revoked`);
      throw unauthorized();
    }
    if (row.expiresAt <= new Date()) throw unauthorized();
    const user = await this.prisma.user.findFirst({ where: { id: row.userId, deletedAt: null } });
    if (!user) throw unauthorized();
    const tokens = await this.issueTokens(user, row.familyId, userAgent);
    const next = await this.prisma.refreshToken.findUnique({ where: { tokenHash: this.hashRefresh(tokens.refreshToken) } });
    await this.prisma.refreshToken.update({ where: { id: row.id }, data: { revokedAt: new Date(), replacedById: next?.id } });
    return tokens;
  }

  async logout(refreshToken?: string): Promise<void> {
    if (!refreshToken) return;
    await this.prisma.refreshToken.updateMany({
      where: { tokenHash: this.hashRefresh(refreshToken), revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async me(auth: AuthUser): Promise<Omit<Session, 'token' | 'refreshToken'>> {
    return this.sessionData(await this.lookup.user(auth.id));
  }

  private async sessionData(user: User): Promise<Omit<Session, 'token' | 'refreshToken'>> {
    const society = await this.prisma.society.findUniqueOrThrow({ where: { id: user.societyId } });
    const flat = user.flatId
      ? await this.prisma.flat.findUnique({ where: { id: user.flatId }, include: { wing: true } })
      : null;
    return {
      user: toUserDto(user),
      society: toSocietyDto(society, await this.lookup.flatCount(society.id)),
      flat: flat ? toFlatDto(flat) : undefined,
    };
  }

  private async issueTokens(user: User, familyId: string, userAgent?: string): Promise<TokenPair> {
    const claims: AccessClaims = {
      sub: user.id,
      sid: user.societyId,
      name: user.name,
      roles: user.roles,
      fid: user.flatId ?? undefined,
      rt: user.residentType ?? undefined,
    };
    const token = await this.jwt.signAsync(claims);
    const refreshToken = randomToken();
    await this.prisma.refreshToken.create({
      data: {
        userId: user.id,
        familyId,
        tokenHash: this.hashRefresh(refreshToken),
        expiresAt: new Date(Date.now() + this.config.refreshTtlDays * 86_400_000),
        userAgent: userAgent?.slice(0, 200),
      },
    });
    return { token, refreshToken };
  }

  private async findUser(rawPhone: string): Promise<User> {
    const phone = normalizeIndianPhone(rawPhone ?? '');
    if (!phone) throw badRequest('Enter a valid 10-digit mobile number');
    const user = await this.prisma.user.findFirst({ where: { phone, deletedAt: null } });
    if (!user) {
      throw new AppError(
        HttpStatus.NOT_FOUND,
        "This number isn't registered with any society on Nestora. Ask your society office to add you.",
      );
    }
    return user;
  }

  private hashOtp(phone: string, code: string): string {
    return sha256(`${this.config.refreshPepper}:otp:${phone}:${code}`);
  }

  private hashRefresh(token: string): string {
    return sha256(`${this.config.refreshPepper}:refresh:${token}`);
  }
}
