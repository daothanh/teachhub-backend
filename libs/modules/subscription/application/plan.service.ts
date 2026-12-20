import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, asc, count, eq, isNull, sql } from 'drizzle-orm';
import { AppException, type Env } from '@teachhub/core';
import {
  bankTransferOrders,
  classes,
  enrollments,
  planFeatures,
  plans,
  students,
  subscriptions,
  tenantFeatureOverrides,
  type Tx,
} from '@teachhub/db';
import {
  daysLeft,
  effectiveStatus,
  exceedsLimit,
  overLimit,
  planCodeOf,
  type PlanCode,
  type SubscriptionStatus,
} from '../domain/plan.js';
import type {
  PlanUsage,
  SubscriptionBankTransferOrder,
} from '../http/subscription.schemas.js';

type Limits = {
  max_active_classes: number | null;
  max_active_students: number | null;
};
type OrderRow = typeof bankTransferOrders.$inferSelect;

export function toOrder(r: OrderRow): SubscriptionBankTransferOrder {
  return {
    id: r.id,
    planCode: r.planCode as 'pro',
    amount: r.amount,
    transferNote: r.transferNote,
    payee: r.payee as SubscriptionBankTransferOrder['payee'],
    qrPayload: r.qrPayload,
    status: r.status as 'pending' | 'confirmed',
    createdAt: r.createdAt.toISOString(),
  };
}

/**
 * Nguồn sự thật duy nhất về gói của tenant (US-0.7, US-0.8): `subscriptions` + `plans.limits` + `plan_features`.
 * `plan-usage` và hạn mức 402 ở `POST /classes`, `POST /students` đều đọc qua đây.
 */
@Injectable()
export class PlanService {
  constructor(private readonly config: ConfigService<Env, true>) {}

