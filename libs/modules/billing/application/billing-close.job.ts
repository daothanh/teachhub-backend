import { Injectable, Logger } from '@nestjs/common';
import { and, eq, isNull, max } from 'drizzle-orm';
import { uuidv7 } from '@teachhub/core';
import {
  billingPeriods,
  invoiceLines,
  invoices,
  recordOutboxEvent,
  tenants,
  TxService,
  type Tx,
} from '@teachhub/db';
import { JobRuns } from '@teachhub/infra';
import { localDate } from '@teachhub/modules/schedule';
import {
  type PeriodDates,
  parseBillingSettings,
  closablePeriods,
} from '../domain/billing-period.js';
import { minuteOfDay, minutesUntilSendWindow } from '../domain/dunning.js';
import { loadCarryState, loadPrevAdjustments } from './carry-over.queries.js';
import { buildDraft, computeDrafts } from './invoice-drafts.js';

export const JOB_BILLING_CLOSE = 'billing.close';
/** Tên sự kiện outbox báo giáo viên bản nháp đã sẵn sàng (Technical Spec §3). */
export const BILLING_DRAFTS_READY = 'billing_drafts_ready';
export interface BillingDraftsReadyPayload extends Record<string, unknown> {
  periodId: string;
  periodMonth: string;
  draftCount: number;
  draftTotalAmount: number;
}

interface ReadyPeriod {
  periodId: string;
  periodMonth: string;
  count: number;
  total: number;
}
interface ClosedPeriod {
  draftCount: number;
  /** Nháp chốt được của kỳ (để gộp thông báo), null = không có. */
  ready: ReadyPeriod | null;
}
const NONE: ClosedPeriod = { draftCount: 0, ready: null };

const LINE_CHUNK = 1000;
/** Mã lỗi Postgres (vd. 23505) của lỗi gốc, hoặc tên lỗi: không log message (có thể chứa dữ liệu học viên). */
const errorCode = (e: unknown): string => {
  const base = e instanceof Error ? (e.cause ?? e) : e;
  const code = (base as { code?: unknown }).code;
  return typeof code === 'string' ? code : ((base as Error)?.name ?? 'unknown');
};

/**
 * Job 02:00 tạo kỳ thu và bản nháp hóa đơn (S5-BE-05, US-7.2 AC1). Chạy bằng role worker (BYPASSRLS) nên mọi truy vấn
 * lọc `tenant_id` tường minh; "hôm nay" theo múi giờ từng tenant. Mỗi tenant một giao dịch (kỳ, hóa đơn, dòng, outbox
 * cùng commit); tenant lỗi không chặn tenant khác, có lỗi thì job ghi `failed` và ném lại để BullMQ thử lại.
 *
 * Idempotent: kỳ upsert theo (tenant, tháng) rồi khóa dòng kỳ và kiểm lại dưới khóa; học viên đã có hóa đơn nào trong kỳ (nháp, đã phát
 * hành hay đã hủy) thì bỏ qua; `invoices_draft_uq` là lớp chặn cuối. Chạy lại cùng ngày không tạo gì mới và không ghi outbox.
 *
 * Quy tắc kỳ, học viên tạm nghỉ/đã rời, buổi chưa điểm danh: xem đầu `domain/billing-period.ts` (D1–D5).
 */
@Injectable()
export class BillingCloseJob {
  private readonly log = new Logger(BillingCloseJob.name);
  /** Đồng hồ thật (khác `now` của cron); test ghi đè. */
  clock: () => Date = () => new Date();

  constructor(
    private readonly tx: TxService,
    private readonly runs: JobRuns,
  ) {}

