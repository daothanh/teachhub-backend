import {
  and,
  between,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
} from 'drizzle-orm';
import { MAX_VND, uuidv7 } from '@teachhub/core';
import {
  attendance,
  type billingPeriods,
  classes,
  enrollments,
  type invoiceLines,
  type invoices,
  scheduleRules,
  sessions,
  students,
  studentStatusHistory,
  type Tx,
} from '@teachhub/db';
import {
  generateSessions,
  localDate,
  MAX_HORIZON_DAYS,
} from '@teachhub/modules/schedule';
import {
  type ClassFee,
  type ClassSession,
  computeEnrollmentInvoice,
  type PeriodDates,
  type StatusChange,
  studentPeriodState,
} from '../domain/billing-period.js';
import {
  planCarryOver,
  type PrevAdjustment,
  prevAdjustmentDescription,
} from '../domain/carry-over.js';
import type { FeeType } from '../domain/invoice-calculator.js';
import { newLine } from './carry-over.queries.js';

/** Phần phát sinh trong kỳ của một học viên (gộp mọi lớp), chưa có điều chỉnh kỳ trước và chuyển kỳ. */
export interface InvoiceDraft {
  studentId: string;
  /** `invoiceId` rỗng tới khi `buildDraft` gán. */
  lines: (typeof invoiceLines.$inferInsert)[];
  total: number;
  courses: { no: number; count: number }[];
}

/**
 * Ngày các buổi của từng lớp trọn khóa theo cấu hình (US-7.1 AC5). Lớp không đủ cấu hình (không ngày kết thúc, chưa có quy tắc lặp,
 * khóa dài hơn mốc sinh buổi) vắng mặt trong kết quả và được cảnh báo: hóa đơn dùng shortcut đếm buổi hiện có.
 */
async function loadCourseDates(
  t: Tx,
  tenantId: string,
  tz: string,
  courses: (typeof classes.$inferSelect)[],
  warn: (message: string) => void,
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!courses.length) return out;
  const rules = await t
    .select({
      classId: scheduleRules.classId,
      id: scheduleRules.id,
      weekday: scheduleRules.weekday,
      startTime: scheduleRules.startTime,
      durationMin: scheduleRules.durationMin,
    })
    .from(scheduleRules)
    .where(
      and(
        eq(scheduleRules.tenantId, tenantId),
        inArray(
          scheduleRules.classId,
          courses.map((c) => c.id),
        ),
      ),
    );
  for (const c of courses) {
    const own = rules
      .filter((r) => r.classId === c.id)
      .map((r) => ({ ...r, startTime: r.startTime.slice(0, 5) }));
    const days = c.endDate
      ? (Date.parse(`${c.endDate}T00:00:00Z`) -
          Date.parse(`${c.startDate}T00:00:00Z`)) /
          86_400_000 +
        1
      : Infinity;
    if (!own.length || days > MAX_HORIZON_DAYS) {
      warn(
        `tenant ${tenantId} lớp ${c.id}: trọn khóa thiếu cấu hình tổng buổi (cần ngày kết thúc ≤ ${MAX_HORIZON_DAYS} ngày và quy tắc lặp), dùng số buổi hiện có`,
      );
      continue;
    }
    out.set(
      c.id,
      generateSessions(own, {
        classStart: c.startDate,
        classEnd: c.endDate,
        today: c.startDate,
        tz,
      }).map((g) => g.sessionDate),
    );
  }
  return out;
}

/**
 * Tính (chỉ đọc) phần phát sinh trong kỳ của từng học viên theo ghi danh, điểm danh và học phí hiện tại. `skip` trả học viên bỏ qua,
 * chỉ gọi khi có ghi danh để xét; `studentId` = chỉ tính cho học viên đó. `classById` là các lớp có thu phí trong kỳ.
 */
