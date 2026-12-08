import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import type { Bill as BillDto, BillCycle, BillingSummary, LateFeeRule, Payment as PaymentDto, PaymentMethod as MethodDto } from '@rm/shared/domain';
import { BillStatus } from '@rm/shared/domain';
import { billStatusFor, billTotal, istDate, lateFeeFor, maintenanceFor, outstandingTotal } from '@rm/shared/util';
import { createHmac, randomBytes } from 'node:crypto';
import { AppConfig } from '../../config/app-config';
import { safeEqual } from '../../core/auth/tokens';
import { badRequest, conflict, notFound, unauthorized } from '../../core/errors';
import { cast, dateOnly, iso, opt, toDateColumn } from '../../core/mappers';
import { PrismaService, type Tx } from '../../core/prisma.service';
import type { AuthUser } from '../../core/request-context';
import { SocietyLookup } from '../../core/society-lookup.service';
import {
  PaymentMethod,
  PaymentStatus,
  type Bill,
  type BillItem,
  type BillingRule,
  type Flat,
  type Payment,
} from '../../generated/prisma/client';

type BillRow = Bill & { items: BillItem[]; payments: Payment[]; flat: Flat };
type PaymentRow = Payment & { bill: Bill & { flat: Flat } };

export interface PaymentOrder {
  paymentId: string;
  gateway: 'razorpay' | 'dev';
  orderId: string;
  amountPaise: number;
  currency: 'INR';
  /** Razorpay key for the checkout SDK (absent for the dev gateway). */
  keyId?: string;
}

const ONLINE: PaymentMethod[] = [PaymentMethod.UPI, PaymentMethod.CARD, PaymentMethod.NET_BANKING];
const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** Indian financial year of a date in IST, e.g. "2026-27". */
export function financialYear(d: Date): string {
  const [y, m] = istDate(d).split('-').map(Number);
  const start = m >= 4 ? y : y - 1;
  return `${start}-${pad((start + 1) % 100)}`;
}

