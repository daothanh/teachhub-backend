import { Injectable } from '@nestjs/common';
import { PlanService } from '@teachhub/modules/subscription';
import { ReceivablesService } from '@teachhub/modules/billing';
import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNull,
  ne,
  sql,
} from 'drizzle-orm';
import {
  AppException,
  guardianInviteStatus,
  toLatestInvite,
  type PageQuery,
  type Paginated,
  paginated,
  toLimitOffset,
  uuidv7,
} from '@teachhub/core';
import {
  classes,
  enrollments,
  guardians,
  invites,
  latestInvitesByGuardian,
  studentStatusHistory,
  students,
  type Tx,
} from '@teachhub/db';
import { planGuardianSync } from '../domain/guardian-sync.js';
import { identityKey, type CleanImportRow } from '../domain/student-import.js';
import type {
  CreateStudentRequest,
  Student,
  StudentProfile,
  StudentProfileEnrollment,
  UpdateStudentRequest,
} from '../http/students.schemas.js';

type StudentRow = typeof students.$inferSelect;
type GuardianIn = CreateStudentRequest['guardians'][number];

const MAX_CANDIDATES = 5;
/** Chuẩn hóa như cột `full_name_unaccent` (cùng hàm CSDL) để so khớp và tìm kiếm. */
const normalized = (v: string) => sql`lower(app_private.f_unaccent(${v}))`;
const escapeLike = (v: string) => v.replace(/[\\%_]/g, '\\$&');

/** Mức học phí riêng của học viên trong `enrollments.fee_override` (jsonb); null khi kế thừa lớp hoặc không phải số nguyên. */
const feeOverrideAmount = (v: unknown): number | null => {
  if (typeof v !== 'object' || v === null || !('feeAmount' in v)) return null;
  const amount = (v as { feeAmount?: unknown }).feeAmount;
  return typeof amount === 'number' && Number.isInteger(amount) ? amount : null;
};

/**
 * Học viên của tenant (US-1.4). Không log họ tên, SĐT, body guardians; mọi truy vấn lọc `tenant_id` tường minh
 * (RLS là lớp thứ hai).
 */
@Injectable()
export class StudentsService {
  constructor(
    private readonly planService: PlanService,
    private readonly receivables: ReceivablesService,
  ) {}

  async list(
    tx: Tx,
    tenantId: string,
    query: PageQuery & {
      status: Student['status'];
      classId?: string | undefined;
      q?: string | undefined;
    },
  ): Promise<Paginated<Student>> {
    const where = and(
      eq(students.tenantId, tenantId),
      eq(students.status, query.status),
      query.q
        ? sql`${students.fullNameUnaccent} like '%' || ${normalized(escapeLike(query.q))} || '%'`
        : undefined,
      query.classId
        ? inArray(
            students.id,
            tx
              .select({ id: enrollments.studentId })
              .from(enrollments)
              .where(
                and(
                  eq(enrollments.tenantId, tenantId),
                  eq(enrollments.classId, query.classId),
                  isNull(enrollments.leftOn),
                ),
              ),
          )
        : undefined,
    );
    const { limit, offset } = toLimitOffset(query);
    const [rows, [total]] = await Promise.all([
      tx
        .select()
        .from(students)
        .where(where)
        .orderBy(asc(students.fullNameUnaccent), asc(students.id))
        .limit(limit)
        .offset(offset),
      tx.select({ n: count() }).from(students).where(where),
    ]);
    return paginated(
      await this.hydrate(tx, tenantId, rows),
      total?.n ?? 0,
      query,
    );
  }

  async create(
    tx: Tx,
    ctx: { tenantId: string; userId: string },
    body: CreateStudentRequest,
  ): Promise<Student> {
    // Học viên mới chưa có phụ huynh nào để trỏ tới → mọi `guardians[].id` đều không hợp lệ.
    const plan = planGuardianSync([], body.guardians);
    if (Object.keys(plan.errors).length) {
      throw new AppException('VALIDATION_FAILED', undefined, plan.errors);
    }
    if (!body.confirmNew) {
      const candidates = await this.duplicates(tx, ctx.tenantId, body);
      if (candidates.length) {
        throw new AppException('STUDENT_POSSIBLE_DUPLICATE', { candidates });
      }
    }
    // Hạn mức gói (US-0.7 AC2): học sinh đang học vượt max_active_students → 402 PLAN_LIMIT_EXCEEDED.
    await this.planService.assertCanAdd(tx, ctx.tenantId, 'students');
    const [row] = await tx
      .insert(students)
      .values({
        id: body.id ?? uuidv7(),
        tenantId: ctx.tenantId,
        fullName: body.fullName,
        dob: body.dob ?? null,
        school: body.school ?? null,
        schoolClass: body.schoolClass ?? null,
        note: body.note ?? null,
        createdBy: ctx.userId,
      })
      .onConflictDoNothing()
      .returning();
    // `id` do client gửi đã có (kể cả ở tenant khác): không tiết lộ, coi như dữ liệu cũ.
    if (!row) throw new AppException('CONFLICT_STALE');
    await this.insertGuardians(tx, ctx.tenantId, row.id, plan.toCreate);
    return (await this.hydrate(tx, ctx.tenantId, [row]))[0]!;
  }