  /**
   * Trả số bản nháp đã tạo. `now` do cron cố định theo thời điểm tạo job để lần BullMQ thử lại vẫn tính đúng kỳ.
   */
  run(now = new Date()): Promise<number> {
    return this.runs.track(JOB_BILLING_CLOSE, async () => {
      const tenantRows = await this.tx.run({ userId: null }, (t) =>
        t
          .select({
            id: tenants.id,
            tz: tenants.timezone,
            settings: tenants.settings,
          })
          .from(tenants)
          .where(isNull(tenants.deletedAt)),
      );
      let created = 0;
      let failed = 0;
      for (const tenant of tenantRows) {
        try {
          created += await this.tx.run({ userId: null }, async (t) => {
            const [last] = await t
              .select({ m: max(billingPeriods.periodMonth) })
              .from(billingPeriods)
              .where(eq(billingPeriods.tenantId, tenant.id));
            // Catch-up: mọi kỳ đã tới ngày chốt mà chưa có, cũ → mới, cùng một giao dịch (idempotent: chạy lại không có kỳ thiếu).
            let n = 0;
            const ready: ReadyPeriod[] = [];
            for (const period of closablePeriods(
              localDate(now, tenant.tz),
              parseBillingSettings(tenant.settings),
              last?.m ?? null,
            )) {
              const r = await this.closeTenant(t, tenant.id, tenant.tz, period);
              n += r.draftCount;
              if (r.ready) ready.push(r.ready);
            }
            await this.notifyReady(t, tenant.id, tenant.tz, ready);
            return n;
          });
        } catch (e) {
          failed += 1;
          this.log.error(`tenant ${tenant.id}: ${errorCode(e)}`);
        }
      }
      if (failed) throw new Error(`${failed} tenant không tạo được bản nháp`);
      return created;
    });
  }

  /**
   * MỘT sự kiện `billing_drafts_ready` cho cả lần chạy của tenant (catch-up nhiều kỳ không bắn mỗi kỳ một push): `periodId`/`periodMonth` là kỳ
   * mới nhất có nháp chốt được, `draftCount`/`draftTotalAmount` cộng các kỳ. Giờ yên lặng (Spec §6.7): job chạy 02:00 nên hẹn tới 07:00 giờ
   * tenant (ngoài khung 07:00–21:30 thì tới 07:00 kế tiếp) qua `next_attempt_at` của outbox, tính từ giờ chạy THẬT (`clock`), không từ
   * `job.timestamp` (lần BullMQ thử lại muộn không bị hẹn vào quá khứ/sai khung). Một sự kiện, một thông báo (khóa theo eventId): không gửi trùng.
   */
  private async notifyReady(
    t: Tx,
    tenantId: string,
    tz: string,
    ready: ReadyPeriod[],
  ): Promise<void> {
    const latest = ready.at(-1);
    if (!latest) return;
    const payload: BillingDraftsReadyPayload = {
      periodId: latest.periodId,
      periodMonth: latest.periodMonth,
      draftCount: ready.reduce((n, r) => n + r.count, 0),
      draftTotalAmount: ready.reduce((n, r) => n + r.total, 0),
    };
    const wall = this.clock();
    const waitMin = minutesUntilSendWindow(minuteOfDay(wall, tz));
    await recordOutboxEvent(t, {
      tenantId,
      type: BILLING_DRAFTS_READY,
      payload,
      ...(waitMin && {
        deliverAt: new Date(wall.getTime() + waitMin * 60_000),
      }),
    });
  }

