import { Injectable, Logger } from '@nestjs/common';
import { and, asc, desc, eq, gt, inArray, ne, sql } from 'drizzle-orm';
import {
  AppException,
  MAX_VND,
  paginated,
  toLimitOffset,
  uuidv7,
} from '@teachhub/core';
import {
  billingPeriods,
  invoiceLines,
  invoices,
  outboxEvents,
  payoutAccounts,
  studentLedger,
  students,
  tenants,
  type Tx,
  writeAudit,
} from '@teachhub/db';
import { formatInZone } from '@teachhub/modules/schedule';
import type {
  BillingPeriod,
  BillingPeriodDetail,
  BillingPeriodDetailQuery,
  BillingPeriodListQuery,
  BillingPeriodPage,
  CreateAdjustmentRequest,
  Invoice,
  IssueInvoicesRequest,
  IssueInvoicesResult,
  VoidInvoiceRequest,
  VoidInvoiceResult,
} from '../http/billing.schemas.js';
import {
  generateInvoiceCode,
  INVOICE_ISSUED,
  type InvoiceIssuedPayload,
  transferNoteOf,
} from '../domain/invoice-issue.js';
import { monthEnd } from '../domain/billing-period.js';
import { remainingOf } from '../domain/payment.js';
import {
  planCarryOver,
  prevAdjustmentDescription,
  stableUuid,
} from '../domain/carry-over.js';
import {
  loadCarryState,
  loadPrevAdjustments,
  previewDrafts,
  setCarryLine,
  setPrevAdjustmentLines,
} from './carry-over.queries.js';
import { buildVietQrPayload } from '../domain/vietqr.js';
import { DunningService } from './dunning.service.js';
import { buildDraft, computeDrafts } from './invoice-drafts.js';

const MAX_ADJUSTMENTS = 20;
const DEFAULT_TZ = 'Asia/Ho_Chi_Minh';

export interface Actor {
  tenantId: string;
  userId: string;
}

type PeriodRow = typeof billingPeriods.$inferSelect;
type InvoiceRow = typeof invoices.$inferSelect;
type LineRow = typeof invoiceLines.$inferSelect;

/** `details.reason` của 409 khi không hủy được hóa đơn; không ghi gì. */
type VoidRefusal =
  | 'already_void'
  | 'not_issued'
  | 'carry_over'
  | 'newer_period'
  | 'nothing_to_bill'
  | 'over_limit';
const refuse = (reason: VoidRefusal) =>
  new AppException('CONFLICT_STALE', { reason });

/**
 * Kỳ thu và hóa đơn của giáo viên (S5-BE-06, US-7.2). Mọi truy vấn lọc `tenant_id` tường minh, RLS là lớp thứ hai;
 * id của tenant khác → 404. Không log tên học viên hay lý do điều chỉnh.
 */
@Injectable()
export class BillingService {
  private readonly log = new Logger(BillingService.name);

  constructor(private readonly dunning: DunningService) {}

  async listPeriods(
    tx: Tx,
    tenantId: string,
    query: BillingPeriodListQuery,
  ): Promise<BillingPeriodPage> {
    const where = and(
      eq(billingPeriods.tenantId, tenantId),
      query.month
        ? eq(billingPeriods.periodMonth, `${query.month}-01`)
        : undefined,
    );
    const [cnt] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(billingPeriods)
      .where(where);
    const rows = await tx
      .select()
      .from(billingPeriods)
      .where(where)
      .orderBy(desc(billingPeriods.periodMonth), desc(billingPeriods.id))
      .limit(toLimitOffset(query).limit)
      .offset(toLimitOffset(query).offset);
    const stats = await this.stats(
      tx,
      tenantId,
      rows.map((r) => r.id),
    );
    // Bản thay thế còn chốt được hay không đổi theo số dư và điều chỉnh hiện tại: tính lại, chỉ cho kỳ có bản nháp thay thế.
    for (const r of rows) {
      const st = stats.get(r.id);
      if (st?.replacementDraftCount)
        st.replacementDraftCount = issuableReplacements(
          await this.liveDraftTotals(tx, tenantId, r.id, r.periodMonth),
        );
    }
    return paginated(
      rows.map((r) => toPeriod(r, stats.get(r.id))),
      cnt?.n ?? 0,
      query,
    );
  }