  /**
   * Nhập lô (US-1.5): tìm hồ sơ có sẵn (không tính học viên đã nghỉ) theo họ tên chuẩn hóa + ngày sinh.
   * Trả map `identityKey` → id (hồ sơ tạo sớm nhất). Ngoài `StudentsService.create`: không kiểm hạn mức.
   */
  async findByIdentity(
    tx: Tx,
    tenantId: string,
    items: { fullName: string; dob: string | null }[],
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (!items.length) return out;
    const names = [...new Set(items.map((i) => i.fullName))];
    const rows = await tx
      .select({
        id: students.id,
        fullName: students.fullName,
        dob: students.dob,
      })
      .from(students)
      .where(
        and(
          eq(students.tenantId, tenantId),
          ne(students.status, 'left'),
          // Gộp khoảng trắng như `identityKey`: tên lưu "Nguyễn  An" vẫn khớp dòng nhập "Nguyễn An".
          sql`regexp_replace(${students.fullNameUnaccent}, '\\s+', ' ', 'g') in (${sql.join(names.map(normalized), sql`, `)})`,
        ),
      )
      .orderBy(desc(students.createdAt), desc(students.id));
    // Duyệt giảm dần theo thời gian rồi ghi đè → bản tạo sớm nhất thắng.
    for (const r of rows) out.set(identityKey(r.fullName, r.dob), r.id);
    return out;
  }

  /** Nhập lô (US-1.5): tạo nhiều học viên (+ phụ huynh nếu có SĐT) trong tx đã có; caller đã kiểm hạn mức. Trả id theo thứ tự vào. */
  async createManyForImport(
    tx: Tx,
    ctx: { tenantId: string; userId: string },
    items: CleanImportRow[],
  ): Promise<string[]> {
    if (!items.length) return [];
    const ids = items.map(() => uuidv7());
    await tx.insert(students).values(
      items.map((it, i) => ({
        id: ids[i]!,
        tenantId: ctx.tenantId,
        fullName: it.fullName,
        dob: it.dob,
        school: it.school,
        schoolClass: it.schoolClass,
        note: it.note,
        createdBy: ctx.userId,
      })),
    );
    const gs = items.flatMap((it, i) =>
      it.guardian
        ? [
            {
              id: uuidv7(),
              tenantId: ctx.tenantId,
              studentId: ids[i]!,
              fullName: it.guardian.fullName,
              relation: 'guardian' as const,
              phone: it.guardian.phone,
            },
          ]
        : [],
    );
    if (gs.length) await tx.insert(guardians).values(gs);
    return ids;
  }