export async function computeDrafts(
  t: Tx,
  tenantId: string,
  tz: string,
  period: Pick<PeriodDates, 'periodMonth' | 'periodEnd'>,
  {
    skip,
    studentId,
    warn,
  }: {
    skip: () => Promise<ReadonlySet<string>>;
    studentId?: string;
    warn: (message: string) => void;
  },
): Promise<{
  drafts: Map<string, InvoiceDraft>;
  classById: Map<string, typeof classes.$inferSelect>;
}> {
  const drafts = new Map<string, InvoiceDraft>();
  // Lớp lưu trữ trước kỳ này không sinh phí mới; kỳ chứa ngày lưu trữ (giờ tenant) vẫn tính như thường.
  const classRows = (
    await t
      .select()
      .from(classes)
      .where(and(eq(classes.tenantId, tenantId), isNotNull(classes.feeType)))
  ).filter(
    (c) => !c.archivedAt || localDate(c.archivedAt, tz) >= period.periodMonth,
  );
  const classById = new Map(classRows.map((c) => [c.id, c]));
  if (!classRows.length) return { drafts, classById };

  const enrollmentRows = await t
    .select({
      classId: enrollments.classId,
      studentId: enrollments.studentId,
      joinedOn: enrollments.joinedOn,
      leftOn: enrollments.leftOn,
      feeOverride: enrollments.feeOverride,
      status: students.status,
    })
    .from(enrollments)
    .innerJoin(
      students,
      and(
        eq(students.tenantId, enrollments.tenantId),
        eq(students.id, enrollments.studentId),
      ),
    )
    .where(
      and(
        eq(enrollments.tenantId, tenantId),
        inArray(
          enrollments.classId,
          classRows.map((c) => c.id),
        ),
        studentId ? eq(enrollments.studentId, studentId) : undefined,
        lte(enrollments.joinedOn, period.periodEnd),
        or(
          isNull(enrollments.leftOn),
          gt(enrollments.leftOn, period.periodMonth),
        ),
      ),
    );
  if (!enrollmentRows.length) return { drafts, classById };

  // Tính cho một học viên (đang giữ khóa của tenant) thì chỉ đọc buổi và lịch của lớp học viên đó học; `classById` vẫn đủ lớp.
  const enrolled = new Set(enrollmentRows.map((r) => r.classId));
  const billed = studentId
    ? classRows.filter((c) => enrolled.has(c.id))
    : classRows;
  const classIds = billed.map((c) => c.id);
  const courses = billed.filter((c) => c.feeType === 'course');
  const courseIds = courses.map((c) => c.id);

  // Lịch sử đổi trạng thái để xét học viên theo kỳ (D4): ngày đổi theo giờ tenant, cũ → mới.
  const history = new Map<string, StatusChange[]>();
  const studentIds = [...new Set(enrollmentRows.map((r) => r.studentId))];
  for (let i = 0; i < studentIds.length; i += 5000) {
    const rows = await t
      .select({
        studentId: studentStatusHistory.studentId,
        from: studentStatusHistory.fromStatus,
        to: studentStatusHistory.toStatus,
        at: studentStatusHistory.changedAt,
      })
      .from(studentStatusHistory)
      .where(
        and(
          eq(studentStatusHistory.tenantId, tenantId),
          inArray(
            studentStatusHistory.studentId,
            studentIds.slice(i, i + 5000),
          ),
        ),
      )
      .orderBy(studentStatusHistory.changedAt, studentStatusHistory.id);
    for (const r of rows) {
      const list = history.get(r.studentId) ?? [];
      list.push({ from: r.from, to: r.to, on: localDate(r.at, tz) });
      history.set(r.studentId, list);
    }
  }

  const existing = await skip();

  // Lớp trọn khóa cần mọi buổi (đếm tổng và còn lại); lớp khác chỉ cần buổi trong tháng của kỳ.
  const sessionRows = await t
    .select({
      id: sessions.id,
      classId: sessions.classId,
      date: sessions.sessionDate,
      status: sessions.status,
      isMakeup: sessions.isMakeup,
      makeupOf: sessions.makeupOf,
    })
    .from(sessions)
    .where(
      and(
        eq(sessions.tenantId, tenantId),
        inArray(sessions.classId, classIds),
        courseIds.length
          ? or(
              inArray(sessions.classId, courseIds),
              between(
                sessions.sessionDate,
                period.periodMonth,
                period.periodEnd,
              ),
            )
          : between(sessions.sessionDate, period.periodMonth, period.periodEnd),
      ),
    );
  const sessionsByClass = new Map<string, ClassSession[]>();
  const dateOf = new Map<string, string>();
  for (const s of sessionRows) {
    dateOf.set(s.id, s.date);
    const list = sessionsByClass.get(s.classId) ?? [];
    list.push({ ...s, status: s.status as ClassSession['status'] });
    sessionsByClass.set(s.classId, list);
  }

  // Điểm danh của các buổi trong kỳ, theo học viên.
  const periodSessionIds = sessionRows
    .filter((s) => s.date >= period.periodMonth && s.date <= period.periodEnd)
    .map((s) => s.id);
  const attByStudent = new Map<string, Map<string, string>>();
  for (let i = 0; i < periodSessionIds.length; i += 5000) {
    const rows = await t
      .select({
        studentId: attendance.studentId,
        sessionId: attendance.sessionId,
        status: attendance.status,
      })
      .from(attendance)
      .where(
        and(
          eq(attendance.tenantId, tenantId),
          inArray(attendance.sessionId, periodSessionIds.slice(i, i + 5000)),
          studentId ? eq(attendance.studentId, studentId) : undefined,
        ),
      );
    for (const r of rows) {
      const m = attByStudent.get(r.studentId) ?? new Map<string, string>();
      m.set(r.sessionId, r.status);
      attByStudent.set(r.studentId, m);
    }
  }

  // Trọn khóa: tổng buổi theo cấu hình lớp (quy tắc lặp trong [ngày bắt đầu, ngày kết thúc]); lớp thiếu cấu hình dùng shortcut đếm buổi.
  const courseDates = await loadCourseDates(t, tenantId, tz, courses, warn);

  // Gộp mọi lớp của một học viên thành một hóa đơn (lớp theo tên cho thứ tự dòng ổn định).
  const ordered = [...enrollmentRows].sort(
    (a, b) =>
      (classById.get(a.classId)?.name ?? '').localeCompare(
        classById.get(b.classId)?.name ?? '',
      ) || a.studentId.localeCompare(b.studentId),
  );
  for (const row of ordered) {
    if (existing.has(row.studentId)) continue;
    const c = classById.get(row.classId);
    if (!c) continue;
    // D4: trạng thái học viên theo kỳ (mốc đổi tính theo ngày địa phương của tenant).
    const state = studentPeriodState(
      row.status,
      history.get(row.studentId) ?? [],
      period.periodEnd,
    );
    if (!state || (state.leftOn && state.leftOn <= period.periodMonth))
      continue;
    const enr = {
      ...row,
      leftOn:
        state.leftOn && (!row.leftOn || state.leftOn < row.leftOn)
          ? state.leftOn
          : row.leftOn,
    };
    const fee: ClassFee = {
      className: c.name,
      feeType: c.feeType as FeeType,
      feeAmount: c.feeAmount!,
      feeRules: c.feeRules,
      courseDates: courseDates.get(c.id) ?? null,
    };
    const r = computeEnrollmentInvoice(
      fee,
      enr,
      period,
      sessionsByClass.get(c.id) ?? [],
      attByStudent.get(enr.studentId) ?? new Map(),
      { paused: state.paused },
    );
    if (!r || !r.result.lines.length) continue;
    const d = drafts.get(enr.studentId) ?? {
      studentId: enr.studentId,
      lines: [],
      total: 0,
      courses: [],
    };
    for (const l of r.result.lines) {
      d.lines.push({
        id: uuidv7(),
        tenantId,
        invoiceId: '', // gán khi có id hóa đơn
        position: d.lines.length + 1,
        kind: l.kind,
        description: l.description,
        amount: l.amount,
        charged: l.charged ?? true,
        notChargedReason:
          l.kind === 'session' && l.charged === false ? l.reason! : null,
        sessionId: l.sessionId ?? null,
        sessionDate: l.sessionId ? (dateOf.get(l.sessionId) ?? null) : null,
        className: c.name,
        adjustmentReason: null,
      });
    }
    // Tổng = Σ dòng thô của mọi ghi danh, cắt ở mức hóa đơn (cùng công thức với xem trước, `adjust` và `issue`).
    d.total += r.result.lines.reduce((n, l) => n + l.amount, 0);
    if (r.installmentNo && r.installmentCount)
      d.courses.push({ no: r.installmentNo, count: r.installmentCount });
    drafts.set(enr.studentId, d);
  }
  return { drafts, classById };
}