  async getPeriod(
    tx: Tx,
    tenantId: string,
    id: string,
    query: BillingPeriodDetailQuery,
  ): Promise<BillingPeriodDetail> {
    const [row] = await tx
      .select()
      .from(billingPeriods)
      .where(
        and(eq(billingPeriods.tenantId, tenantId), eq(billingPeriods.id, id)),
      );
    if (!row) throw new AppException('NOT_FOUND');
    const stats = await this.stats(tx, tenantId, [id]);
    // Bản nháp: tổng xem trước tính lại theo số liệu hiện tại (hóa đơn cũ có thể vừa được thu); listPeriods giữ tổng lưu lúc
    // tạo/điều chỉnh/phát hành (shortcut: không tính lại cho cả trang kỳ).
    const live = await this.liveDraftTotals(tx, tenantId, id, row.periodMonth);
    const st = stats.get(id);
    if (st) {
      st.draftTotalAmount = [...live.values()].reduce((n, d) => n + d.total, 0);
      st.replacementDraftCount = issuableReplacements(live);
    }

    const where = and(
      eq(invoices.tenantId, tenantId),
      eq(invoices.periodId, id),
      query.status ? eq(invoices.status, query.status) : undefined,
    );
    const [cnt] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(invoices)
      .where(where);
    const { limit, offset } = toLimitOffset(query);
    const items = await tx
      .select({
        id: invoices.id,
        code: invoices.code,
        status: invoices.status,
        studentId: invoices.studentId,
        studentName: students.fullName,
        totalAmount: invoices.totalAmount,
        replacesInvoiceId: invoices.replacesInvoiceId,
        // Có mức riêng ở ít nhất một ghi danh còn hiệu lực trong kỳ.
        hasOverride: sql<boolean>`exists (
          select 1 from enrollments e
           where e.tenant_id = ${tenantId} and e.student_id = ${invoices.studentId}
             and e.fee_override is not null
             and e.joined_on < (${row.periodMonth}::date + interval '1 month')::date
             and (e.left_on is null or e.left_on > ${row.periodMonth}::date))`,
      })
      .from(invoices)
      .innerJoin(
        students,
        and(
          eq(students.tenantId, invoices.tenantId),
          eq(students.id, invoices.studentId),
        ),
      )
      .where(where)
      .orderBy(asc(students.fullNameUnaccent), asc(invoices.id))
      .limit(limit)
      .offset(offset);
    return {
      ...toPeriod(row, stats.get(id)),
      invoices: paginated(
        items.map((i) => ({
          ...i,
          totalAmount: live.get(i.id)?.total ?? i.totalAmount,
          status: i.status as Invoice['status'],
        })),
        cnt?.n ?? 0,
        query,
      ),
    };
  }

  async getInvoice(tx: Tx, tenantId: string, id: string): Promise<Invoice> {
    const row = await this.loadInvoice(tx, tenantId, id, false);
    return this.toInvoice(tx, tenantId, row);
  }

  /**
   * Thêm dòng điều chỉnh vào bản nháp (US-7.2 AC3): khóa dòng hóa đơn trước khi ghi dòng (đúng thứ tự khóa của trigger
   * `invoice_lines_guard`), chỉ `draft`, tối đa 20 dòng, tính lại tổng và ghi `audit_logs` (người sửa, trước/sau).
   */
  async adjust(
    tx: Tx,
    actor: Actor,
    id: string,
    body: CreateAdjustmentRequest,
  ): Promise<Invoice> {
    const inv = await this.loadInvoice(tx, actor.tenantId, id, true);
    if (inv.status !== 'draft') throw new AppException('INVOICE_IMMUTABLE');

    const lines = await tx
      .select({ position: invoiceLines.position, kind: invoiceLines.kind })
      .from(invoiceLines)
      .where(
        and(
          eq(invoiceLines.tenantId, actor.tenantId),
          eq(invoiceLines.invoiceId, id),
        ),
      );
    // Trần 20 dòng tính chung điều chỉnh tay và phụ thu: cả hai đều thêm qua route này.
    if (
      lines.filter(
        (l) => l.kind === 'manual_adjustment' || l.kind === 'surcharge',
      ).length >= MAX_ADJUSTMENTS
    ) {
      throw new AppException('VALIDATION_FAILED', undefined, {
        amount: [`Tối đa ${MAX_ADJUSTMENTS} dòng điều chỉnh cho mỗi hóa đơn.`],
      });
    }
    await tx.insert(invoiceLines).values({
      id: uuidv7(),
      tenantId: actor.tenantId,
      invoiceId: id,
      position: Math.max(0, ...lines.map((l) => l.position)) + 1,
      kind: body.kind,
      description: body.description,
      amount: body.amount,
      charged: true,
      // CHECK `invoice_lines_adjustment_reason_check`: lý do chỉ lưu ở dòng `manual_adjustment`; phụ thu giữ lý do trong audit_logs.
      adjustmentReason:
        body.kind === 'manual_adjustment' ? body.adjustmentReason : null,
    });
    // Hai dòng xem trước (điều chỉnh kỳ trước, chuyển kỳ) làm mới theo số liệu hiện tại; tổng = max(0, Σ dòng), cùng công thức job/GET/issue.
    const [period] = await tx
      .select({ periodMonth: billingPeriods.periodMonth })
      .from(billingPeriods)
      .where(
        and(
          eq(billingPeriods.tenantId, actor.tenantId),
          eq(billingPeriods.id, inv.periodId),
        ),
      );
    const { previews } = await previewDrafts(
      tx,
      actor.tenantId,
      [{ id, studentId: inv.studentId }],
      period!.periodMonth,
    );
    const pv = previews.get(id)!;
    await setPrevAdjustmentLines(tx, actor.tenantId, id, pv.adjustments);
    await setCarryLine(tx, actor.tenantId, id, pv.carry);
    const plan = planCarryOver(pv.charges, pv.carry);
    if (Math.abs(plan.sum) > MAX_VND) {
      throw new AppException('VALIDATION_FAILED', undefined, {
        amount: ['Tổng hóa đơn vượt giới hạn cho phép.'],
      });
    }
    const totalAmount = plan.total;
    const clampedAmount = plan.clamped;
    await tx
      .update(invoices)
      .set({ totalAmount, clampedAmount })
      .where(and(eq(invoices.tenantId, actor.tenantId), eq(invoices.id, id)));
    await tx.execute(
      sql`select app_private.audit_insert(${actor.tenantId}::uuid, 'invoice_adjustment', ${id}::uuid, 'update',
        ${JSON.stringify({ totalAmount: inv.totalAmount, clampedAmount: inv.clampedAmount })}::jsonb,
        ${JSON.stringify({
          totalAmount,
          clampedAmount,
          adjustment: {
            kind: body.kind,
            amount: body.amount,
            description: body.description,
            reason: body.adjustmentReason,
          },
        })}::jsonb)`,
    );
    return this.getInvoice(tx, actor.tenantId, id);
  }