  async update(
    tx: Tx,
    tenantId: string,
    id: string,
    body: UpdateStudentRequest,
  ): Promise<Student> {
    const [cur] = await tx
      .select()
      .from(students)
      .where(and(eq(students.tenantId, tenantId), eq(students.id, id)))
      // Không khóa khóa chính: trigger giới hạn phụ huynh (FOR NO KEY UPDATE) và FK từ ghi danh không chặn nhau.
      .for('no key update');
    if (!cur) throw new AppException('NOT_FOUND');

    if (body.guardians !== undefined) {
      const existing = await tx
        .select({
          id: guardians.id,
          phone: guardians.phone,
          email: guardians.email,
        })
        .from(guardians)
        .where(
          and(
            eq(guardians.tenantId, tenantId),
            eq(guardians.studentId, id),
            isNull(guardians.deletedAt),
          ),
        );
      const plan = planGuardianSync(
        existing.map((g) => g.id),
        body.guardians,
      );
      if (Object.keys(plan.errors).length) {
        throw new AppException('VALIDATION_FAILED', undefined, plan.errors);
      }
      // Gỡ trước, thêm sau: trigger giới hạn 2 phụ huynh chỉ đếm dòng chưa gỡ.
      if (plan.toRemove.length) {
        await tx
          .update(guardians)
          .set({ deletedAt: sql`now()` })
          .where(
            and(
              eq(guardians.tenantId, tenantId),
              inArray(guardians.id, plan.toRemove),
            ),
          );
        // Gỡ phụ huynh = thu hồi lời mời còn hiệu lực của họ (link/mã dùng được ngay sau đó là lỗ hổng).
        await tx
          .update(invites)
          .set({ status: 'revoked', revokedAt: sql`now()` })
          .where(
            and(
              eq(invites.tenantId, tenantId),
              inArray(invites.guardianId, plan.toRemove),
              eq(invites.status, 'pending'),
            ),
          );
      }
      const contactChanged: string[] = [];
      for (const g of plan.toUpdate) {
        const before = existing.find((e) => e.id === g.id);
        if (
          before &&
          (before.phone !== (g.phone ?? null) ||
            before.email !== (g.email ?? null))
        )
          contactChanged.push(g.id);
        // Lọc cả tenant_id và student_id: id của học viên/tenant khác không bao giờ khớp.
        await tx
          .update(guardians)
          .set({
            fullName: g.fullName,
            relation: g.relation,
            phone: g.phone ?? null,
            email: g.email ?? null,
          })
          .where(
            and(
              eq(guardians.id, g.id),
              eq(guardians.tenantId, tenantId),
              eq(guardians.studentId, id),
              isNull(guardians.deletedAt),
            ),
          );
      }
      // Đổi SĐT/email = lời mời cũ có thể đã gửi tới người khác: thu hồi như khi gỡ phụ huynh.
      if (contactChanged.length)
        await tx
          .update(invites)
          .set({ status: 'revoked', revokedAt: sql`now()` })
          .where(
            and(
              eq(invites.tenantId, tenantId),
              inArray(invites.guardianId, contactChanged),
              eq(invites.status, 'pending'),
            ),
          );
      await this.insertGuardians(tx, tenantId, id, plan.toCreate);
    }

    const patch = {
      fullName: body.fullName,
      dob: body.dob,
      school: body.school,
      schoolClass: body.schoolClass,
      note: body.note,
    };
    const set = Object.fromEntries(
      Object.entries(patch).filter(([, v]) => v !== undefined),
    );
    const [row] = Object.keys(set).length
      ? await tx
          .update(students)
          .set(set)
          .where(and(eq(students.tenantId, tenantId), eq(students.id, id)))
          .returning()
      : [cur];
    return (await this.hydrate(tx, tenantId, [row!]))[0]!;
  }

  /**
   * Hồ sơ học sinh tổng hợp (US-1.4, US-1.7): thông tin + phụ huynh, ghi danh kèm học phí riêng, lịch sử trạng thái,
   * công nợ (tái dùng `ReceivablesService.history`). Học viên của tenant khác → 404.
   */
  async profile(
    tx: Tx,
    tenantId: string,
    id: string,
  ): Promise<StudentProfile> {
    const [row] = await tx
      .select()
      .from(students)
      .where(and(eq(students.tenantId, tenantId), eq(students.id, id)));
    if (!row) throw new AppException('NOT_FOUND');

    const [{ guardians: gs }, enrollmentRows, statusRows, receivables] =
      await Promise.all([
        this.hydrate(tx, tenantId, [row]).then(([s]) => s!),
        tx
          .select({
            enrollmentId: enrollments.id,
            classId: classes.id,
            className: classes.name,
            subject: classes.subject,
            mode: classes.mode,
            classStatus: classes.status,
            joinedOn: enrollments.joinedOn,
            leftOn: enrollments.leftOn,
            dunningEnabled: enrollments.dunningEnabled,
            feeType: classes.feeType,
            classFeeAmount: classes.feeAmount,
            feeOverride: enrollments.feeOverride,
          })
          .from(enrollments)
          .innerJoin(
            classes,
            and(
              eq(classes.tenantId, enrollments.tenantId),
              eq(classes.id, enrollments.classId),
            ),
          )
          .where(
            and(
              eq(enrollments.tenantId, tenantId),
              eq(enrollments.studentId, id),
            ),
          )
          .orderBy(desc(enrollments.joinedOn), desc(enrollments.id)),
        tx
          .select({
            fromStatus: studentStatusHistory.fromStatus,
            toStatus: studentStatusHistory.toStatus,
            changedAt: studentStatusHistory.changedAt,
          })
          .from(studentStatusHistory)
          .where(
            and(
              eq(studentStatusHistory.tenantId, tenantId),
              eq(studentStatusHistory.studentId, id),
            ),
          )
          .orderBy(
            desc(studentStatusHistory.changedAt),
            desc(studentStatusHistory.id),
          ),
        this.receivables.history(tx, tenantId, id),
      ]);

    return {
      id: row.id,
      fullName: row.fullName,
      dob: row.dob,
      school: row.school,
      schoolClass: row.schoolClass,
      note: row.note,
      status: row.status as StudentProfile['status'],
      statusEffectiveOn: row.statusEffectiveOn,
      leftReason: row.leftReason,
      isReadonly: row.isReadonly,
      guardians: gs,
      enrollments: enrollmentRows.map((e) => ({
        enrollmentId: e.enrollmentId,
        classId: e.classId,
        className: e.className,
        subject: e.subject,
        mode: e.mode as StudentProfileEnrollment['mode'],
        classStatus: e.classStatus as StudentProfileEnrollment['classStatus'],
        joinedOn: e.joinedOn,
        leftOn: e.leftOn,
        dunningEnabled: e.dunningEnabled,
        feeType: e.feeType as StudentProfileEnrollment['feeType'],
        classFeeAmount: e.classFeeAmount,
        feeOverrideAmount: feeOverrideAmount(e.feeOverride),
      })),
      statusHistory: statusRows.map((s) => ({
        fromStatus: s.fromStatus as StudentProfile['status'],
        toStatus: s.toStatus as StudentProfile['status'],
        changedAt: s.changedAt.toISOString(),
      })),
      receivables,
    };
  }

