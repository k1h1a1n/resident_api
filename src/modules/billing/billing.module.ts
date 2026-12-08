import { Body, Controller, Get, Headers, HttpCode, Module, Param, ParseUUIDPipe, Post, Put, Query, Req, Res } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { formatDateTime, formatINR, istDate } from '@rm/shared/util';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import type { Request, Response } from 'express';
import PDFDocument from 'pdfkit';
import { CurrentUser, Public, Roles } from '../../core/auth/auth.decorators';
import { conflict, notFound } from '../../core/errors';
import { dateOnly, iso, opt, toDateColumn } from '../../core/mappers';
import { PrismaService } from '../../core/prisma.service';
import type { AuthUser } from '../../core/request-context';
import { PaymentMethod, Role } from '../../generated/prisma/client';
import { BillingService } from './billing.service';

class CreateOrderDto {
  @IsUUID() billId!: string;
  @IsEnum(PaymentMethod) method!: PaymentMethod;
}

class ManualPaymentDto {
  @IsUUID() billId!: string;
  @IsEnum(PaymentMethod) method!: PaymentMethod;
  @IsString() @MaxLength(60) reference!: string;
}

class OfflinePaymentDto {
  @IsUUID() flatId!: string;
  @IsIn([PaymentMethod.CASH, PaymentMethod.CHEQUE]) method!: PaymentMethod;
  @IsOptional() @IsString() @MaxLength(60) reference?: string;
}

class ReverseDto {
  @IsString() @Length(3, 300) reason!: string;
}

class GenerateDto {
  @IsOptional() @Matches(/^\d{4}-\d{2}$/) period?: string;
}

class FixedChargeDto {
  @IsString() @Length(1, 60) label!: string;
  @IsInt() @Min(0) amountPaise!: number;
}

class BillingRuleDto {
  @IsInt() @Min(0) @Max(100_000) ratePerSqftPaise!: number;
  @IsArray() @ArrayMaxSize(10) @ValidateNested({ each: true }) @Type(() => FixedChargeDto) fixedCharges!: FixedChargeDto[];
  @IsInt() @Min(1) @Max(28) dueDay!: number;
  @IsInt() @Min(0) lateFeePaise!: number;
  @IsInt() @Min(0) @Max(60) graceDays!: number;
}

class ExpenseDto {
  @IsString() @Length(2, 40) category!: string;
  @IsString() @Length(2, 80) vendor!: string;
  @IsInt() @Min(1) amountPaise!: number;
  @IsDateString() spentOn!: string;
  @IsOptional() @IsString() @MaxLength(500) billPhotoUrl?: string;
  @IsOptional() @IsString() @MaxLength(500) notes?: string;
}

@ApiTags('billing')
@ApiBearerAuth()
@Controller()
export class BillingController {
  constructor(
    private readonly billing: BillingService,
    private readonly prisma: PrismaService,
  ) {}

  @Get('bills')
  bills(@CurrentUser() user: AuthUser) {
    return this.billing.bills(user);
  }

  @Get('bills/summary')
  summary(@CurrentUser() user: AuthUser) {
    return this.billing.summary(user);
  }

  @Get('bills/:id')
  bill(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.billing.bill(user, id);
  }

  @Roles(Role.RESIDENT)
  @Post('payments/orders')
  createOrder(@CurrentUser() user: AuthUser, @Body() dto: CreateOrderDto) {
    return this.billing.createOrder(user, dto.billId, dto.method);
  }

  @Roles(Role.RESIDENT)
  @Post('payments/:id/dev-confirm')
  @HttpCode(200)
  devConfirm(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.billing.devConfirm(user, id);
  }

  /** Razorpay webhook (configure in the Razorpay dashboard: payment.captured, order.paid). */
  @Public()
  @Post('payments/webhook')
  @HttpCode(200)
  webhook(@Req() req: RawBodyRequest<Request>, @Headers('x-razorpay-signature') signature?: string) {
    return this.billing.handleWebhook(req.rawBody, signature);
  }

  @Get('payments')
  payments(@CurrentUser() user: AuthUser) {
    return this.billing.payments(user);
  }

  @Get('payments/:id')
  payment(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.billing.payment(user, id);
  }

