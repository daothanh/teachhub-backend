import { randomUUID } from 'node:crypto';
import {
  firstUnbilledPeriod,
  parseBillingSettings,
} from '../libs/modules/billing/domain/billing-period.js';
import { startTestApp, type TestApp } from './support/app.js';
import { seedTenant, type SeededTenant } from './support/seed.js';

type Who = SeededTenant & { token: string };
type Rule = { weekday: number; startTime: string; durationMin: number };

const DAY = 86_400_000;
const addDays = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const today = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Ho_Chi_Minh',
}).format(new Date());
const nextMonday = (() => {
  let d = addDays(today, 1);
  while (new Date(`${d}T00:00:00Z`).getUTCDay() !== 1) d = addDays(d, 1);
  return d;
})();
const T3: Rule = { weekday: 2, startTime: '18:00', durationMin: 90 };
const T5: Rule = { weekday: 4, startTime: '18:00', durationMin: 90 };

// Figma J02/J04/J06: xem trước đổi lịch, đổi học phí; cờ chi tiết lớp (khóa ngày bắt đầu, chỉ đọc).
describe('[tenant-isolation] xem trước tác động sửa lớp', () => {
  let t: TestApp;
  let A: Who;
  let B: Who;

  const call = (
    who: Who,
    method: 'GET' | 'POST' | 'PUT' | 'PATCH',
    url: string,
    payload?: object,
    key: string | null = randomUUID(),
  ) =>
    t.app.inject({
      method,
      url: `/v1${url}`,
      payload,
      headers: {
        authorization: `Bearer ${who.token}`,
        ...(method === 'GET' || key === null ? {} : { 'idempotency-key': key }),
      },
    });
  const q = async (sql: string, params: unknown[]) =>
    (await t.worker.query(sql, params)).rows;
  const newClass = async (who: Who, over: object = {}) => {
    const res = await call(who, 'POST', '/classes', {
      name: 'Toán 9A',
      subject: 'Toán',
      grade: 9,
      mode: 'online',
      startDate: nextMonday,
      endDate: addDays(nextMonday, 13),
      ...over,
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().id as string;
  };
  const enrollNew = async (who: Who, classId: string) => {
    const s = await call(who, 'POST', '/students', {
      fullName: `Học viên ${randomUUID()}`,
    });
    expect(s.statusCode, s.body).toBe(201);
    const e = await call(who, 'POST', `/classes/${classId}/enrollments`, {
      studentId: s.json().id,
    });
    expect(e.statusCode, e.body).toBe(201);
    return {
      studentId: s.json().id as string,
      enrollmentId: e.json().id as string,
    };
  };
  const linkParent = async (tenantId: string, studentId: string) => {
    const parent = randomUUID();
    await q(`insert into users (id, email) values ($1, $2)`, [
      parent,
      `${parent}@example.com`,
    ]);
    await q(
      `insert into guardians (id, tenant_id, student_id, full_name, user_id) values ($1, $2, $3, 'PH', $4)`,
      [randomUUID(), tenantId, studentId, parent],
    );
  };
  const attend = (tenantId: string, sessionId: string, studentId: string) =>
    q(
      `insert into attendance (id, tenant_id, session_id, student_id, status, client_updated_at)
       values ($1, $2, $3, $4, 'present', now())`,
      [randomUUID(), tenantId, sessionId, studentId],
    );
  const sessionsOf = (classId: string) =>
    q(
      `select id, session_date::text d, starts_at from sessions where class_id = $1 order by starts_at, id`,
      [classId],
    );
  const idemCount = async (userId: string) =>
    Number(
      (
        await q(`select count(*) n from idempotency_keys where user_id = $1`, [
          userId,
        ])
      )[0].n,
    );

  beforeAll(async () => {
    t = await startTestApp();
    const mk = async (): Promise<Who> => {
      const s = await seedTenant(t.worker);
      return { ...s, token: await t.tokenFor(s.userId) };
    };
    [A, B] = [await mk(), await mk()];
  }, 180_000);
  afterAll(() => t?.stop());

  describe('PUT /classes/{id}/schedule-rules dryRun (J04)', () => {
    it('dryRun tính đúng tác động bằng logic thật, không ghi gì (kể cả Idempotency-Key); lần gọi thật cùng khóa ra cùng kết quả', async () => {
      const id = await newClass(A);
      expect(
        (
          await call(A, 'PUT', `/classes/${id}/schedule-rules`, {
            rules: [T3, T5],
          })
        ).statusCode,
      ).toBe(200);
      const { studentId } = await enrollNew(A, id);
      await linkParent(A.tenantId, studentId);
      await linkParent(A.tenantId, studentId);
      const before = await sessionsOf(id);
      expect(before).toHaveLength(4);
      // Buổi T3 đầu đã điểm danh → giữ; buổi T3 tuần 2 đã dời → giữ.
      await attend(A.tenantId, before[0].id, studentId);
      await q(
        `update sessions set rescheduled_from = starts_at, starts_at = starts_at + interval '1 hour', ends_at = ends_at + interval '1 hour' where id = $1`,
        [before[2].id],
      );
      const rulesBefore = await q(
        `select id from schedule_rules where class_id = $1 order by id`,
        [id],
      );
      const keysBefore = await idemCount(A.userId);

      // Bỏ T3, T5 dời sang 19:00 (cùng ngày) → 2 buổi T5 "đổi", không buổi T3 dự kiến nào còn để bỏ.
      const body = {
        rules: [{ ...T5, startTime: '19:00' }],
      };
      const key = randomUUID();
      const dry = await call(
        A,
        'PUT',
        `/classes/${id}/schedule-rules`,
        { ...body, dryRun: true },
        key,
      );
      expect(dry.statusCode, dry.body).toBe(200);
      expect(dry.json().impact).toEqual({
        sessionsChanged: 2,
        sessionsRemoved: 0,
        sessionsAdded: 0,
        sessionsKept: 2,
        firstAffectedOn: addDays(nextMonday, 3),
        parentsToNotify: 2,
      });
      expect(dry.json().rules).toHaveLength(1);

      // Không ghi gì.
      expect((await sessionsOf(id)).map((s) => s.id)).toEqual(
        before.map((s) => s.id),
      );
      expect(
        await q(
          `select id from schedule_rules where class_id = $1 order by id`,
          [id],
        ),
      ).toEqual(rulesBefore);
      expect(await idemCount(A.userId)).toBe(keysBefore);

      // Không cần Idempotency-Key khi dryRun.
      const noKey = await call(
        A,
        'PUT',
        `/classes/${id}/schedule-rules`,
        { ...body, dryRun: true },
        null,
      );
      expect(noKey.statusCode, noKey.body).toBe(200);
      // Lần gọi thật vẫn bắt buộc khóa.
      expect(
        (await call(A, 'PUT', `/classes/${id}/schedule-rules`, body, null))
          .statusCode,
      ).toBe(422);

      // Lần gọi thật dùng lại khóa của dryRun: không bị IDEMPOTENCY_KEY_REUSED, tác động khớp bản xem trước.
      const real = await call(
        A,
        'PUT',
        `/classes/${id}/schedule-rules`,
        body,
        key,
      );
      expect(real.statusCode, real.body).toBe(200);
      expect(real.json().impact).toEqual(dry.json().impact);
      expect(real.json()).toMatchObject({
        sessionsGenerated: 2,
        sessionsRemoved: 2,
      });
    });

    it('thêm buổi ngày mới; lớp tắt thông báo lịch → parentsToNotify 0; không đổi gì → firstAffectedOn null', async () => {
      const id = await newClass(A);
      await call(A, 'PUT', `/classes/${id}/schedule-rules`, { rules: [T3] });
      const { studentId } = await enrollNew(A, id);
      await linkParent(A.tenantId, studentId);
      await call(A, 'PATCH', `/classes/${id}`, {
        notificationSettings: { schedule: false },
      });
      const dry = await call(A, 'PUT', `/classes/${id}/schedule-rules`, {
        rules: [T3, T5],
        dryRun: true,
      });
      expect(dry.json().impact).toEqual({
        sessionsChanged: 0,
        sessionsRemoved: 0,
        sessionsAdded: 2,
        sessionsKept: 0,
        firstAffectedOn: addDays(nextMonday, 3),
        parentsToNotify: 0,
      });
      const same = await call(A, 'PUT', `/classes/${id}/schedule-rules`, {
        rules: [T3],
        dryRun: true,
      });
      expect(same.json().impact).toMatchObject({
        sessionsChanged: 0,
        sessionsRemoved: 0,
        sessionsAdded: 0,
        firstAffectedOn: null,
        parentsToNotify: 0,
      });
    });

    it('dryRun giữ nguyên mã lỗi: lớp của tenant khác → 404, lớp lưu trữ → 409', async () => {
      const id = await newClass(A);
      const cross = await call(B, 'PUT', `/classes/${id}/schedule-rules`, {
        rules: [T3],
        dryRun: true,
      });
      expect(cross.statusCode).toBe(404);
      await call(A, 'POST', `/classes/${id}/archive`);
      const archived = await call(A, 'PUT', `/classes/${id}/schedule-rules`, {
        rules: [T3],
        dryRun: true,
      });
      expect(archived.statusCode).toBe(409);
    });
  });

  describe('PATCH /classes/{id} học phí (J06)', () => {
    const setup = async () => {
      const id = await newClass(A, { endDate: null });
      await call(A, 'PATCH', `/classes/${id}`, {
        feeType: 'per_session',
        feeAmount: 150000,
      });
      const e1 = await enrollNew(A, id);
      const e2 = await enrollNew(A, id);
      await enrollNew(A, id);
      for (const e of [e1, e2]) {
        const r = await call(
          A,
          'PUT',
          `/enrollments/${e.enrollmentId}/fee-override`,
          { feeAmount: 120000 },
        );
        expect(r.statusCode, r.body).toBe(200);
      }
      return { id, enrollments: [e1.enrollmentId, e2.enrollmentId] };
    };
    const overrides = (ids: string[]) =>
      q(`select fee_override from enrollments where id = any($1) order by id`, [
        ids,
      ]);
    const expectedPeriod = async (tenantId: string) => {
      const [tn] = await q(`select settings from tenants where id = $1`, [
        tenantId,
      ]);
      const [p] = await q(
        `select max(period_month)::text m from billing_periods where tenant_id = $1`,
        [tenantId],
      );
      return firstUnbilledPeriod(
        today,
        parseBillingSettings(tn.settings),
        p.m ?? null,
      );
    };

    it('dryRun trả cũ → mới, kỳ áp dụng, số mức riêng; không ghi gì kể cả với feeOverrides=clear', async () => {
      const { id, enrollments } = await setup();
      const before = await overrides(enrollments);
      const keys = await idemCount(A.userId);
      const dry = await call(
        A,
        'PATCH',
        `/classes/${id}`,
        { feeAmount: 180000, feeOverrides: 'clear', dryRun: true },
        null,
      );
      expect(dry.statusCode, dry.body).toBe(200);
      expect(dry.json()).toMatchObject({
        feeAmount: 180000,
        feeChange: {
          before: { feeType: 'per_session', feeAmount: 150000 },
          after: { feeType: 'per_session', feeAmount: 180000 },
          appliesFromPeriod: await expectedPeriod(A.tenantId),
          overrideCount: 2,
        },
      });
      expect(dry.json().feeChange.after.feeRules).toMatchObject({
        chargeExcused: true,
      });
      expect(
        (await q(`select fee_amount from classes where id = $1`, [id]))[0]
          .fee_amount,
      ).toBe('150000');
      expect(await overrides(enrollments)).toEqual(before);
      expect(await idemCount(A.userId)).toBe(keys);
    });

    it('kỳ áp dụng là tháng sau kỳ đã tạo gần nhất', async () => {
      const { id } = await setup();
      const first = await expectedPeriod(A.tenantId);
      await q(
        `insert into billing_periods (id, tenant_id, period_month, close_date, due_date) values ($1, $2, $3, $3, $3)`,
        [randomUUID(), A.tenantId, `${first}-01`],
      );
      const next = await expectedPeriod(A.tenantId);
      expect(next).not.toBe(first);
      const dry = await call(A, 'PATCH', `/classes/${id}`, {
        feeAmount: 170000,
        dryRun: true,
      });
      expect(dry.json().feeChange.appliesFromPeriod).toBe(next);
    });

    it('PATCH thật: mặc định keep giữ mức riêng; clear xóa mức riêng của ghi danh mở, ghi audit, cùng giao dịch', async () => {
      const { id, enrollments } = await setup();
      const keep = await call(A, 'PATCH', `/classes/${id}`, {
        feeAmount: 160000,
      });
      expect(keep.statusCode, keep.body).toBe(200);
      expect(keep.json().feeChange.overrideCount).toBe(2);
      expect(
        (await overrides(enrollments)).map((r) => r.fee_override.feeAmount),
      ).toEqual([120000, 120000]);

      const clear = await call(A, 'PATCH', `/classes/${id}`, {
        feeAmount: 170000,
        feeOverrides: 'clear',
      });
      expect(clear.statusCode, clear.body).toBe(200);
      expect(clear.json().feeChange.overrideCount).toBe(2);
      expect((await overrides(enrollments)).map((r) => r.fee_override)).toEqual(
        [null, null],
      );
      const audit = await q(
        `select after_data from audit_logs
         where tenant_id = $1 and entity = 'enrollments' and entity_id = any($2) and action = 'update'
           and after_data = '{"feeOverride":null}'::jsonb`,
        [A.tenantId, enrollments],
      );
      expect(audit.length).toBeGreaterThanOrEqual(2);

      // Không gửi trường học phí → feeChange null.
      const other = await call(A, 'PATCH', `/classes/${id}`, {
        name: 'Đổi tên',
      });
      expect(other.json().feeChange).toBeNull();
    });

    it('tenant khác dryRun lớp của A → 404, không lộ gì', async () => {
      const { id } = await setup();
      const res = await call(B, 'PATCH', `/classes/${id}`, {
        feeAmount: 1,
        dryRun: true,
      });
      expect(res.statusCode).toBe(404);
    });
  });

  describe('GET /classes/{id}: firstAttendedOn, readOnly (J02)', () => {
    it('có điểm danh → firstAttendedOn và chặn đổi startDate (409 CLASS_HAS_ATTENDANCE), kể cả dryRun', async () => {
      const id = await newClass(A);
      await call(A, 'PUT', `/classes/${id}/schedule-rules`, {
        rules: [T3, T5],
      });
      const { studentId } = await enrollNew(A, id);
      const got = (await call(A, 'GET', `/classes/${id}`)).json();
      expect(got).toMatchObject({
        firstAttendedOn: null,
        readOnly: false,
        readOnlyReason: null,
      });
      const ss = await sessionsOf(id);
      await attend(A.tenantId, ss[1].id, studentId);
      expect(
        (await call(A, 'GET', `/classes/${id}`)).json().firstAttendedOn,
      ).toBe(ss[1].d);
      // Danh sách cũng có cờ.
      const listed = (await call(A, 'GET', '/classes?pageSize=100'))
        .json()
        .items.find((c: { id: string }) => c.id === id);
      expect(listed.firstAttendedOn).toBe(ss[1].d);

      for (const dryRun of [true, false]) {
        const res = await call(A, 'PATCH', `/classes/${id}`, {
          startDate: addDays(nextMonday, -7),
          dryRun,
        });
        expect(res.statusCode, res.body).toBe(409);
        expect(res.json().code).toBe('CLASS_HAS_ATTENDANCE');
      }
      // Gửi lại đúng ngày bắt đầu cũ hoặc đổi trường khác vẫn được.
      const ok = await call(A, 'PATCH', `/classes/${id}`, {
        startDate: nextMonday,
        endDate: addDays(nextMonday, 20),
      });
      expect(ok.statusCode, ok.body).toBe(200);

      // Tenant B: không thấy lớp, không thấy cờ.
      expect((await call(B, 'GET', `/classes/${id}`)).statusCode).toBe(404);
    });

    it('Pro hết hạn, vượt giới hạn Free → lớp tạo sau cùng readOnly plan_limit, lớp trong giới hạn không', async () => {
      const s = await seedTenant(t.worker);
      const C: Who = { ...s, token: await t.tokenFor(s.userId) };
      const ids: string[] = [];
      for (let i = 0; i < 4; i++)
        ids.push(await newClass(C, { name: `Lớp ${i}` }));
      expect((await call(C, 'GET', `/classes/${ids[3]}`)).json().readOnly).toBe(
        false,
      );
      await q(
        `update subscriptions set current_period_end = now() - interval '1 minute' where tenant_id = $1`,
        [C.tenantId],
      );
      const flags = await Promise.all(
        ids.map(async (id) => {
          const c = (await call(C, 'GET', `/classes/${id}`)).json();
          return [c.readOnly, c.readOnlyReason];
        }),
      );
      expect(flags).toEqual([
        [false, null],
        [false, null],
        [false, null],
        [true, 'plan_limit'],
      ]);
      // Lưu trữ một lớp trong giới hạn → lớp thứ tư hết chỉ đọc.
      await call(C, 'POST', `/classes/${ids[0]}/archive`);
      expect((await call(C, 'GET', `/classes/${ids[3]}`)).json().readOnly).toBe(
        false,
      );
      // Tenant A (Pro) không bị ảnh hưởng.
      const a = await newClass(A);
      expect((await call(A, 'GET', `/classes/${a}`)).json().readOnly).toBe(
        false,
      );
    });
  });
});