  /** Ứng viên trùng: cùng họ tên (không phân biệt dấu/hoa thường) và cùng ngày sinh (cùng không có cũng tính). */
  private duplicates(
    tx: Tx,
    tenantId: string,
    body: CreateStudentRequest,
  ): Promise<
    {
      id: string;
      fullName: string;
      dob: string | null;
      school: string | null;
    }[]
  > {
    return tx
      .select({
        id: students.id,
        fullName: students.fullName,
        dob: students.dob,
        school: students.school,
      })
      .from(students)
      .where(
        and(
          eq(students.tenantId, tenantId),
          sql`${students.fullNameUnaccent} = ${normalized(body.fullName)}`,
          sql`${students.dob} is not distinct from ${body.dob ?? null}::date`,
        ),
      )
      .orderBy(asc(students.createdAt), asc(students.id))
      .limit(MAX_CANDIDATES);
  }

  private async insertGuardians(
    tx: Tx,
    tenantId: string,
    studentId: string,
    input: GuardianIn[],
  ): Promise<void> {
    if (!input.length) return;
    await tx
      .insert(guardians)
      .values(
        input.map((g) => ({
          id: uuidv7(),
          tenantId,
          studentId,
          fullName: g.fullName,
          relation: g.relation,
          phone: g.phone ?? null,
          email: g.email ?? null,
        })),
      )
      .catch((e: unknown) => {
        // Trigger giới hạn 2 phụ huynh chặn hai PATCH song song cùng vượt giới hạn (US-1.6 AC1).
        const code = (e as { cause?: { code?: string } }).cause?.code;
        if (code === '23514') {
          throw new AppException('VALIDATION_FAILED', undefined, {
            guardians: ['Tối đa 2 phụ huynh.'],
          });
        }
        throw e;
      });
  }

  private async hydrate(
    tx: Tx,
    tenantId: string,
    rows: StudentRow[],
  ): Promise<Student[]> {
    const gs = rows.length
      ? await tx
          .select()
          .from(guardians)
          .where(
            and(
              eq(guardians.tenantId, tenantId),
              inArray(
                guardians.studentId,
                rows.map((r) => r.id),
              ),
              isNull(guardians.deletedAt),
            ),
          )
          .orderBy(asc(guardians.createdAt), asc(guardians.id))
      : [];
    const latest = await latestInvitesByGuardian(
      tx,
      tenantId,
      gs.map((g) => g.id),
    );
    const now = new Date();
    return rows.map((r) => ({
      id: r.id,
      fullName: r.fullName,
      dob: r.dob,
      school: r.school,
      schoolClass: r.schoolClass,
      note: r.note,
      status: r.status as Student['status'],
      guardians: gs
        .filter((g) => g.studentId === r.id)
        .map((g) => ({
          id: g.id,
          fullName: g.fullName,
          relation: g.relation as 'father' | 'mother' | 'guardian',
          phone: g.phone,
          email: g.email,
          inviteStatus: guardianInviteStatus(g, latest.get(g.id), now),
          latestInvite: toLatestInvite(latest.get(g.id)),
        })),
    }));
  }
}
