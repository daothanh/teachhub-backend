import { Injectable } from '@nestjs/common';
import { PlanService } from '@teachhub/modules/subscription';
import {
  and,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  min,
  ne,
  sql,
} from 'drizzle-orm';
import {
  AppException,
  type PageQuery,
  type Paginated,
  paginated,
  toLimitOffset,
  uuidv7,
} from '@teachhub/core';
import {
  acknowledgements,
  branches,
  classes,
  enrollments,
  sessions,
  students,
  type Tx,
  writeAudit,
} from '@teachhub/db';
import {
  localDate,
  ScheduleRulesReader,
  ScheduleService,
} from '@teachhub/modules/schedule';
import {
  BillingPeriodsReader,
  type FeeRules,
  type FeeType,
} from '@teachhub/modules/billing';
import {
  classFeeErrors,
  dropTypeBoundFields,
  type OverrideShape,
  resolveFeeRules,
} from '../domain/class-fee.js';
import { classDraftErrors } from '../domain/class-rules.js';
import { mergeNotificationSettings } from '../domain/notification-settings.js';
import { classWarnings } from '../domain/class-warnings.js';
import type {
  Class,
  ClassCreated,
  ClassUpdated,
  CreateClassRequest,
  UpdateClassRequest,
} from '../http/classes.schemas.js';

type ClassRow = typeof classes.$inferSelect;

/** Quy tắc đã lưu khi PATCH không gửi `feeRules`: chỉ trọn khóa giữ số đợt, kiểu khác đưa về 1 trước khi kiểm. */
const keepStoredRules = (
  stored: Partial<FeeRules> | null,
  type: FeeType | null,
): Partial<FeeRules> | null =>
  stored && type !== 'course' ? { ...stored, installments: 1 } : stored;

/**
 * Lớp của tenant (US-1.1). RLS (`classes_staff_all`) là lớp phòng thủ thứ hai; mọi truy vấn vẫn lọc `tenant_id`
 * tường minh. Lớp của tenant khác → không thấy dòng → NOT_FOUND (không phân biệt "không tồn tại").
 */
@Injectable()
export class ClassesService {
  constructor(
    private readonly rules: ScheduleRulesReader,
    private readonly schedule: ScheduleService,
    private readonly planService: PlanService,
    private readonly periods: BillingPeriodsReader,
  ) {}

  async list(
    tx: Tx,
    tenantId: string,
    query: PageQuery & { status: 'active' | 'archived' },
  ): Promise<Paginated<Class>> {
    const where = and(
      eq(classes.tenantId, tenantId),
      eq(classes.status, query.status),
    );
    const [rows, [total]] = await Promise.all([
      tx
        .select()
        .from(classes)
        .where(where)
        .orderBy(desc(classes.createdAt), desc(classes.id))
        .limit(toLimitOffset(query).limit)
        .offset(toLimitOffset(query).offset),
      tx.select({ n: count() }).from(classes).where(where),
    ]);
    return paginated(
      await this.hydrate(tx, tenantId, rows),
      total?.n ?? 0,
      query,
    );
  }

  async get(tx: Tx, tenantId: string, id: string): Promise<Class> {
    const [row] = await tx
      .select()
      .from(classes)
      .where(and(eq(classes.tenantId, tenantId), eq(classes.id, id)));
    if (!row) throw new AppException('NOT_FOUND');
    return (await this.hydrate(tx, tenantId, [row]))[0]!;
  }

  async create(
    tx: Tx,
    ctx: { tenantId: string; userId: string },
    body: CreateClassRequest,
  ): Promise<ClassCreated> {
    // Hạn mức gói (US-0.7 AC1): lớp đang hoạt động vượt max_active_classes → 402 PLAN_LIMIT_EXCEEDED.
    await this.planService.assertCanAdd(tx, ctx.tenantId, 'classes');
    const [branch] = await tx
      .select({ id: branches.id })
      .from(branches)
      .where(
        and(eq(branches.tenantId, ctx.tenantId), eq(branches.isDefault, true)),
      );
    if (!branch) throw new AppException('INTERNAL_ERROR');
    const [row] = await tx
      .insert(classes)
      .values({
        id: body.id ?? uuidv7(),
        tenantId: ctx.tenantId,
        branchId: branch.id,
        name: body.name,
        subject: body.subject,
        grade: body.grade,
        mode: body.mode,
        location: body.location ?? null,
        capacity: body.capacity ?? null,
        startDate: body.startDate,
        endDate: body.endDate ?? null,
        createdBy: ctx.userId,
      })
      .onConflictDoNothing()
      .returning();
    // `id` do client gửi đã có (kể cả ở tenant khác): không tiết lộ, coi như dữ liệu cũ.
    if (!row) throw new AppException('CONFLICT_STALE');
    const [created] = await this.hydrate(tx, ctx.tenantId, [row]);
    return { ...created!, warnings: classWarnings(row) };
  }

