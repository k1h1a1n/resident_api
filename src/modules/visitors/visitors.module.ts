import { Body, Controller, Delete, Get, HttpCode, Module, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Roles } from '../../core/auth/auth.decorators';
import type { AuthUser } from '../../core/request-context';
import { Role } from '../../generated/prisma/client';
import {
  CreatePreApprovalDto,
  CreateVisitorDto,
  DailyHelpMoveDto,
  DecisionDto,
  VerifyCodeDto,
  VisitorQueryDto,
} from './visitors.dto';
import { VisitorsService } from './visitors.service';

@ApiTags('visitors')
@ApiBearerAuth()
@Controller()
export class VisitorsController {
  constructor(private readonly visitors: VisitorsService) {}

  @Get('visitors')
  list(@CurrentUser() user: AuthUser, @Query() q: VisitorQueryDto) {
    return this.visitors.list(user, q);
  }

  @Get('visitors/pending')
  pending(@CurrentUser() user: AuthUser) {
    return this.visitors.pending(user);
  }

  @Get('visitors/:id')
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.visitors.get(user, id);
  }

  @Roles(Role.GUARD)
  @Post('visitors')
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateVisitorDto) {
    return this.visitors.create(user, dto);
  }

  @Roles(Role.RESIDENT)
  @Post('visitors/:id/decision')
  @HttpCode(200)
  respond(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DecisionDto) {
    return this.visitors.respond(user, id, dto.decision);
  }

  @Roles(Role.GUARD)
  @Post('visitors/:id/check-in')
  @HttpCode(200)
  checkIn(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.visitors.checkIn(user, id);
  }

  @Roles(Role.GUARD)
  @Post('visitors/:id/check-out')
  @HttpCode(200)
  checkOut(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.visitors.checkOut(user, id);
  }

  @Get('pre-approvals')
  preApprovals(@CurrentUser() user: AuthUser) {
    return this.visitors.preApprovals(user);
  }

  @Roles(Role.RESIDENT)
  @Post('pre-approvals')
  createPreApproval(@CurrentUser() user: AuthUser, @Body() dto: CreatePreApprovalDto) {
    return this.visitors.createPreApproval(user, dto);
  }

  @Roles(Role.RESIDENT)
  @Delete('pre-approvals/:id')
  @HttpCode(204)
  cancelPreApproval(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.visitors.cancelPreApproval(user, id);
  }

  @Roles(Role.GUARD)
  @Post('pre-approvals/verify')
  @HttpCode(200)
  verify(@CurrentUser() user: AuthUser, @Body() dto: VerifyCodeDto) {
    return this.visitors.verifyCode(user, dto.code);
  }

  @Roles(Role.GUARD)
  @Post('pre-approvals/:id/admit')
  @HttpCode(200)
  admit(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.visitors.admitPreApproved(user, id);
  }

  @Get('daily-help')
  dailyHelp(@CurrentUser() user: AuthUser) {
    return this.visitors.dailyHelp(user);
  }

  @Roles(Role.GUARD)
  @Post('daily-help/:id/movements')
  @HttpCode(200)
  move(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DailyHelpMoveDto) {
    return this.visitors.markDailyHelp(user, id, dto.direction);
  }
}

@Module({ controllers: [VisitorsController], providers: [VisitorsService], exports: [VisitorsService] })
export class VisitorsModule {}