/**
 * Dựng dòng hóa đơn nháp và các dòng tiền (nơi gọi tự chèn); `carry` = số dư chuyển kỳ xem trước (dương = nợ, âm = trả thừa).
 * Trả null khi tổng vượt trần `MAX_VND`.
 */
export function buildDraft(
  bp: Pick<typeof billingPeriods.$inferSelect, 'id' | 'tenantId'>,
  draft: InvoiceDraft,
  adjustments: PrevAdjustment[],
  carry: number,
  { replacesInvoiceId }: { replacesInvoiceId?: string } = {},
): {
  invoice: typeof invoices.$inferInsert;
  lines: (typeof invoiceLines.$inferInsert)[];
  plan: ReturnType<typeof planCarryOver>;
} | null {
  if (draft.total > MAX_VND) return null;
  const plan = planCarryOver(
    draft.total + adjustments.reduce((n, a) => n + a.amount, 0),
    carry,
  );
  if (plan.total > MAX_VND) return null;
  const id = uuidv7();
  // Thông tin đợt chỉ ghi khi hóa đơn có đúng một lớp trọn khóa.
  const course = draft.courses.length === 1 ? draft.courses[0]! : null;
  const lines = draft.lines.map((l) => ({ ...l, invoiceId: id }));
  const extra = (
    kind: string,
    description: string,
    amount: number,
    more: Partial<typeof invoiceLines.$inferInsert> = {},
  ) =>
    lines.push(
      newLine(
        bp.tenantId,
        id,
        lines.length + 1,
        kind,
        description,
        amount,
        more,
      ),
    );
  if (carry)
    extra('carry_over', carry > 0 ? 'Nợ kỳ trước' : 'Trả thừa kỳ trước', carry);
  for (const a of adjustments)
    extra('prev_adjustment', prevAdjustmentDescription(a), a.amount, {
      sessionId: a.sessionId,
      sessionDate: a.date || null,
      className: a.className,
    });
  return {
    invoice: {
      id,
      tenantId: bp.tenantId,
      periodId: bp.id,
      studentId: draft.studentId,
      totalAmount: plan.total,
      clampedAmount: plan.clamped,
      installmentNo: course?.no ?? null,
      installmentCount: course?.count ?? null,
      replacesInvoiceId,
    },
    lines,
    plan,
  };
}