  /**
   * Ghi xác nhận "Tôi đã hiểu, vẫn tạo" (US-9.3 AC3). Chỉ nhận mã đang có trong cảnh báo hiện tại của lớp; gọi lại cùng mã không
   * ghi trùng (unique tenant, kind, lớp, mã). Lớp của tenant khác → NOT_FOUND.
   */
  async acknowledgeWarning(
    tx: Tx,
    ctx: { tenantId: string; userId: string },
    id: string,
    code: string,
  ): Promise<void> {
    const [row] = await tx
      .select()
      .from(classes)
      .where(and(eq(classes.tenantId, ctx.tenantId), eq(classes.id, id)));
    if (!row) throw new AppException('NOT_FOUND');
    if (!classWarnings(row).some((w) => w.code === code)) {
      throw new AppException('VALIDATION_FAILED', undefined, {
        code: ['Lớp này không có cảnh báo này để xác nhận.'],
      });
    }
    await tx
      .insert(acknowledgements)
      .values({
        id: uuidv7(),
        tenantId: ctx.tenantId,
        kind: 'class_warning',
        entityId: id,
        code,
        userId: ctx.userId,
      })
      .onConflictDoNothing();
  }

  async update(
    tx: Tx,
    tenantId: string,
    id: string,
    body: UpdateClassRequest,
  ): Promise<ClassUpdated> {
    const [cur] = await tx
      .select()
      .from(classes)
      .where(and(eq(classes.tenantId, tenantId), eq(classes.id, id)))
      .for('update');
    if (!cur) throw new AppException('NOT_FOUND');
    if (cur.status === 'archived') throw new AppException('CONFLICT_STALE');
    const {
      feeType,
      feeAmount,
      feeRules,
      notificationSettings,
      feeOverrides,
      dryRun: _dryRun,
      ...rest
    } = body;
    // Buổi đã điểm danh gắn với kỳ hạn cũ: khóa ngày bắt đầu (Figma J02).
    if (
      rest.startDate !== undefined &&
      rest.startDate !== cur.startDate &&
      (await this.firstAttended(tx, tenantId, [id])).has(id)
    ) {
      throw new AppException('CLASS_HAS_ATTENDANCE');
    }
    const patch = Object.fromEntries(
      Object.entries(rest).filter(([, v]) => v !== undefined),
    ) as typeof rest;
    const merged = { ...cur, ...patch };
    const errors = classDraftErrors({
      mode: merged.mode as 'offline' | 'online',
      location: merged.location ?? null,
      startDate: merged.startDate,
      endDate: merged.endDate ?? null,
    });
    // Học phí: kiểm trên bản đã gộp. Chỉ đụng tới cột học phí khi request có gửi trường học phí.
    const feeTouched = [feeType, feeAmount, feeRules].some(
      (v) => v !== undefined,
    );
    const nextType = (
      feeType !== undefined ? feeType : cur.feeType
    ) as FeeType | null;
    const nextAmount = feeAmount !== undefined ? feeAmount : cur.feeAmount;
    // `feeRules` thiếu = giữ quy tắc đã lưu (bỏ học phí thì bỏ luôn); `null` = về mặc định; object = thay toàn bộ.
    const nextRules =
      feeRules !== undefined
        ? feeRules
        : nextType === null
          ? null
          : keepStoredRules(cur.feeRules as Partial<FeeRules> | null, nextType);
    if (nextType !== null || nextAmount !== null || nextRules !== null) {
      Object.assign(
        errors,
        classFeeErrors({
          feeType: nextType,
          feeAmount: nextAmount,
          feeRules: nextRules,
          endDate: merged.endDate ?? null,
          scheduleRuleCount:
            nextType === 'course'
              ? ((await this.rules.byClass(tx, tenantId, [id])).get(id)
                  ?.length ?? 0)
              : 0,
        }),
      );
    }
    if (Object.keys(errors).length) {
      throw new AppException('VALIDATION_FAILED', undefined, errors);
    }
    const feePatch = feeTouched
      ? {
          feeType: nextType,
          feeAmount: nextAmount,
          feeRules: resolveFeeRules(nextType, nextRules),
        }
      : {};
    const settingsPatch = notificationSettings
      ? {
          notificationSettings: mergeNotificationSettings(
            cur.notificationSettings,
            notificationSettings,
          ),
        }
      : {};
    const set = { ...patch, ...feePatch, ...settingsPatch };
    // Patch rỗng: Drizzle không nhận `set({})`, không có gì để ghi thì giữ nguyên dòng.
    const overrideCount = feeTouched
      ? await this.countOverrides(tx, tenantId, id)
      : 0;
    const [row] = Object.keys(set).length
      ? await tx
          .update(classes)
          .set(set)
          .where(and(eq(classes.tenantId, tenantId), eq(classes.id, id)))
          .returning()
      : [cur];
    // Đổi hoặc bỏ kiểu học phí: số tiền / số đợt riêng của học viên mang nghĩa theo kiểu cũ, bỏ để không tính sai im lặng.
    if (feeOverrides === 'clear') {
      await this.dropOverrideFee(tx, tenantId, id, true);
    } else if (cur.feeType !== null && nextType !== cur.feeType) {
      await this.dropOverrideFee(tx, tenantId, id, false);
    }
    // Đổi kỳ hạn lớp → buổi dự kiến tương lai phải khớp lại (cắt phần quá hạn, sinh phần mở rộng), buổi đổi thì báo phụ huynh.
    if (row!.startDate !== cur.startDate || row!.endDate !== cur.endDate) {
      await this.schedule.reconcileAndNotify(tx, tenantId, row!);
    }
    const feeOf = (r: ClassRow) => ({
      feeType: r.feeType as FeeType | null,
      feeAmount: r.feeAmount,
      feeRules: resolveFeeRules(
        r.feeType as FeeType | null,
        r.feeRules as Partial<FeeRules> | null,
      ),
    });
    return {
      ...(await this.hydrate(tx, tenantId, [row!]))[0]!,
      feeChange: feeTouched
        ? {
            before: feeOf(cur),
            after: feeOf(row!),
            appliesFromPeriod: await this.periods.firstUnbilled(tx, tenantId),
            overrideCount,
          }
        : null,
    };
  }