  /**
   * Một kỳ của tenant trong giao dịch của `run`; trả số bản nháp mới và nháp chốt được. Kỳ đã có thì chỉ chạy lại đúng ngày chốt (bù học viên mới);
   * lỡ ngày chốt thì kỳ chưa có vẫn được tạo ở lần chạy sau (catch-up, `run` gọi từng kỳ cũ → mới). Kỳ chỉ được tạo khi có bản nháp.
   */
  private async closeTenant(
    t: Tx,
    tenantId: string,
    tz: string,
    period: PeriodDates,
  ): Promise<ClosedPeriod> {
    const periodWhere = and(
      eq(billingPeriods.tenantId, tenantId),
      eq(billingPeriods.periodMonth, period.periodMonth),
    );
    const [known] = await t.select().from(billingPeriods).where(periodWhere);
    if (known && !period.isCloseDay) return NONE;

    const invoicedStudents = async (periodId: string) =>
      new Set(
        (
          await t
            .select({ studentId: invoices.studentId })
            .from(invoices)
            .where(
              and(
                eq(invoices.tenantId, tenantId),
                eq(invoices.periodId, periodId),
              ),
            )
        ).map((r) => r.studentId),
      );
    const { drafts, classById } = await computeDrafts(t, tenantId, tz, period, {
      skip: async () =>
        known ? invoicedStudents(known.id) : new Set<string>(),
      warn: (message) => this.log.warn(message),
    });
    if (!drafts.size) return NONE;

    // Từ đây ghi: tạo kỳ nếu chưa có rồi khóa dòng kỳ để hai lần chạy chồng nhau nối tiếp nhau, và kiểm lại học viên đã có
    // hóa đơn dưới khóa.
    await t
      .insert(billingPeriods)
      .values({
        id: uuidv7(),
        tenantId,
        periodMonth: period.periodMonth,
        closeDate: period.closeDate,
        dueDate: period.dueDate,
      })
      .onConflictDoNothing();
    const [bp] = await t
      .select()
      .from(billingPeriods)
      .where(periodWhere)
      .for('update');
    if (!bp) throw new Error('không tạo được kỳ thu');
    const invoiced = await invoicedStudents(bp.id);

    let draftCount = 0;
    let readyCount = 0;
    let readyTotalAmount = 0;
    const lineRows: (typeof invoiceLines.$inferInsert)[] = [];
    const todo = [...drafts.values()].filter((d) => !invoiced.has(d.studentId));
    const todoIds = todo.map((d) => d.studentId);
    const prevAdj = await loadPrevAdjustments(
      t,
      tenantId,
      period.periodMonth,
      todoIds,
      classById,
    );
    // Dòng `carry_over` ở bản nháp chỉ là XEM TRƯỚC: không ghi sổ, không đụng hóa đơn cũ. Kết chuyển thật ở `issue()` (D6).
    const carry = await loadCarryState(
      t,
      tenantId,
      todoIds,
      period.periodMonth,
    );
    for (const d of todo) {
      const built = buildDraft(
        bp,
        d,
        prevAdj.get(d.studentId) ?? [],
        carry.get(d.studentId)?.carry ?? 0,
      );
      if (!built) {
        // Một hóa đơn vượt trần không được làm hỏng cả tenant mỗi đêm: bỏ qua, chỉ log mã lỗi và id học viên.
        this.log.error(
          `tenant ${tenantId} học viên ${d.studentId}: TOTAL_EXCEEDS_CAP`,
        );
        continue;
      }
      const [row] = await t
        .insert(invoices)
        .values(built.invoice)
        .onConflictDoNothing()
        .returning({ id: invoices.id });
      if (!row) continue; // đã có bản nháp (chạy chồng): bỏ qua
      draftCount += 1;
      // Chỉ nháp chốt được (có khoản phát sinh ≠ 0) tính vào thông báo "bản nháp sẵn sàng".
      if (built.plan.issuable) {
        readyCount += 1;
        readyTotalAmount += built.plan.total;
      }
      lineRows.push(...built.lines);
    }
    for (let i = 0; i < lineRows.length; i += LINE_CHUNK)
      await t.insert(invoiceLines).values(lineRows.slice(i, i + LINE_CHUNK));
    if (!draftCount) return NONE;

    // Kỳ đã `closed` mà có bản nháp chốt được mới (học viên vào muộn) thì quay lại `drafting`.
    if (bp.status === 'closed' && readyCount > 0)
      await t
        .update(billingPeriods)
        .set({ status: 'drafting' })
        .where(
          and(
            eq(billingPeriods.tenantId, tenantId),
            eq(billingPeriods.id, bp.id),
          ),
        );

    // Gộp thông báo ở `run`: một lần chạy catch-up chỉ một sự kiện cho cả tenant.
    return {
      draftCount,
      ready: readyCount
        ? {
            periodId: bp.id,
            periodMonth: bp.periodMonth,
            count: readyCount,
            total: readyTotalAmount,
          }
        : null,
    };
  }
}