  @Get('payments/:id/receipt.pdf')
  async receipt(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Res() res: Response): Promise<void> {
    const { payment: p, society } = await this.billing.paymentForReceipt(user, id);
    // The built-in PDF fonts have no ₹ glyph.
    const rupees = (paise: number) => formatINR(paise, { decimals: true }).replace('₹', 'Rs. ');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="receipt-${p.receiptNo.replace(/\//g, '-')}.pdf"`);
    const doc = new PDFDocument({ size: 'A5', margin: 36 });
    doc.pipe(res);
    doc.fontSize(15).font('Helvetica-Bold').text(society.name, { align: 'center' });
    doc.fontSize(9).font('Helvetica').fillColor('#555').text(`${society.address}, ${society.city}`, { align: 'center' });
    doc.moveDown(1.2).fillColor('#0e7c7b').fontSize(12).font('Helvetica-Bold').text('PAYMENT RECEIPT', { align: 'center' });
    doc.moveDown(0.6).fillColor('#111').fontSize(20).text(rupees(p.amountPaise), { align: 'center' });
    doc.moveDown(1).fontSize(10).font('Helvetica');
    const rows: [string, string][] = [
      ['Receipt no.', p.receiptNo],
      ['Date', formatDateTime(p.paidAt)],
      ['Flat', p.flatLabel],
      ['Towards', `${p.periodLabel} maintenance`],
      ['Paid by', p.paidBy],
      ['Method', p.method.replace('_', ' ')],
      ['Reference', p.reference],
    ];
    for (const [k, v] of rows) {
      const y = doc.y;
      doc.fillColor('#666').text(k, 36, y, { width: 120 });
      doc.fillColor('#111').text(v, 160, y, { width: doc.page.width - 196, align: 'right' });
      doc.moveDown(0.5);
    }
    doc.moveDown(1).fontSize(8).fillColor('#888').text('Computer-generated receipt. No signature required.', 36, doc.y, { align: 'center' });
    doc.end();
  }

  // ── Committee (treasurer) ───────────────────────────────────────────────

  @Roles(Role.COMMITTEE)
  @Post('payments/manual')
  manual(@CurrentUser() user: AuthUser, @Body() dto: ManualPaymentDto) {
    return this.billing.recordManual(user, dto.billId, dto.method, dto.reference);
  }

  /** Cash or a cheque received at the office for all of a flat's unpaid bills (one receipt per bill). */
  @Roles(Role.COMMITTEE)
  @Post('payments/offline')
  @HttpCode(200)
  offline(@CurrentUser() user: AuthUser, @Body() dto: OfflinePaymentDto) {
    return this.billing.recordOfflineForFlat(user, dto.flatId, dto.method, dto.reference);
  }

  @Roles(Role.COMMITTEE)
  @Post('payments/:id/reverse')
  @HttpCode(200)
  reverse(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReverseDto) {
    return this.billing.reverse(user, id, dto.reason);
  }

  @Roles(Role.COMMITTEE)
  @Get('billing/rule')
  rule(@CurrentUser() user: AuthUser) {
    return this.billing.rule(user.societyId);
  }

  @Roles(Role.COMMITTEE)
  @Put('billing/rule')
  replaceRule(@CurrentUser() user: AuthUser, @Body() dto: BillingRuleDto) {
    return this.billing.replaceRule(user, { ...dto, fixedCharges: dto.fixedCharges.map((c) => ({ label: c.label, amountPaise: c.amountPaise })) });
  }

  @Roles(Role.COMMITTEE)
  @Get('billing/cycles')
  cycles(@CurrentUser() user: AuthUser) {
    return this.billing.cycles(user.societyId);
  }

  @Roles(Role.COMMITTEE)
  @Post('billing/generate')
  @HttpCode(200)
  generate(@CurrentUser() user: AuthUser, @Body() dto: GenerateDto) {
    return this.billing.generate(user.societyId, dto.period ?? istDate().slice(0, 7), user.id);
  }

  @Roles(Role.COMMITTEE)
  @Get('expenses')
  async expenses(@CurrentUser() user: AuthUser, @Query('month') month?: string) {
    const rows = await this.prisma.expense.findMany({
      where: {
        societyId: user.societyId,
        ...(month && /^\d{4}-\d{2}$/.test(month)
          ? { spentOn: { gte: toDateColumn(`${month}-01`), lt: toDateColumn(nextMonth(month)) } }
          : {}),
      },
      orderBy: { spentOn: 'desc' },
      take: 200,
    });
    return rows.map((e) => ({
      id: e.id,
      category: e.category,
      vendor: e.vendor,
      amountPaise: e.amountPaise,
      spentOn: dateOnly(e.spentOn),
      billPhotoUrl: opt(e.billPhotoUrl),
      notes: opt(e.notes),
      voided: !!e.voidedAt,
      voidReason: opt(e.voidReason),
      createdAt: iso(e.createdAt),
    }));
  }

  @Roles(Role.COMMITTEE)
  @Post('expenses')
  async addExpense(@CurrentUser() user: AuthUser, @Body() dto: ExpenseDto) {
    const e = await this.prisma.tx((tx) =>
      tx.expense.create({
        data: { societyId: user.societyId, ...dto, spentOn: toDateColumn(dto.spentOn.slice(0, 10)), createdById: user.id },
      }),
    );
    return { id: e.id };
  }

  /** Expenses are voided (with a reason), never deleted. */
  @Roles(Role.COMMITTEE)
  @Post('expenses/:id/void')
  @HttpCode(200)
  async voidExpense(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReverseDto) {
    const e = await this.prisma.expense.findFirst({ where: { id, societyId: user.societyId } });
    if (!e) throw notFound('Expense');
    if (e.voidedAt) throw conflict('Already voided');
    await this.prisma.tx((tx) => tx.expense.update({ where: { id }, data: { voidedAt: new Date(), voidReason: dto.reason } }));
    return { id, voided: true };
  }
}

function nextMonth(month: string): string {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m, 1));
  return d.toISOString().slice(0, 10);
}

@Module({ controllers: [BillingController], providers: [BillingService], exports: [BillingService] })
export class BillingModule {}