  /**
   * Phát hành hóa đơn nháp của kỳ trong MỘT giao dịch (US-7.2 AC4, US-7.3). Khóa kỳ rồi khóa hóa đơn `order by id for update`
   * (cùng thứ tự với trigger `invoice_lines_guard`, comment 0024) nên hai request song song cùng kỳ nối đuôi nhau: request sau
   * đọc lại trạng thái đã commit, không phát hành trùng. Hóa đơn 0 đ giữ nguyên bản nháp, không phát sinh outbox (US-1.3 AC3).
   * shortcut: `payout.bankName` luôn null vì chưa có bảng BIN NAPAS; thêm bảng tra khi có nguồn dữ liệu.
   * Khóa advisory theo tenant (lấy đầu giao dịch, trước khóa kỳ) tuần tự hóa cấp mã nên không trùng mã giữa các kỳ song song.
   */
  async issue(
    tx: Tx,
    actor: Actor,
    periodId: string,
    body: IssueInvoicesRequest,
  ): Promise<IssueInvoicesResult> {
    const { tenantId } = actor;
    const period = await this.lockPeriod(tx, tenantId, periodId);

    const [account] = await tx
      .select()
      .from(payoutAccounts)
      .where(
        and(
          eq(payoutAccounts.tenantId, tenantId),
          eq(payoutAccounts.isPrimary, true),
        ),
      );
    if (!account) throw new AppException('PAYOUT_ACCOUNT_MISSING');

    const wanted = body.invoiceIds ? [...new Set(body.invoiceIds)] : null;
    const rows = await tx
      .select()
      .from(invoices)
      .where(
        and(
          eq(invoices.tenantId, tenantId),
          eq(invoices.periodId, periodId),
          wanted ? inArray(invoices.id, wanted) : eq(invoices.status, 'draft'),
        ),
      )
      .orderBy(asc(invoices.id))
      .for('update');
    if (wanted && rows.length !== wanted.length)
      throw new AppException('NOT_FOUND');

    const names = new Map(
      (
        await tx
          .select({ id: students.id, name: students.fullName })
          .from(students)
          .where(
            and(
              eq(students.tenantId, tenantId),
              inArray(students.id, [...new Set(rows.map((r) => r.studentId))]),
            ),
          )
      ).map((r) => [r.id, r.name]),
    );
    const nameOf = (id: string) => names.get(id) ?? '';

    const skipped: IssueInvoicesResult['skipped'] = [];
    const drafts = rows.filter((r) => r.status === 'draft');
    // Kết chuyển tại lúc phát hành (D6): khóa các hóa đơn cũ còn nợ một lần cho cả lô (`ORDER BY id FOR UPDATE`, sau khóa kỳ và
    // hóa đơn nháp) rồi tính lại số dư dưới khóa; số dư xem trước trong bản nháp có thể đã cũ.
    const { previews, states } = await previewDrafts(
      tx,
      tenantId,
      drafts,
      period.periodMonth,
      true,
    );
    const fresh = new Map(
      drafts.map((r) => {
        const pv = previews.get(r.id)!;
        return [r.id, planCarryOver(pv.charges, pv.carry)] as const;
      }),
    );
    const todo: InvoiceRow[] = [];
    for (const r of rows) {
      if (r.status !== 'draft')
        skipped.push({
          invoiceId: r.id,
          studentName: nameOf(r.studentId),
          reason: 'NOT_DRAFT',
        });
      else if (!fresh.get(r.id)!.issuable)
        // Σ dòng ngoài carry_over = 0 (vd. miễn giảm 100%): không phát hành, không kết chuyển (US-1.3 AC3).
        skipped.push({
          invoiceId: r.id,
          studentName: nameOf(r.studentId),
          reason: 'ZERO_AMOUNT',
        });
      else todo.push({ ...r, totalAmount: fresh.get(r.id)!.total });
    }

    const codes = await this.freshCodes(tx, tenantId, todo.length);
    const payout = {
      bankBin: account.bankBin,
      bankName: null,
      accountNo: account.accountNo,
      accountName: account.accountName,
    };
    const issued: IssueInvoicesResult['invoices'] = [];
    const carriedIds = new Set<string>();
    const events: (typeof outboxEvents.$inferInsert)[] = [];
    const audits: { id: string; before: object; after: object }[] = [];
    for (const [i, inv] of todo.entries()) {
      const code = codes[i]!;
      const transferNote = transferNoteOf(code);
      // Tổng 0 do số dư trả đủ: hóa đơn đã `paid`, không có QR (không còn gì để chuyển khoản).
      const paidByCredit = inv.totalAmount === 0;
      const qrPayload = paidByCredit
        ? null
        : buildVietQrPayload({
            bankBin: account.bankBin,
            accountNo: account.accountNo,
            amount: inv.totalAmount,
            transferNote,
          });
      const st = states.get(inv.studentId)!;
      const f = fresh.get(inv.id)!;
      // Cập nhật dòng xem trước thành số chốt, rồi ghi sổ: nợ từng hóa đơn cũ (+carried_amount) và phần hóa đơn hấp thụ.
      await setPrevAdjustmentLines(
        tx,
        tenantId,
        inv.id,
        previews.get(inv.id)!.adjustments,
      );
      await setCarryLine(tx, tenantId, inv.id, f.carryOver);
      for (const o of st.open) {
        carriedIds.add(o.id);
        await tx.insert(studentLedger).values({
          id: uuidv7(),
          tenantId,
          studentId: inv.studentId,
          invoiceId: o.id,
          kind: 'unpaid_carried',
          debit: o.remaining,
          description: `Nợ kỳ trước (tháng ${o.periodMonth.slice(5, 7)}/${o.periodMonth.slice(0, 4)})`,
        });
        await tx
          .update(invoices)
          .set({
            carriedAmount: sql`${invoices.carriedAmount} + ${o.remaining}`,
          })
          .where(and(eq(invoices.tenantId, tenantId), eq(invoices.id, o.id)));
      }
      if (f.applied)
        await tx.insert(studentLedger).values({
          id: uuidv7(),
          tenantId,
          studentId: inv.studentId,
          invoiceId: inv.id,
          kind: 'applied_to_invoice',
          debit: f.applied < 0 ? -f.applied : 0,
          credit: f.applied > 0 ? f.applied : 0,
          description: `Số dư chuyển vào hóa đơn kỳ ${period.periodMonth.slice(5, 7)}/${period.periodMonth.slice(0, 4)}`,
        });
      await tx
        .update(invoices)
        .set({
          totalAmount: inv.totalAmount,
          clampedAmount: 0,
          // Số dư ≤ 0: trả thừa đã bù hết nợ cũ, hóa đơn này không mang khoản nợ nào của kỳ trước.
          oldestDueDate:
            f.carryOver > 0 && st.open.length
              ? st.open.map((o) => o.dueDate).sort()[0]!
              : null,
          status: 'issued',
          code,
          transferNote,
          qrPayload,
          payout,
          issuedAt: new Date(),
        })
        .where(and(eq(invoices.tenantId, tenantId), eq(invoices.id, inv.id)));
      if (paidByCredit)
        await tx
          .update(invoices)
          .set({ status: 'paid' })
          .where(and(eq(invoices.tenantId, tenantId), eq(invoices.id, inv.id)));
      // shortcut: hóa đơn 0 đ đã trả bằng số dư không ghi `invoice_issued` (consumer đòi `totalAmount ≥ 1`); phụ huynh thấy nó đã
      // `paid` ở danh sách hóa đơn nhưng không có push. Nới consumer nếu cần báo.
      if (!paidByCredit)
        events.push({
          id: uuidv7(),
          tenantId,
          type: INVOICE_ISSUED,
          payload: {
            invoiceId: inv.id,
            studentId: inv.studentId,
            periodMonth: period.periodMonth,
            totalAmount: inv.totalAmount,
            dueDate: period.dueDate,
          } satisfies InvoiceIssuedPayload,
        });
      audits.push({
        id: inv.id,
        before: { status: 'draft', totalAmount: inv.totalAmount },
        // Không đưa số tài khoản vào audit_logs.
        after: {
          status: paidByCredit ? 'paid' : 'issued',
          code,
          totalAmount: inv.totalAmount,
        },
      });
      issued.push({
        id: inv.id,
        code,
        studentId: inv.studentId,
        studentName: nameOf(inv.studentId),
        totalAmount: inv.totalAmount,
        dueDate: period.dueDate,
        transferNote,
        qrPayload: qrPayload ?? '', // '' thay null: nullable ở response bị oasdiff coi là breaking
      });
    }

    if (events.length) await tx.insert(outboxEvents).values(events);
    // Nhắc nợ (US-7.5): hóa đơn mới có lịch riêng; hóa đơn cũ vừa chuyển nợ sang hóa đơn mới không còn nợ nên hết nhắc.
    await this.dunning.reconcile(tx, tenantId, [...carriedIds]);
    await this.dunning.scheduleIssued(
      tx,
      tenantId,
      issued.map((i) => i.id),
    );
    if (audits.length) {
      await tx.execute(
        sql`select app_private.audit_insert(${tenantId}::uuid, 'invoice', v.id::uuid, 'update', v.b::jsonb, v.a::jsonb)
          from (values ${sql.join(
            audits.map(
              (a) =>
                sql`(${a.id}, ${JSON.stringify(a.before)}, ${JSON.stringify(a.after)})`,
            ),
            sql`, `,
          )}) as v(id, b, a)`,
      );
    }

    // Kỳ đóng khi không còn bản nháp nào chốt được. Quyết định theo giá trị TÍNH LẠI (cùng `issuable` với phần chốt ở trên):
    // làm mới xem trước (điều chỉnh kỳ trước, chuyển kỳ, tổng) cho mọi nháp còn lại của kỳ, kể cả nháp bị bỏ qua hay không được chọn.
    const rest = await tx
      .select({ id: invoices.id, studentId: invoices.studentId })
      .from(invoices)
      .where(
        and(
          eq(invoices.tenantId, tenantId),
          eq(invoices.periodId, periodId),
          eq(invoices.status, 'draft'),
        ),
      )
      .orderBy(asc(invoices.id))
      .for('update');
    const { previews: restPreviews } = await previewDrafts(
      tx,
      tenantId,
      rest,
      period.periodMonth,
    );
    let left = 0;
    for (const d of rest) {
      const pv = restPreviews.get(d.id)!;
      const plan = planCarryOver(pv.charges, pv.carry);
      await setPrevAdjustmentLines(tx, tenantId, d.id, pv.adjustments);
      await setCarryLine(tx, tenantId, d.id, pv.carry);
      await tx
        .update(invoices)
        .set({ totalAmount: plan.total, clampedAmount: plan.clamped })
        .where(and(eq(invoices.tenantId, tenantId), eq(invoices.id, d.id)));
      if (plan.issuable) left += 1;
    }
    if (!left && period.status !== 'closed')
      await tx
        .update(billingPeriods)
        .set({ status: 'closed' })
        .where(
          and(
            eq(billingPeriods.tenantId, tenantId),
            eq(billingPeriods.id, periodId),
          ),
        );

    return {
      issuedCount: issued.length,
      skipped,
      totalAmount: issued.reduce((s, i) => s + i.totalAmount, 0),
      invoices: issued,
    };
  }