  private async load(tx: Tx, tenantId: string, now: Date) {
    const [sub] = await tx
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.tenantId, tenantId));
    if (!sub) throw new AppException('INTERNAL_ERROR');
    const status = effectiveStatus(
      {
        status: sub.status as SubscriptionStatus,
        currentPeriodEnd: sub.currentPeriodEnd,
      },
      now,
    );
    const code = planCodeOf(status);
    const [plan] = await tx.select().from(plans).where(eq(plans.code, code));
    if (!plan) throw new AppException('INTERNAL_ERROR');
    return { sub, status, code, limits: plan.limits as Limits };
  }

  private async activeCounts(tx: Tx, tenantId: string) {
    const [c] = await tx
      .select({ n: count() })
      .from(classes)
      .where(and(eq(classes.tenantId, tenantId), eq(classes.status, 'active')));
    const [s] = await tx
      .select({ n: count() })
      .from(students)
      .where(
        and(eq(students.tenantId, tenantId), eq(students.status, 'active')),
      );
    return { classes: c?.n ?? 0, students: s?.n ?? 0 };
  }

  /**
   * Khóa hạn mức của tenant tới hết giao dịch: hai request song song của cùng tenant nối đuôi nhau, nếu không cả hai
   * cùng đếm thấy còn chỗ. Khóa advisory xact tái nhập được nên gọi trước rồi `assertCanAdd` gọi lại vẫn an toàn.
   */
  async lockLimits(tx: Tx, tenantId: string): Promise<void> {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${'plan-limit:' + tenantId}, 0))`,
    );
  }

  /** Chặn tạo thêm lớp/học sinh vượt giới hạn gói (US-0.7 AC1, AC2, AC4): 402 `PLAN_LIMIT_EXCEEDED`. */
  async assertCanAdd(
    tx: Tx,
    tenantId: string,
    kind: 'classes' | 'students',
    adding = 1,
  ): Promise<void> {
    await this.lockLimits(tx, tenantId);
    const { limits } = await this.load(tx, tenantId, new Date());
    const feature =
      kind === 'classes' ? 'max_active_classes' : 'max_active_students';
    const limit = limits[feature];
    if (limit === null) return;
    const current = (await this.activeCounts(tx, tenantId))[kind];
    if (exceedsLimit(current, adding, limit))
      throw new AppException('PLAN_LIMIT_EXCEEDED', {
        limit,
        current,
        attempted: adding,
        feature,
      });
  }

  /**
   * Lớp đang hoạt động ở chế độ chỉ đọc vì vượt giới hạn gói hiệu lực (Pro hết hạn/hết dùng thử, US-0.8 AC4): giữ
   * `max_active_classes` lớp tạo sớm nhất, phần còn lại chỉ đọc — cùng cách đếm với `readOnly.classCount` của `plan-usage`.
   */
  async readOnlyClassIds(tx: Tx, tenantId: string): Promise<Set<string>> {
    const { limits } = await this.load(tx, tenantId, new Date());
    const limit = limits.max_active_classes;
    if (limit === null) return new Set();
    const rows = await tx
      .select({ id: classes.id })
      .from(classes)
      .where(and(eq(classes.tenantId, tenantId), eq(classes.status, 'active')))
      .orderBy(asc(classes.createdAt), asc(classes.id))
      .offset(limit);
    return new Set(rows.map((r) => r.id));
  }

  /** Lớp chỉ đọc (`readOnlyClassIds`) → 402 `READONLY_PLAN_LIMIT`; lớp không tồn tại cho qua để caller trả 404. */
  async assertClassWritable(
    tx: Tx,
    tenantId: string,
    classId: string,
  ): Promise<void> {
    if ((await this.readOnlyClassIds(tx, tenantId)).has(classId))
      throw new AppException('READONLY_PLAN_LIMIT');
  }

  /**
   * Điểm danh buổi bắt đầu lúc `startsAt` có ghi được không theo gói: lớp không chỉ đọc, hoặc chỉ đọc nhưng buổi bắt đầu
   * TRƯỚC lúc lớp thành chỉ đọc (giáo viên điểm danh offline khi còn Pro). Lúc thành chỉ đọc = `current_period_end` của kỳ
   * Pro/dùng thử cuối đã hết (giờ server, không tin giờ thiết bị). Tenant chưa từng có kỳ (`free`) → không ân hạn.
   * shortcut: lớp thành chỉ đọc muộn hơn hạn kỳ (vd. lớp cũ hơn được khôi phục sau khi hết hạn) vẫn lấy hạn kỳ làm mốc.
   */
  async classWritableAt(
    tx: Tx,
    tenantId: string,
    classId: string,
    startsAt: Date,
  ): Promise<boolean> {
    if (!(await this.readOnlyClassIds(tx, tenantId)).has(classId)) return true;
    const { sub, status } = await this.load(tx, tenantId, new Date());
    return (
      status === 'expired' &&
      sub.currentPeriodEnd !== null &&
      startsAt.getTime() < sub.currentPeriodEnd.getTime()
    );
  }

  /**
   * Lời mời phụ huynh: học viên còn ghi danh mở mà MỌI lớp đều chỉ đọc → 402 `READONLY_PLAN_LIMIT`. Học viên chưa/không còn
   * học lớp nào vẫn mời được (không gắn với lớp chỉ đọc nào).
   */
  async assertStudentWritable(
    tx: Tx,
    tenantId: string,
    studentId: string,
  ): Promise<void> {
    const readOnly = await this.readOnlyClassIds(tx, tenantId);
    if (!readOnly.size) return;
    const open = await tx
      .select({ classId: enrollments.classId })
      .from(enrollments)
      .where(
        and(
          eq(enrollments.tenantId, tenantId),
          eq(enrollments.studentId, studentId),
          isNull(enrollments.leftOn),
        ),
      );
    if (open.length && open.every((e) => readOnly.has(e.classId)))
      throw new AppException('READONLY_PLAN_LIMIT');
  }

  /** Feature flag hiệu lực: cờ theo gói, tenant ghi đè (US-0.7 AC4). Khóa không có dòng nào coi là tắt. */
  private async featureMap(
    tx: Tx,
    tenantId: string,
    code: PlanCode,
  ): Promise<Map<string, boolean>> {
    const flags = await tx
      .select()
      .from(planFeatures)
      .where(eq(planFeatures.planCode, code))
      .orderBy(asc(planFeatures.featureKey));
    const overrides = await tx
      .select()
      .from(tenantFeatureOverrides)
      .where(eq(tenantFeatureOverrides.tenantId, tenantId));
    const byKey = new Map(flags.map((f) => [f.featureKey, f.enabled]));
    for (const o of overrides) byKey.set(o.featureKey, o.enabled);
    return byKey;
  }

  /** Tenant có dùng được tính năng `key` không (gói hiệu lực tại lúc gọi: Pro hết hạn là về cờ của Free ngay). */
  async hasFeature(tx: Tx, tenantId: string, key: string): Promise<boolean> {
    const { code } = await this.load(tx, tenantId, new Date());
    return (await this.featureMap(tx, tenantId, code)).get(key) ?? false;
  }

  async usage(tx: Tx, tenantId: string, now = new Date()): Promise<PlanUsage> {
    const { sub, status, code, limits } = await this.load(tx, tenantId, now);
    const counts = await this.activeCounts(tx, tenantId);

    const byKey = await this.featureMap(tx, tenantId, code);

    const [pending] = await tx
      .select()
      .from(bankTransferOrders)
      .where(
        and(
          eq(bankTransferOrders.tenantId, tenantId),
          eq(bankTransferOrders.status, 'pending'),
        ),
      );
    const end = status === 'free' ? null : sub.currentPeriodEnd;
    return {
      plan: {
        code,
        status,
        source:
          (sub.source as 'app_store' | 'play_store' | 'bank_transfer' | null) ??
          null,
        currentPeriodEnd: end?.toISOString() ?? null,
        daysLeft: end ? daysLeft(end, now) : null,
        trialUsedAt: sub.trialUsedAt?.toISOString() ?? null,
        trialAvailable: sub.trialUsedAt === null && code === 'free',
      },
      limits: {
        maxActiveClasses: limits.max_active_classes,
        maxActiveStudents: limits.max_active_students,
      },
      usage: { activeClasses: counts.classes, activeStudents: counts.students },
      readOnly: {
        classCount: overLimit(counts.classes, limits.max_active_classes),
        studentCount: overLimit(counts.students, limits.max_active_students),
      },
      features: [...byKey]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, enabled]) => ({ key, enabled })),
      proPriceVnd: this.config.get('PRO_PRICE_VND') ?? null,
      pendingBankTransferOrder: pending ? toOrder(pending) : null,
    };
  }
}
