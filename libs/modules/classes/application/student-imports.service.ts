import { Injectable } from '@nestjs/common';
import { AppException } from '@teachhub/core';
import type { Tx } from '@teachhub/db';
import {
  identityKey,
  StudentsService,
  validateImportRows,
} from '@teachhub/modules/students';
import { PlanService } from '@teachhub/modules/subscription';
import type {
  StudentImportRequest,
  StudentImportResult,
} from '../http/classes.schemas.js';
import { EnrollmentsService } from './enrollments.service.js';

type Row = StudentImportResult['rows'][number];

/**
 * Nhập học viên vào một lớp (US-1.5). Xem trước và commit dùng chung một đường tính, commit chỉ thêm bước ghi trong
 * cùng giao dịch. Không log họ tên, SĐT, body.
 */
@Injectable()
export class StudentImportsService {
  constructor(
    private readonly students: StudentsService,
    private readonly enrollments: EnrollmentsService,
    private readonly planService: PlanService,
  ) {}

  async run(
    tx: Tx,
    ctx: { tenantId: string; userId: string },
    classId: string,
    body: StudentImportRequest,
  ): Promise<StudentImportResult> {
    const today = await this.enrollments.lockOpenClass(
      tx,
      ctx.tenantId,
      classId,
    );
    const checked = validateImportRows(body.rows, today);
    const ok = checked.filter((c) => c.clean);

    // Commit khóa hạn mức TRƯỚC khi tra hồ sơ trùng: hai lần commit song song cùng file nối đuôi nhau, lần sau thấy
    // học viên lần trước vừa tạo là `existing` thay vì tạo trùng.
    if (body.commit) await this.planService.lockLimits(tx, ctx.tenantId);
    const found = await this.students.findByIdentity(
      tx,
      ctx.tenantId,
      ok.map((c) => c.clean!),
    );
    const existingIds = [
      ...new Set(
        ok.flatMap(
          (c) => found.get(identityKey(c.clean!.fullName, c.clean!.dob)) ?? [],
        ),
      ),
    ];
    const enrolledIds = await this.enrollments.openStudentIds(
      tx,
      ctx.tenantId,
      classId,
      existingIds,
    );

    const rows: Row[] = checked.map((c) => {
      if (!c.clean) {
        return {
          row: c.row,
          status: 'invalid',
          errors: c.errors,
          studentId: null,
        };
      }
      const id = found.get(identityKey(c.clean.fullName, c.clean.dob));
      if (!id)
        return { row: c.row, status: 'new', errors: [], studentId: null };
      return {
        row: c.row,
        status: enrolledIds.has(id) ? 'already_enrolled' : 'existing',
        errors: [],
        studentId: id,
      };
    });
    const count = (s: Row['status']) =>
      rows.filter((r) => r.status === s).length;
    const invalid = count('invalid');
    const news = count('new');
    // Hạn mức đếm học sinh `active`: hồ sơ có sẵn đã được tính từ trước nên chỉ dòng `new` làm tăng.
    const usage = await this.planService.usage(tx, ctx.tenantId);
    const limit = usage.limits.maxActiveStudents;
    const current = usage.usage.activeStudents;
    const plan = {
      limit,
      current,
      adding: news,
      exceeds: limit !== null && current + news > limit,
    };
    const result: StudentImportResult = {
      committed: false,
      total: rows.length,
      valid: rows.length - invalid,
      invalid,
      rows,
      plan,
      created: 0,
      enrolled: 0,
    };
    if (!body.commit) return result;

    if (invalid) {
      throw new AppException('VALIDATION_FAILED', undefined, {
        rows: [`Còn ${invalid} dòng lỗi, hãy sửa hoặc bỏ rồi gửi lại.`],
      });
    }
    // Khóa + đếm lại trong giao dịch (US-0.7): không tin số xem trước.
    if (news)
      await this.planService.assertCanAdd(tx, ctx.tenantId, 'students', news);

    const newRows = rows.filter((r) => r.status === 'new');
    const created = await this.students.createManyForImport(
      tx,
      ctx,
      checked.filter((_, i) => rows[i]!.status === 'new').map((c) => c.clean!),
    );
    newRows.forEach((r, i) => (r.studentId = created[i]!));
    const toEnroll = rows
      .filter((r) => r.status === 'new' || r.status === 'existing')
      .map((r) => r.studentId!);
    await this.enrollments.enrollMany(
      tx,
      ctx.tenantId,
      classId,
      toEnroll,
      today,
    );
    return {
      ...result,
      committed: true,
      created: created.length,
      enrolled: toEnroll.length,
    };
  }
}