@Injectable()
export class BillingService {
  private readonly logger = new Logger('Billing');

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly lookup: SocietyLookup,
  ) {}

  // ── Bills ───────────────────────────────────────────────────────────────

  async bills(user: AuthUser): Promise<BillDto[]> {
    const rule = await this.lateFeeRule(user.societyId);
    const rows = await this.prisma.bill.findMany({
      where: { societyId: user.societyId, flatId: this.myFlat(user) },
      include: this.billInclude,
      orderBy: { period: 'desc' },
    });
    return rows.map((b) => this.toBill(b, rule));
  }

  async bill(user: AuthUser, id: string): Promise<BillDto> {
    const row = await this.prisma.bill.findFirst({ where: { id, flatId: this.myFlat(user) }, include: this.billInclude });
    if (!row) throw notFound('Bill');
    return this.toBill(row, await this.lateFeeRule(user.societyId));
  }

  async summary(user: AuthUser): Promise<BillingSummary> {
    const unpaid = (await this.bills(user)).filter((b) => b.status !== BillStatus.Paid);
    return {
      outstandingPaise: outstandingTotal(unpaid),
      overdueCount: unpaid.filter((b) => b.status === BillStatus.Overdue).length,
      nextDueDate: unpaid.map((b) => b.dueDate).sort()[0],
    };
  }

  /** Every bill in the society with status and late fee (committee reports). */
  async societyBills(societyId: string): Promise<BillDto[]> {
    const rule = await this.lateFeeRule(societyId);
    const rows = await this.prisma.bill.findMany({ where: { societyId }, include: this.billInclude });
    return rows.map((b) => this.toBill(b, rule));
  }

  /** One row per billing month: how much was billed and how much has come in. Newest first. */
  async cycles(societyId: string): Promise<BillCycle[]> {
    const byPeriod = new Map<string, BillCycle>();
    for (const b of await this.societyBills(societyId)) {
      const c = byPeriod.get(b.period) ?? {
        period: b.period,
        periodLabel: b.periodLabel,
        dueDate: b.dueDate,
        billedCount: 0,
        billedPaise: 0,
        paidCount: 0,
        collectedPaise: 0,
      };
      c.billedCount++;
      c.billedPaise += b.amountPaise;
      if (b.status === BillStatus.Paid) {
        c.paidCount++;
        c.collectedPaise += billTotal(b);
      }
      byPeriod.set(b.period, c);
    }
    return [...byPeriod.values()].sort((a, b) => b.period.localeCompare(a.period));
  }

  // ── Online payments ─────────────────────────────────────────────────────

  async createOrder(user: AuthUser, billId: string, method: PaymentMethod): Promise<PaymentOrder> {
    if (!ONLINE.includes(method)) throw badRequest('Cash and cheque payments are recorded by the treasurer');
    const bill = await this.bill(user, billId);
    if (bill.status === BillStatus.Paid) throw conflict('This bill is already paid');
    const amountPaise = billTotal(bill);
    const rp = this.config.razorpay;
    const payment = await this.prisma.tx((tx) =>
      tx.payment.create({
        data: {
          societyId: user.societyId,
          billId: bill.id,
          flatId: bill.flatId,
          amountPaise,
          lateFeePaise: bill.lateFeePaise,
          method,
          status: PaymentStatus.CREATED,
          gateway: rp.enabled ? 'razorpay' : 'dev',
          paidById: user.id,
          paidByName: user.name,
        },
      }),
    );
    const orderId = rp.enabled ? await this.createRazorpayOrder(payment.id, amountPaise) : `order_dev_${randomBytes(8).toString('hex')}`;
    await this.prisma.tx((tx) => tx.payment.update({ where: { id: payment.id }, data: { gatewayOrderId: orderId } }));
    return { paymentId: payment.id, gateway: rp.enabled ? 'razorpay' : 'dev', orderId, amountPaise, currency: 'INR', keyId: rp.enabled ? rp.keyId : undefined };
  }

  /**
   * Dev gateway: plays the gateway's role by sending a signed "payment.captured" webhook
   * through the same verification path as Razorpay. Disabled when Razorpay keys are set.
   */
  async devConfirm(user: AuthUser, paymentId: string): Promise<PaymentDto> {
    const payment = await this.prisma.payment.findFirst({ where: { id: paymentId, flatId: this.myFlat(user) } });
    if (!payment) throw notFound('Payment');
    if (payment.gateway !== 'dev') throw badRequest('This payment goes through Razorpay checkout');
    const method = payment.method === PaymentMethod.NET_BANKING ? 'netbanking' : payment.method.toLowerCase();
    const raw = Buffer.from(
      JSON.stringify({
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: `pay_dev_${randomBytes(7).toString('hex')}`,
              order_id: payment.gatewayOrderId,
              amount: payment.amountPaise,
              currency: 'INR',
              status: 'captured',
              method,
              acquirer_data: method === 'upi' ? { rrn: String(1e11 + Math.floor(Math.random() * 9e11)) } : {},
            },
          },
        },
      }),
    );
    const signature = createHmac('sha256', this.config.razorpay.webhookSecret).update(raw).digest('hex');
    await this.handleWebhook(raw, signature);
    return this.payment(user, paymentId);
  }

  /** Gateway webhook: the only way an online payment becomes CAPTURED (signature verified). */
  async handleWebhook(raw: Buffer | undefined, signature: string | undefined): Promise<{ ok: true; ignored?: boolean }> {
    if (!raw || !signature) throw unauthorized('Missing webhook signature');
    const expected = createHmac('sha256', this.config.razorpay.webhookSecret).update(raw).digest('hex');
    if (!safeEqual(expected, signature)) throw unauthorized('Invalid webhook signature');
    const body = JSON.parse(raw.toString('utf8')) as {
      event?: string;
      payload?: { payment?: { entity?: { id: string; order_id: string; amount: number; method?: string; acquirer_data?: { rrn?: string } } } };
    };
    const entity = body.payload?.payment?.entity;
    if (!entity?.order_id || !['payment.captured', 'order.paid'].includes(body.event ?? '')) return { ok: true, ignored: true };
    const payment = await this.prisma.payment.findUnique({ where: { gatewayOrderId: entity.order_id } });
    if (!payment) return { ok: true, ignored: true };
    if (payment.status === PaymentStatus.CAPTURED) return { ok: true };
    if (entity.amount !== payment.amountPaise) {
      this.logger.error(`Amount mismatch for payment ${payment.id}: ${entity.amount} vs ${payment.amountPaise}`);
      await this.prisma.tx((tx) => tx.payment.update({ where: { id: payment.id }, data: { status: PaymentStatus.FAILED } }), null);
      return { ok: true };
    }
    const reference = entity.acquirer_data?.rrn ? `UPI ${entity.acquirer_data.rrn}` : entity.id;
    await this.capture(payment.id, { gatewayPaymentId: entity.id, reference }, payment.paidById);
    return { ok: true };
  }

  /** Treasurer records a cash or cheque payment. */
  async recordManual(committee: AuthUser, billId: string, method: PaymentMethod, reference: string): Promise<PaymentDto> {
    if (method !== PaymentMethod.CASH && method !== PaymentMethod.CHEQUE) throw badRequest('Manual entries are for cash or cheque');
    const row = await this.prisma.bill.findFirst({ where: { id: billId, societyId: committee.societyId }, include: this.billInclude });
    if (!row) throw notFound('Bill');
    const bill = this.toBill(row, await this.lateFeeRule(committee.societyId));
    if (bill.status === BillStatus.Paid) throw conflict('This bill is already paid');
    const owner = (await this.lookup.residentsOf(row.flatId))[0];
    const payment = await this.prisma.tx((tx) =>
      tx.payment.create({
        data: {
          societyId: committee.societyId,
          billId,
          flatId: row.flatId,
          amountPaise: billTotal(bill),
          lateFeePaise: bill.lateFeePaise,
          method,
          gateway: 'manual',
          paidById: owner?.id,
          paidByName: owner?.name ?? 'Resident',
          recordedById: committee.id,
        },
      }),
    );
    await this.capture(payment.id, { reference: reference.trim() || `${method}-${Date.now()}` }, committee.id);
    return this.paymentById(payment.id);
  }

  /**
   * Treasurer records cash or a cheque received at the office for every unpaid bill of a flat,
   * in one transaction (one payment and receipt per bill, each with the late fee as of today).
   */
  async recordOfflineForFlat(committee: AuthUser, flatId: string, method: PaymentMethod, reference?: string): Promise<PaymentDto[]> {
    if (method !== PaymentMethod.CASH && method !== PaymentMethod.CHEQUE) throw badRequest('Offline payments are cash or cheque');
    const flat = await this.prisma.flat.findFirst({ where: { id: flatId, societyId: committee.societyId } });
    if (!flat) throw notFound('Flat');
    const rule = await this.lateFeeRule(committee.societyId);
    const rows = await this.prisma.bill.findMany({ where: { flatId, societyId: committee.societyId }, include: this.billInclude, orderBy: { period: 'asc' } });
    const unpaid = rows.map((b) => this.toBill(b, rule)).filter((b) => b.status !== BillStatus.Paid);
    if (!unpaid.length) throw conflict('This flat has no unpaid bills');
    const owner = (await this.lookup.residentsOf(flatId))[0];
    const ref = reference?.trim() || (method === PaymentMethod.CHEQUE ? 'Cheque' : 'Cash at office');
    let ids: string[];
    try {
      ids = await this.prisma.tx(async (tx) => {
        const created: string[] = [];
        for (const bill of unpaid) {
          const payment = await tx.payment.create({
            data: {
              societyId: committee.societyId,
              billId: bill.id,
              flatId,
              amountPaise: billTotal(bill),
              lateFeePaise: bill.lateFeePaise,
              method,
              gateway: 'manual',
              paidById: owner?.id,
              paidByName: owner?.name ?? 'Resident',
              recordedById: committee.id,
            },
          });
          await this.captureIn(tx, payment.id, { reference: ref });
          created.push(payment.id);
        }
        return created;
      }, committee.id);
    } catch (err) {
      // Another payment for one of these bills was captured meanwhile (one captured payment per bill).
      if ((err as { code?: string }).code === 'P2002') throw conflict('One of these bills was just paid. Refresh and try again.');
      throw err;
    }
    return Promise.all(ids.map((id) => this.paymentById(id)));
  }

  /** Financial rows are never deleted: a reversal re-opens the bill and keeps the history. */
  async reverse(committee: AuthUser, paymentId: string, reason: string): Promise<PaymentDto> {
    const payment = await this.prisma.payment.findFirst({ where: { id: paymentId, societyId: committee.societyId } });
    if (!payment) throw notFound('Payment');
    if (payment.status !== PaymentStatus.CAPTURED) throw conflict('Only captured payments can be reversed');
    await this.prisma.tx((tx) =>
      tx.payment.update({ where: { id: paymentId }, data: { status: PaymentStatus.REVERSED, reversedAt: new Date(), reversalReason: reason } }),
    );
    return this.paymentById(paymentId);
  }

  async payments(user: AuthUser): Promise<PaymentDto[]> {
    const rows = await this.prisma.payment.findMany({
      where: { flatId: this.myFlat(user), status: { in: [PaymentStatus.CAPTURED, PaymentStatus.REVERSED] } },
      include: { bill: { include: { flat: true } } },
      orderBy: { paidAt: 'desc' },
    });
    return rows.map((p) => this.toPayment(p));
  }

  async payment(user: AuthUser, id: string): Promise<PaymentDto> {
    const row = await this.prisma.payment.findFirst({ where: { id, flatId: this.myFlat(user) }, include: { bill: { include: { flat: true } } } });
    if (!row) throw notFound('Payment');
    return this.toPayment(row);
  }

  async paymentForReceipt(user: AuthUser, id: string): Promise<{ payment: PaymentDto; society: { name: string; address: string; city: string } }> {
    const payment = await this.payment(user, id);
    const society = await this.prisma.society.findUniqueOrThrow({ where: { id: user.societyId } });
    return { payment, society };
  }

  // ── Rules and generation ────────────────────────────────────────────────

  async rule(societyId: string): Promise<BillingRule> {
    const rule = await this.prisma.billingRule.findFirst({ where: { societyId, active: true }, orderBy: { createdAt: 'desc' } });
    if (!rule) throw notFound('Billing rule');
    return rule;
  }

  async replaceRule(
    committee: AuthUser,
    input: { ratePerSqftPaise: number; fixedCharges: { label: string; amountPaise: number }[]; dueDay: number; lateFeePaise: number; graceDays: number },
  ): Promise<BillingRule> {
    return this.prisma.tx(async (tx) => {
      await tx.billingRule.updateMany({ where: { societyId: committee.societyId, active: true }, data: { active: false } });
      return tx.billingRule.create({ data: { societyId: committee.societyId, ...input, active: true, createdById: committee.id } });
    });
  }

  /** Creates the month's bill for every flat that doesn't have one yet (idempotent). */
  async generate(societyId: string, period: string, actorId: string | null): Promise<{ created: number }> {
    if (!/^\d{4}-\d{2}$/.test(period)) throw badRequest('Period must be YYYY-MM');
    const rule = await this.rule(societyId);
    const fixed = (rule.fixedCharges as { label: string; amountPaise: number }[]) ?? [];
    const flats = await this.prisma.flat.findMany({ where: { societyId, bills: { none: { period } } } });
    const [y, m] = period.split('-').map(Number);
    const periodLabel = new Intl.DateTimeFormat('en-IN', { month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(y, m - 1, 1)));
    const dueDate = toDateColumn(`${period}-${pad(rule.dueDay)}`);
    await this.prisma.tx(async (tx) => {
      for (const flat of flats) {
        const items = [
          { label: `Maintenance (₹${rule.ratePerSqftPaise / 100}/sq. ft.)`, amountPaise: maintenanceFor(flat.areaSqft, rule.ratePerSqftPaise) },
          ...fixed,
        ];
        await tx.bill.create({
          data: {
            societyId,
            flatId: flat.id,
            period,
            periodLabel,
            dueDate,
            amountPaise: items.reduce((s, i) => s + i.amountPaise, 0),
            items: { create: items.map((i, position) => ({ ...i, position })) },
          },
        });
      }
    }, actorId);
    this.logger.log(`Generated ${flats.length} bills for ${period}`);
    return { created: flats.length };
  }

  /** 1st of every month, 00:10 IST. */
  @Cron('10 0 1 * *', { timeZone: 'Asia/Kolkata' })
  async monthlyBills(): Promise<void> {
    const period = istDate().slice(0, 7);
    for (const s of await this.prisma.society.findMany({ select: { id: true } })) {
      await this.generate(s.id, period, null).catch((e) => this.logger.error(e));
    }
  }

  async lateFeeRule(societyId: string): Promise<LateFeeRule> {
    const rule = await this.prisma.billingRule.findFirst({ where: { societyId, active: true }, orderBy: { createdAt: 'desc' } });
    return { flatFeePaise: rule?.lateFeePaise ?? 0, graceDays: rule?.graceDays ?? 0 };
  }

  // ── Internals ───────────────────────────────────────────────────────────

  private readonly billInclude = {
    items: { orderBy: { position: 'asc' as const } },
    payments: { where: { status: PaymentStatus.CAPTURED } },
    flat: true,
  };

  private async capture(paymentId: string, extra: { gatewayPaymentId?: string; reference: string }, actorId: string | null): Promise<void> {
    await this.prisma.tx((tx) => this.captureIn(tx, paymentId, extra), actorId);
  }

  /** Marks a payment captured and gives it the next receipt number, inside the caller's transaction. */
  private async captureIn(tx: Tx, paymentId: string, extra: { gatewayPaymentId?: string; reference: string }): Promise<void> {
    const p = await tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
    if (p.status === PaymentStatus.CAPTURED) return;
    const society = await tx.society.findUniqueOrThrow({ where: { id: p.societyId } });
    const now = new Date();
    const fy = financialYear(now);
    const seq = await this.lookup.next(tx, p.societyId, `receipt:${fy}`, 1);
    const prefix = society.name.split(/\s+/).map((w) => w[0]).join('').slice(0, 4).toUpperCase();
    await tx.payment.update({
      where: { id: paymentId },
      data: {
        status: PaymentStatus.CAPTURED,
        paidAt: now,
        receiptNo: `${prefix}/${fy}/${pad(seq, 6)}`,
        gatewayPaymentId: extra.gatewayPaymentId,
        reference: extra.reference,
      },
    });
  }

  private async paymentById(id: string): Promise<PaymentDto> {
    return this.toPayment(await this.prisma.payment.findUniqueOrThrow({ where: { id }, include: { bill: { include: { flat: true } } } }));
  }

  private myFlat(user: AuthUser): string {
    if (!user.flatId) throw badRequest('This needs a flat linked to your account');
    return user.flatId;
  }

  private async createRazorpayOrder(paymentId: string, amountPaise: number): Promise<string> {
    const { keyId, keySecret } = this.config.razorpay;
    const res = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}` },
      body: JSON.stringify({ amount: amountPaise, currency: 'INR', receipt: paymentId.slice(0, 40) }),
    });
    if (!res.ok) {
      this.logger.error(`Razorpay order failed: ${res.status} ${await res.text()}`);
      throw badRequest('Could not start the payment. Please try again.');
    }
    return ((await res.json()) as { id: string }).id;
  }

  toBill(b: BillRow, rule: LateFeeRule, now = new Date()): BillDto {
    const paid = b.payments.find((p) => p.status === PaymentStatus.CAPTURED);
    const dueDate = dateOnly(b.dueDate);
    return {
      id: b.id,
      flatId: b.flatId,
      flatLabel: b.flat.label,
      period: b.period,
      periodLabel: b.periodLabel,
      dueDate,
      lineItems: b.items.map((i) => ({ label: i.label, amountPaise: i.amountPaise })),
      amountPaise: b.amountPaise,
      lateFeePaise: paid ? paid.lateFeePaise : lateFeeFor(dueDate, rule, now),
      status: billStatusFor({ dueDate, paymentId: paid?.id }, now),
      paymentId: paid?.id,
    };
  }

  private toPayment(p: PaymentRow): PaymentDto {
    return {
      id: p.id,
      billId: p.billId,
      flatId: p.flatId,
      flatLabel: p.bill.flat.label,
      periodLabel: p.bill.periodLabel,
      amountPaise: p.amountPaise,
      method: cast<MethodDto>(p.method),
      reference: p.reference ?? '',
      receiptNo: p.receiptNo ?? '',
      paidAt: iso(p.paidAt ?? p.createdAt),
      paidBy: p.paidByName ?? '',
      reversed: p.status === PaymentStatus.REVERSED,
      reversalReason: opt(p.reversalReason),
    };
  }
}