  /**
   * Hủy hóa đơn đã phát hành (US-7.3 AC4), có lý do và ghi audit; không đụng số tiền (trigger cũng chặn). Đã hủy gọi lại → trả
   * bản hiện tại kèm id hóa đơn thay thế (nếu có). Từ chối → 409 CONFLICT_STALE kèm `details.reason`, không ghi gì.
   * `createReplacementDraft`: cùng giao dịch tạo bản nháp thay thế cho cùng kỳ, chỉ khi đó là kỳ mới nhất của tenant. Khóa cùng thứ
   * tự với `issue()` (tenant → kỳ → hóa đơn) nên không kỳ sau nào kịp phát hành điều chỉnh cho buổi của kỳ này (tính hai lần).
   */
  async voidInvoice(
    tx: Tx,
    actor: Actor,
    id: string,
    body: VoidInvoiceRequest,
  ): Promise<VoidInvoiceResult> {
    const period = body.createReplacementDraft
      ? await this.lockPeriod(
          tx,
          actor.tenantId,
          (await this.loadInvoice(tx, actor.tenantId, id, false)).periodId,
        )
      : null;
    const inv = await this.loadInvoice(tx, actor.tenantId, id, true);
    if (inv.status === 'void') {
      if (period && !inv.replacementInvoiceId) throw refuse('already_void');
      return {
        invoice: await this.toInvoice(tx, actor.tenantId, inv),
        replacementInvoiceId: inv.replacementInvoiceId,
      };
    }
    if (inv.status !== 'issued') throw refuse('not_issued');
    // shortcut: hóa đơn đã chuyển nợ sang kỳ sau, hoặc mang số dư chuyển kỳ (dòng carry_over ≠ 0), chưa hủy được (hủy phải trả
    // khoản chuyển kỳ về sổ/hóa đơn cũ); chặn để không mất nợ, trigger `invoices_guard` cũng chặn. Làm khi có yêu cầu.
    const [carryLine] = await tx
      .select({ id: invoiceLines.id })
      .from(invoiceLines)
      .where(
        and(
          eq(invoiceLines.tenantId, actor.tenantId),
          eq(invoiceLines.invoiceId, id),
          eq(invoiceLines.kind, 'carry_over'),
          ne(invoiceLines.amount, 0),
        ),
      )
      .limit(1);
    if (carryLine || inv.carriedAmount > 0) throw refuse('carry_over');
    if (period) {
      const [newer] = await tx
        .select({ id: billingPeriods.id })
        .from(billingPeriods)
        .where(
          and(
            eq(billingPeriods.tenantId, actor.tenantId),
            gt(billingPeriods.periodMonth, period.periodMonth),
          ),
        )
        .limit(1);
      if (newer) throw refuse('newer_period');
    }
    await tx
      .update(invoices)
      .set({ status: 'void', voidedAt: new Date(), voidReason: body.reason })
      .where(and(eq(invoices.tenantId, actor.tenantId), eq(invoices.id, id)));
    // Sau khi hủy: `loadPrevAdjustments` trừ phần đã điều chỉnh ở hóa đơn còn hiệu lực, hóa đơn này còn `issued` thì bản thay thế thiếu dòng.
    const replacementInvoiceId = period
      ? await this.createReplacement(tx, actor.tenantId, inv, period)
      : null;
    await this.dunning.reconcile(tx, actor.tenantId, [id]);
    await writeAudit(tx, {
      tenantId: actor.tenantId,
      entity: 'invoice',
      entityId: id,
      action: 'update',
      before: { status: 'issued', code: inv.code },
      after: {
        status: 'void',
        code: inv.code,
        reason: body.reason,
        replacementInvoiceId,
      },
    });
    return {
      invoice: await this.getInvoice(tx, actor.tenantId, id),
      replacementInvoiceId,
    };
  }