  /** Ghi danh chưa rời lớp đang có mức học phí riêng. */
  private async countOverrides(
    tx: Tx,
    tenantId: string,
    classId: string,
  ): Promise<number> {
    const [r] = await tx
      .select({ n: count() })
      .from(enrollments)
      .where(
        and(
          eq(enrollments.tenantId, tenantId),
          eq(enrollments.classId, classId),
          isNull(enrollments.leftOn),
          isNotNull(enrollments.feeOverride),
        ),
      );
    return r?.n ?? 0;
  }

  /** Ngày buổi sớm nhất đã có điểm danh, theo lớp (lớp chưa có điểm danh không có trong Map). */
  private async firstAttended(
    tx: Tx,
    tenantId: string,
    classIds: string[],
  ): Promise<Map<string, string>> {
    if (!classIds.length) return new Map();
    const rows = await tx
      .select({ classId: sessions.classId, on: min(sessions.sessionDate) })
      .from(sessions)
      .where(
        and(
          eq(sessions.tenantId, tenantId),
          inArray(sessions.classId, classIds),
          sql`exists (select 1 from attendance a where a.session_id = ${sessions.id})`,
        ),
      )
      .groupBy(sessions.classId);
    return new Map(rows.map((r) => [r.classId, r.on!]));
  }

  /**
   * Mức riêng của ghi danh mở: `all` = xóa hẳn (`feeOverrides = clear`); không thì chỉ bỏ `feeAmount`, `installments`
   * (đổi kiểu học phí), mức riêng thành rỗng thì về null.
   */
  private async dropOverrideFee(
    tx: Tx,
    tenantId: string,
    classId: string,
    all: boolean,
  ): Promise<void> {
    const rows = await tx
      .select({ id: enrollments.id, feeOverride: enrollments.feeOverride })
      .from(enrollments)
      .where(
        and(
          eq(enrollments.tenantId, tenantId),
          eq(enrollments.classId, classId),
          isNull(enrollments.leftOn),
          isNotNull(enrollments.feeOverride),
        ),
      );
    for (const r of rows) {
      const before = r.feeOverride as OverrideShape;
      const after = all ? null : dropTypeBoundFields(before);
      if (!all && before.feeAmount === null && before.installments === null)
        continue;
      await tx
        .update(enrollments)
        .set({ feeOverride: after })
        .where(
          and(eq(enrollments.tenantId, tenantId), eq(enrollments.id, r.id)),
        );
      await writeAudit(tx, {
        tenantId,
        entity: 'enrollments',
        entityId: r.id,
        action: 'update',
        before: { feeOverride: before },
        after: { feeOverride: after },
      });
    }
  }

