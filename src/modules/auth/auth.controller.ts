import { Body, Controller, Delete, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { OtpRequestResult, Session } from '@rm/shared/domain';
import { IsIn, IsOptional, IsString, Length, Matches } from 'class-validator';
import type { Request } from 'express';
import { CurrentUser, Public } from '../../core/auth/auth.decorators';
import { PrismaService } from '../../core/prisma.service';
import type { AuthUser } from '../../core/request-context';
import { AuthService, TokenPair } from './auth.service';

/**
 * OTP requests per minute per client address. The demo app sends one per role switch, so
 * development raises it with OTP_REQUESTS_PER_MIN (read at import time; env-bootstrap runs first).
 */
const OTP_PER_MIN = Math.max(1, Number(process.env['OTP_REQUESTS_PER_MIN']) || 5);

class RequestOtpDto {
  @IsString()
  @Length(8, 20)
  phone!: string;
}

class VerifyOtpDto extends RequestOtpDto {
  @Matches(/^\d{6}$/, { message: 'Enter the 6-digit code' })
  otp!: string;
}

class RefreshDto {
  @IsString()
  @Length(20, 200)
  refreshToken!: string;
}

class LogoutDto {
  @IsOptional()
  @IsString()
  refreshToken?: string;
}

class DeviceTokenDto {
  @IsString()
  @Length(10, 4096)
  token!: string;

  @IsIn(['android', 'ios', 'web'])
  platform!: string;
}

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public()
  @Throttle({ default: { limit: OTP_PER_MIN, ttl: 60_000 } })
  @Post('otp/request')
  @HttpCode(200)
  requestOtp(@Body() dto: RequestOtpDto, @Req() req: Request): Promise<OtpRequestResult> {
    return this.auth.requestOtp(dto.phone, req.ip);
  }

  @Public()
  @Throttle({ default: { limit: Math.max(10, OTP_PER_MIN), ttl: 60_000 } })
  @Post('otp/verify')
  @HttpCode(200)
  verifyOtp(@Body() dto: VerifyOtpDto, @Req() req: Request): Promise<Session> {
    return this.auth.verifyOtp(dto.phone, dto.otp, req.get('user-agent'));
  }

  @Public()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('refresh')
  @HttpCode(200)
  refresh(@Body() dto: RefreshDto, @Req() req: Request): Promise<TokenPair> {
    return this.auth.refresh(dto.refreshToken, req.get('user-agent'));
  }

  @Public()
  @Post('logout')
  @HttpCode(204)
  logout(@Body() dto: LogoutDto): Promise<void> {
    return this.auth.logout(dto.refreshToken);
  }

  @ApiBearerAuth()
  @Get('me')
  me(@CurrentUser() user: AuthUser) {
    return this.auth.me(user);
  }
}

/** Device tokens for push notifications (FCM). */
@ApiTags('devices')
@ApiBearerAuth()
@Controller('devices')
export class DevicesController {
  constructor(private readonly prisma: PrismaService) {}

  @Post()
  @HttpCode(204)
  async register(@CurrentUser() user: AuthUser, @Body() dto: DeviceTokenDto): Promise<void> {
    await this.prisma.deviceToken.upsert({
      where: { token: dto.token },
      create: { userId: user.id, token: dto.token, platform: dto.platform },
      update: { userId: user.id, platform: dto.platform },
    });
  }

  @Delete(':token')
  @HttpCode(204)
  async remove(@CurrentUser() user: AuthUser, @Param('token') token: string): Promise<void> {
    await this.prisma.deviceToken.deleteMany({ where: { token, userId: user.id } });
  }
}
