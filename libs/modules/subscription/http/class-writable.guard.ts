import {
  applyDecorators,
  type CanActivate,
  type ExecutionContext,
  Injectable,
  SetMetadata,
  UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';
import { and, eq } from 'drizzle-orm';
import { ApiErrors, AppException, requestContextOf } from '@teachhub/core';
import { enrollments, sessions, TxService, type Tx } from '@teachhub/db';
import { PlanService } from '../application/plan.service.js';

const WRITABLE_CLASS = 'writableClass';

/** `:id` của route là gì: lớp, buổi hay ghi danh (guard tự tìm lớp). */
type IdOf = 'class' | 'session' | 'enrollment';
interface Options {
  idOf: IdOf;
  /** Body là lệnh đọc (xem trước) thì cho qua, vd. `dryRun: true`. */
  readOnlyWhen?: (body: Record<string, unknown>) => boolean;
}

const classIdOf = async (
  t: Tx,
  tenantId: string,
  idOf: IdOf,
  id: string,
): Promise<string | undefined> => {
  if (idOf === 'class') return id;
  const table = idOf === 'session' ? sessions : enrollments;
  const [row] = await t
    .select({ classId: table.classId })
    .from(table)
    .where(and(eq(table.tenantId, tenantId), eq(table.id, id)));
  return row?.classId;
};

/**
 * Chặn ghi vào lớp chỉ đọc vì vượt gói (US-0.8 AC4; cùng điều kiện `Class.readOnly`) → 402 `READONLY_PLAN_LIMIT`. Như
 * `FeatureGuard`: chạy SAU `@RequiresRole`; không thấy lớp/buổi/ghi danh thì cho qua để handler trả 404 như cũ.
 * Kiểm trong giao dịch riêng trước lệnh ghi: gói đổi đúng lúc đó là hiếm, chấp nhận.
 */
@Injectable()
export class ClassWritableGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tx: TxService,
    private readonly plans: PlanService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const opts = this.reflector.get<Options | undefined>(
      WRITABLE_CLASS,
      context.getHandler(),
    );
    if (!opts) return true;
    const req = context
      .switchToHttp()
      .getRequest<FastifyRequest<{ Params: { id?: string } }>>();
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (opts.readOnlyWhen?.(body)) return true;
    const ctx = requestContextOf(req);
    if (!ctx.tenantId) throw new AppException('FORBIDDEN');
    const tenantId = ctx.tenantId;
    const id = req.params.id;
    // `:id` sai dạng: để pipe trả 422 thay vì lỗi CSDL ở đây.
    if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return true;
    await this.tx.run(ctx, async (t) => {
      const classId = await classIdOf(t, tenantId, opts.idOf, id);
      if (classId) await this.plans.assertClassWritable(t, tenantId, classId);
    });
    return true;
  }
}

/** `@RequiresWritableClass('session')` trên handler có `:id`. Module dùng phải import `PlanModule`. */
export const RequiresWritableClass = (
  idOf: IdOf,
  readOnlyWhen?: Options['readOnlyWhen'],
) =>
  applyDecorators(
    SetMetadata(WRITABLE_CLASS, { idOf, readOnlyWhen } satisfies Options),
    UseGuards(ClassWritableGuard),
    ApiErrors('READONLY_PLAN_LIMIT'),
  );