  /**
   * Gọi lại trên lớp đã lưu trữ vẫn trả lớp hiện tại (không đổi `archivedAt`, không đụng ghi danh). Lần đầu: đóng mọi ghi danh
   * mở với `left_on` = ngày lưu trữ + 1 theo giờ tenant (quyết định PO); ghi danh vào sau đó thì `left_on` = `joined_on`
   * (CHECK `left_on >= joined_on`). `left_on` loại trừ: billing tính tới hết ngày lưu trữ.
   */
  async archive(tx: Tx, tenantId: string, id: string): Promise<Class> {
    const [row] = await tx
      .update(classes)
      .set({ status: 'archived', archivedAt: sql`now()` })
      .where(
        and(
          eq(classes.tenantId, tenantId),
          eq(classes.id, id),
          eq(classes.status, 'active'),
        ),
      )
      .returning();
    if (!row) return this.get(tx, tenantId, id);
    const today = localDate(
      row.archivedAt!,
      await this.schedule.timezone(tx, tenantId),
    );
    // Ngày lưu trữ + 1: buổi dạy trong ngày lưu trữ vẫn tính phí và còn học viên trong danh sách điểm danh.
    const closed = await tx
      .update(enrollments)
      .set({
        leftOn: sql`greatest(${enrollments.joinedOn}, ${today}::date + 1)`,
      })
      .where(
        and(
          eq(enrollments.tenantId, tenantId),
          eq(enrollments.classId, id),
          isNull(enrollments.leftOn),
        ),
      )
      .returning({ id: enrollments.id, leftOn: enrollments.leftOn });
    for (const e of closed) {
      await writeAudit(tx, {
        tenantId,
        entity: 'enrollments',
        entityId: e.id,
        action: 'update',
        before: { leftOn: null },
        after: { leftOn: e.leftOn, reason: 'class_archived' },
      });
    }
    return (await this.hydrate(tx, tenantId, [row]))[0]!;
  }

  /** Ghép `enrolledCount` (ghi danh mở, học viên chưa nghỉ) và `scheduleRules` (qua cổng của module schedule). */
  private async hydrate(
    tx: Tx,
    tenantId: string,
    rows: ClassRow[],
  ): Promise<Class[]> {
    const counts = rows.length
      ? await tx
          .select({ classId: enrollments.classId, n: count() })
          .from(enrollments)
          .innerJoin(students, eq(students.id, enrollments.studentId))
          .where(
            and(
              eq(enrollments.tenantId, tenantId),
              eq(students.tenantId, tenantId),
              inArray(
                enrollments.classId,
                rows.map((r) => r.id),
              ),
              isNull(enrollments.leftOn),
              ne(students.status, 'left'),
            ),
          )
          .groupBy(enrollments.classId)
      : [];
    const enrolled = new Map(counts.map((c) => [c.classId, c.n]));
    const ids = rows.map((r) => r.id);
    const rules = await this.rules.byClass(tx, tenantId, ids);
    const attended = await this.firstAttended(tx, tenantId, ids);
    const readOnly = rows.length
      ? await this.planService.readOnlyClassIds(tx, tenantId)
      : new Set<string>();
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      subject: r.subject,
      grade: r.grade,
      mode: r.mode as Class['mode'],
      location: r.location,
      capacity: r.capacity,
      startDate: r.startDate,
      endDate: r.endDate,
      status: r.status as Class['status'],
      enrolledCount: enrolled.get(r.id) ?? 0,
      feeType: r.feeType as FeeType | null,
      feeAmount: r.feeAmount,
      feeRules: resolveFeeRules(
        r.feeType as FeeType | null,
        r.feeRules as Partial<FeeRules> | null,
      ),
      scheduleRules: rules.get(r.id) ?? [],
      notificationSettings: mergeNotificationSettings(r.notificationSettings),
      reminderMinutes: r.reminderMinutes as Class['reminderMinutes'],
      weeklyDigest: r.weeklyDigest,
      firstAttendedOn: attended.get(r.id) ?? null,
      readOnly: readOnly.has(r.id),
      readOnlyReason: readOnly.has(r.id) ? ('plan_limit' as const) : null,
      createdAt: r.createdAt.toISOString(),
    }));
  }
}