  /**
   * Bản nháp thay hóa đơn `old` vừa hủy, tính lại theo điểm danh, ghi danh và học phí hiện tại (không chép dòng điều chỉnh tay);
   * trả id. Ném lỗi thì cả lệnh hủy rollback. Gọi khi đang giữ khóa của `lockPeriod`.
   */
  private async createReplacement(
    tx: Tx,
    tenantId: string,
    old: InvoiceRow,
    period: PeriodRow,
  ): Promise<string> {
    const { studentId } = old;
    const { periodMonth } = period;
    const { drafts, classById } = await computeDrafts(
      tx,
      tenantId,
      await this.timezone(tx, tenantId),
      { periodMonth, periodEnd: monthEnd(periodMonth) },
      {
        // Hóa đơn vừa hủy không được tính là "đã có hóa đơn".
        skip: () => Promise.resolve(new Set<string>()),
        studentId,
        warn: (message) => this.log.warn(message),
      },
    );
    const draft = drafts.get(studentId);
    if (!draft) throw refuse('nothing_to_bill');
    const prevAdj = await loadPrevAdjustments(
      tx,
      tenantId,
      periodMonth,
      [studentId],
      classById,
    );
    const carry = await loadCarryState(tx, tenantId, [studentId], periodMonth);
    const built = buildDraft(
      period,
      draft,
      prevAdj.get(studentId) ?? [],
      carry.get(studentId)!.carry,
      { replacesInvoiceId: old.id },
    );
    if (!built) throw refuse('over_limit');
    const id = built.invoice.id;
    await tx.insert(invoices).values(built.invoice);
    await tx.insert(invoiceLines).values(built.lines);
    await tx
      .update(invoices)
      .set({ replacementInvoiceId: id })
      .where(and(eq(invoices.tenantId, tenantId), eq(invoices.id, old.id)));
    if (period.status === 'closed' && built.plan.issuable)
      await tx
        .update(billingPeriods)
        .set({ status: 'drafting' })
        .where(
          and(
            eq(billingPeriods.tenantId, tenantId),
            eq(billingPeriods.id, period.id),
          ),
        );
    await writeAudit(tx, {
      tenantId,
      entity: 'invoice',
      entityId: id,
      action: 'insert',
      before: null,
      after: {
        status: 'draft',
        totalAmount: built.plan.total,
        replacesInvoiceId: old.id,
      },
    });
    return id;
  }

  /**
   * Khóa advisory theo tenant rồi khóa dòng kỳ (luôn theo thứ tự này): tuần tự hóa phát hành và hủy kèm thay thế trong tenant, cấp
   * mã không trùng giữa các kỳ chạy song song.
   */
  private async lockPeriod(
    tx: Tx,
    tenantId: string,
    periodId: string,
  ): Promise<PeriodRow> {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${tenantId}))`);
    const [period] = await tx
      .select()
      .from(billingPeriods)
      .where(
        and(
          eq(billingPeriods.tenantId, tenantId),
          eq(billingPeriods.id, periodId),
        ),
      )
      .for('update');
    if (!period) throw new AppException('NOT_FOUND');
    return period;
  }

  private async timezone(tx: Tx, tenantId: string): Promise<string> {
    const [tenant] = await tx
      .select({ tz: tenants.timezone })
      .from(tenants)
      .where(eq(tenants.id, tenantId));
    return tenant?.tz ?? DEFAULT_TZ;
  }

  /** `n` mã chưa dùng trong tenant (đọc trước, ràng buộc unique là lớp cuối). */
  private async freshCodes(tx: Tx, tenantId: string, n: number) {
    const codes = new Set<string>();
    while (codes.size < n) {
      while (codes.size < n) codes.add(generateInvoiceCode());
      const taken = await tx
        .select({ code: invoices.code })
        .from(invoices)
        .where(
          and(
            eq(invoices.tenantId, tenantId),
            inArray(invoices.code, [...codes]),
          ),
        );
      for (const r of taken) codes.delete(r.code!);
    }
    return [...codes];
  }

  private async loadInvoice(
    tx: Tx,
    tenantId: string,
    id: string,
    lock: boolean,
  ): Promise<InvoiceRow> {
    const q = tx
      .select()
      .from(invoices)
      .where(and(eq(invoices.tenantId, tenantId), eq(invoices.id, id)));
    const [row] = await (lock ? q.for('update') : q);
    if (!row) throw new AppException('NOT_FOUND');
    return row;
  }

  private async toInvoice(
    tx: Tx,
    tenantId: string,
    inv: InvoiceRow,
  ): Promise<Invoice> {
    const [period] = await tx
      .select()
      .from(billingPeriods)
      .where(
        and(
          eq(billingPeriods.tenantId, tenantId),
          eq(billingPeriods.id, inv.periodId),
        ),
      );
    const [student] = await tx
      .select({ fullName: students.fullName })
      .from(students)
      .where(
        and(eq(students.tenantId, tenantId), eq(students.id, inv.studentId)),
      );
    const tz = await this.timezone(tx, tenantId);
    const lines = await tx
      .select()
      .from(invoiceLines)
      .where(
        and(
          eq(invoiceLines.tenantId, tenantId),
          eq(invoiceLines.invoiceId, inv.id),
        ),
      )
      .orderBy(asc(invoiceLines.position));
    const at = (d: Date | null) => (d ? formatInZone(d, tz) : null);
    let shown = lines.map(toLine);
    let totalAmount = inv.totalAmount;
    let clampedAmount = inv.clampedAmount;
    if (inv.status === 'draft') {
      // Hai dòng xem trước (điều chỉnh kỳ trước, chuyển kỳ) tính lại theo số liệu hiện tại, không ghi (GET không đổi dữ liệu).
      const { previews } = await previewDrafts(
        tx,
        tenantId,
        [{ id: inv.id, studentId: inv.studentId }],
        period!.periodMonth,
      );
      const pv = previews.get(inv.id)!;
      const virtual = (
        kind: 'carry_over' | 'prev_adjustment',
        key: string,
        description: string,
        amount: number,
        more: Partial<Invoice['lines'][number]> = {},
      ): Invoice['lines'][number] => ({
        id: stableUuid(`${kind}:${inv.id}:${key}`),
        kind,
        description,
        amount,
        charged: true,
        notChargedReason: null,
        sessionId: null,
        sessionDate: null,
        className: null,
        adjustmentReason: null,
        ...more,
      });
      shown = shown.filter(
        (l) => l.kind !== 'carry_over' && l.kind !== 'prev_adjustment',
      );
      for (const a of pv.adjustments)
        shown.push(
          virtual(
            'prev_adjustment',
            a.sessionId,
            prevAdjustmentDescription(a),
            a.amount,
            {
              sessionId: a.sessionId,
              sessionDate: a.date || null,
              className: a.className,
            },
          ),
        );
      if (pv.carry)
        shown.push(
          virtual(
            'carry_over',
            'carry',
            pv.carry > 0 ? 'Nợ kỳ trước' : 'Trả thừa kỳ trước',
            pv.carry,
          ),
        );
      const plan = planCarryOver(pv.charges, pv.carry);
      totalAmount = plan.total;
      clampedAmount = plan.clamped;
    }
    return {
      id: inv.id,
      periodId: inv.periodId,
      periodMonth: period!.periodMonth,
      code: inv.code,
      transferNote: inv.transferNote,
      qrPayload: inv.qrPayload,
      status: inv.status as Invoice['status'],
      studentId: inv.studentId,
      studentName: student?.fullName ?? '',
      totalAmount,
      paidAmount: inv.paidAmount,
      carriedAmount: inv.carriedAmount,
      remainingAmount:
        inv.status === 'void' || inv.status === 'draft'
          ? 0
          : remainingOf(inv.totalAmount, inv.paidAmount, inv.carriedAmount),
      dueDate: period!.dueDate,
      issuedAt: at(inv.issuedAt),
      payout: inv.payout as Invoice['payout'],
      voidedAt: at(inv.voidedAt),
      voidReason: inv.voidReason,
      replacesInvoiceId: inv.replacesInvoiceId,
      replacementInvoiceId: inv.replacementInvoiceId,
      lines: shown,
      installmentNo: inv.installmentNo,
      installmentCount: inv.installmentCount,
      clampedAmount,
      createdAt: formatInZone(inv.createdAt, tz),
    };
  }

  /** Tổng xem trước hiện tại của mọi bản nháp trong kỳ: max(0, Σ dòng ngoài carry_over + số dư chuyển kỳ hiện tại); có phải bản thay thế, có chốt được không. */
  private async liveDraftTotals(
    tx: Tx,
    tenantId: string,
    periodId: string,
    periodMonth: string,
  ): Promise<Map<string, LiveDraft>> {
    const drafts = await tx
      .select({
        id: invoices.id,
        studentId: invoices.studentId,
        replaces: invoices.replacesInvoiceId,
      })
      .from(invoices)
      .where(
        and(
          eq(invoices.tenantId, tenantId),
          eq(invoices.periodId, periodId),
          eq(invoices.status, 'draft'),
        ),
      );
    const { previews } = await previewDrafts(tx, tenantId, drafts, periodMonth);
    return new Map(
      drafts.map((d) => {
        const pv = previews.get(d.id)!;
        const { total, issuable } = planCarryOver(pv.charges, pv.carry);
        return [d.id, { total, issuable, replacement: d.replaces !== null }];
      }),
    );
  }

  /** Số hóa đơn và tổng tiền theo trạng thái của các kỳ cho trước; `replacementDraftCount` gồm cả bản chưa chốt được, nơi gọi tính lại. */
  private async stats(tx: Tx, tenantId: string, periodIds: string[]) {
    const out = new Map<string, Stats>();
    if (!periodIds.length) return out;
    const rows = await tx
      .select({
        periodId: invoices.periodId,
        draftCount: sql<number>`count(*) filter (where ${invoices.status} = 'draft')::int`,
        issuedCount: sql<number>`count(*) filter (where ${invoices.status} not in ('draft', 'void'))::int`,
        voidCount: sql<number>`count(*) filter (where ${invoices.status} = 'void')::int`,
        replacementDraftCount: sql<number>`count(*) filter (where ${invoices.status} = 'draft' and ${invoices.replacesInvoiceId} is not null)::int`,
        draftTotalAmount: sql<number>`coalesce(sum(${invoices.totalAmount}) filter (where ${invoices.status} = 'draft'), 0)::bigint`,
        issuedTotalAmount: sql<number>`coalesce(sum(${invoices.totalAmount}) filter (where ${invoices.status} not in ('draft', 'void')), 0)::bigint`,
      })
      .from(invoices)
      .where(
        and(
          eq(invoices.tenantId, tenantId),
          sql`${invoices.periodId} in (${sql.join(
            periodIds.map((p) => sql`${p}::uuid`),
            sql`, `,
          )})`,
        ),
      )
      .groupBy(invoices.periodId);
    for (const r of rows)
      out.set(r.periodId, {
        draftCount: r.draftCount,
        issuedCount: r.issuedCount,
        voidCount: r.voidCount,
        replacementDraftCount: r.replacementDraftCount,
        draftTotalAmount: Number(r.draftTotalAmount),
        issuedTotalAmount: Number(r.issuedTotalAmount),
      });
    return out;
  }
}

interface LiveDraft {
  total: number;
  issuable: boolean;
  replacement: boolean;
}

/** Số bản nháp thay thế còn chốt được (cùng `issuable` với `issue()`), kể cả tổng 0 đ do số dư trả đủ. */
const issuableReplacements = (live: ReadonlyMap<string, LiveDraft>): number =>
  [...live.values()].filter((d) => d.replacement && d.issuable).length;

type Stats = Pick<
  BillingPeriod,
  | 'draftCount'
  | 'issuedCount'
  | 'voidCount'
  | 'replacementDraftCount'
  | 'draftTotalAmount'
  | 'issuedTotalAmount'
>;

const EMPTY: Stats = {
  draftCount: 0,
  issuedCount: 0,
  voidCount: 0,
  replacementDraftCount: 0,
  draftTotalAmount: 0,
  issuedTotalAmount: 0,
};

const toPeriod = (r: PeriodRow, s: Stats = EMPTY): BillingPeriod => ({
  id: r.id,
  periodMonth: r.periodMonth,
  closeDate: r.closeDate,
  dueDate: r.dueDate,
  status: r.status as BillingPeriod['status'],
  ...s,
});

const toLine = (l: LineRow): Invoice['lines'][number] => ({
  id: l.id,
  kind: l.kind as Invoice['lines'][number]['kind'],
  description: l.description,
  amount: l.amount,
  charged: l.charged,
  notChargedReason:
    l.notChargedReason as Invoice['lines'][number]['notChargedReason'],
  sessionId: l.sessionId,
  sessionDate: l.sessionDate,
  className: l.className,
  adjustmentReason: l.adjustmentReason,
});
