import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import type { BillingCloseJob } from '../libs/modules/billing/application/billing-close.job.js';
import { startTestApp, type TestApp } from './support/app.js';
import { seedTenant, type SeededTenant } from './support/seed.js';

type Who = SeededTenant & { token: string };

const DAY = 86_400_000;
const addDays = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const today = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Ho_Chi_Minh',
}).format(new Date());
const addMonths = (d: string, n: number) => {
  const x = new Date(`${d.slice(0, 7)}-01T00:00:00Z`);
  x.setUTCMonth(x.getUTCMonth() + n);
  return x.toISOString().slice(0, 10);
};
const monthStart = addMonths(today, 0);
/** 02:00 giờ VN ngày 1 của tháng `m` (giờ cron chốt kỳ tháng trước). */
const closeAt = (m: string) => new Date(`${addDays(m, -1)}T19:00:00Z`);

// Quyết định PO (lớp): lưu trữ lớp đóng ghi danh; server chặn ghi vào lớp chỉ đọc (402 READONLY_PLAN_LIMIT).
describe('[tenant-isolation] lưu trữ lớp đóng ghi danh, lớp chỉ đọc chặn ghi', () => {
  let t: TestApp;
  let pool: pg.Pool;
  let job: BillingCloseJob;
  let A: Who;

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
  const mk = async (): Promise<Who> => {
    const s = await seedTenant(t.worker);
    return { ...s, token: await t.tokenFor(s.userId) };
  };
  const newClass = async (who: Who, over: object = {}) => {
    const res = await call(who, 'POST', '/classes', {
      name: 'Toán 9A',
      subject: 'Toán',
      grade: 9,
      mode: 'online',
      startDate: addMonths(today, -1),
      ...over,
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().id as string;
  };
  const newStudent = async (who: Who) => {
    const s = await call(who, 'POST', '/students', {
      fullName: `Học viên ${randomUUID()}`,
      guardians: [{ fullName: 'PH', relation: 'father', phone: '0912345678' }],
    });
    expect(s.statusCode, s.body).toBe(201);
    return {
      studentId: s.json().id as string,
      guardianId: s.json().guardians[0].id as string,
    };
  };
  const enroll = async (
    who: Who,
    classId: string,
    studentId: string,
    joinedOn?: string,
  ) => {
    const e = await call(who, 'POST', `/classes/${classId}/enrollments`, {
      studentId,
      ...(joinedOn ? { joinedOn } : {}),
    });
    expect(e.statusCode, e.body).toBe(201);
    return e.json().id as string;
  };
  const expectReadOnly = (res: { statusCode: number; body: string }) => {
    expect(res.statusCode, res.body).toBe(402);
    expect(JSON.parse(res.body).code).toBe('READONLY_PLAN_LIMIT');
  };

  beforeAll(async () => {
    t = await startTestApp();
    const schema = await import('../libs/db/src/schema/index.js');
    const { TxService } = await import('../libs/db/src/tx.service.js');
    const { JobRuns } = await import('../libs/infra/src/job-runs.js');
    const { BillingCloseJob } =
      await import('../libs/modules/billing/application/billing-close.job.js');
    pool = new pg.Pool({ connectionString: t.db.url('teachhub_worker') });
    const tx = new TxService(drizzle(pool, { schema, casing: 'snake_case' }));
    job = new BillingCloseJob(tx, new JobRuns(tx));
    A = await mk();
  }, 180_000);
  afterAll(async () => {
    await pool?.end();
    await t?.stop();
  });

  describe('POST /classes/{id}/archive đóng ghi danh', () => {
    it('đóng ghi danh mở với leftOn = ngày lưu trữ + 1 (vào sau đó thì = joinedOn), ghi audit; gọi lại không đổi gì', async () => {
      const id = await newClass(A);
      const s1 = await newStudent(A);
      const s2 = await newStudent(A);
      const e1 = await enroll(A, id, s1.studentId, addMonths(today, -1));
      const future = addDays(today, 5);
      const e2 = await enroll(A, id, s2.studentId, future);

      const res = await call(A, 'POST', `/classes/${id}/archive`);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({
        status: 'archived',
        enrolledCount: 0,
      });
      const rows = async () =>
        q(
          `select id, left_on::text l from enrollments where class_id = $1 order by joined_on`,
          [id],
        );
      expect(await rows()).toEqual([
        { id: e1, l: addDays(today, 1) },
        { id: e2, l: future },
      ]);
      const audits = async () =>
        q(
          `select entity_id, after_data from audit_logs
           where tenant_id = $1 and entity = 'enrollments' and entity_id = any($2) and after_data ? 'leftOn'`,
          [A.tenantId, [e1, e2]],
        );
      expect(await audits()).toHaveLength(2);
      expect(
        (await call(A, 'GET', `/classes/${id}/roster`)).json().items,
      ).toEqual([]);

      // Gọi lại: 200, ghi danh và audit giữ nguyên.
      const again = await call(A, 'POST', `/classes/${id}/archive`);
      expect(again.statusCode).toBe(200);
      expect(await rows()).toEqual([
        { id: e1, l: addDays(today, 1) },
        { id: e2, l: future },
      ]);
      expect(await audits()).toHaveLength(2);
    });

    // Lưu trữ thật qua API (mốc từ `now()` của DB), rồi lùi `archived_at` và `left_on` cùng một khoảng để mô phỏng lưu trữ
    // vào ngày `on` của tháng trước: giữ nguyên quan hệ `left_on` = ngày lưu trữ + 1 do code tạo ra.
    it.each([
      ['giữa tháng', 15],
      ['ngày 1', 1],
    ])(
      'billing: lưu trữ %s → kỳ đó vẫn có hóa đơn (theo tháng tính đủ), kỳ sau không',
      async (_label, day) => {
        const B = await mk();
        const prev = addMonths(today, -1);
        const on = addDays(prev, day - 1);
        const id = await newClass(B, { startDate: addMonths(today, -2) });
        const fee = await call(B, 'PATCH', `/classes/${id}`, {
          feeType: 'monthly',
          feeAmount: 800_000,
        });
        expect(fee.statusCode, fee.body).toBe(200);
        const { studentId } = await newStudent(B);
        await enroll(B, id, studentId, addMonths(today, -2));
        expect(
          (await call(B, 'POST', `/classes/${id}/archive`)).statusCode,
        ).toBe(200);
        const shift = (Date.parse(today) - Date.parse(on)) / DAY;
        await q(
          `update classes set archived_at = archived_at - make_interval(days => $2) where id = $1`,
          [id, shift],
        );
        await q(
          `update enrollments set left_on = left_on - $2::int where class_id = $1`,
          [id, shift],
        );
        expect(
          await q(
            `select left_on::text l from enrollments where class_id = $1`,
            [id],
          ),
        ).toEqual([{ l: addDays(on, 1) }]);

        for (const m of [monthStart, addMonths(today, 1)]) {
          job.clock = () => closeAt(m);
          await job.run(closeAt(m));
        }
        const invoices = await q(
          `select p.period_month::text m, i.total_amount::int amt from invoices i
             join billing_periods p on p.id = i.period_id where i.tenant_id = $1 order by p.period_month`,
          [B.tenantId],
        );
        // `left_on` loại trừ = ngày lưu trữ + 1: kể cả lưu trữ ngày 1, kỳ đó còn một ngày học nên vẫn có hóa đơn.
        expect(invoices).toEqual([{ m: prev, amt: 800_000 }]);
      },
    );

    it('buổi trong ngày lưu trữ: danh sách điểm danh vẫn có học viên', async () => {
      const id = await newClass(A);
      const { studentId } = await newStudent(A);
      await enroll(A, id, studentId, addDays(today, -7));
      const sessionId = randomUUID();
      await q(
        `insert into sessions (id, tenant_id, class_id, session_date, starts_at, ends_at, status)
         values ($1, $2, $3, $4, $5, $6, 'planned')`,
        [
          sessionId,
          A.tenantId,
          id,
          today,
          `${today}T00:00:00Z`,
          `${today}T01:00:00Z`,
        ],
      );
      expect((await call(A, 'POST', `/classes/${id}/archive`)).statusCode).toBe(
        200,
      );
      const got = await call(A, 'GET', `/sessions/${sessionId}/attendance`);
      expect(got.statusCode, got.body).toBe(200);
      expect(
        got.json().items.map((i: { studentId: string }) => i.studentId),
      ).toEqual([studentId]);
    });
  });

  describe('lớp chỉ đọc (Pro hết hạn, vượt giới hạn Free) → 402 READONLY_PLAN_LIMIT', () => {
    let C: Who;
    let ok: string;
    let ro: string;
    const w = {} as {
      studentId: string;
      guardianId: string;
      enrollmentId: string;
      inviteId: string;
      sharedStudentId: string;
      sharedGuardianId: string;
      planned: string[];
      cancelled: string;
      /** Bắt đầu sau lúc Pro hết hạn. */
      todaySession: string;
      /** Bắt đầu trước lúc Pro hết hạn (giáo viên điểm danh offline khi còn Pro). */
      preExpirySession: string;
      periodEnd: string;
    };

    beforeAll(async () => {
      C = await mk();
      const ids: string[] = [];
      for (let i = 0; i < 4; i++)
        ids.push(
          await newClass(C, { name: `Lớp ${i}`, startDate: addDays(today, 1) }),
        );
      [ok, ro] = [ids[0]!, ids[3]!];
      const put = await call(C, 'PUT', `/classes/${ro}/schedule-rules`, {
        rules: [{ weekday: 2, startTime: '18:00', durationMin: 90 }],
      });
      expect(put.statusCode, put.body).toBe(200);
      const s = await newStudent(C);
      Object.assign(w, s);
      w.enrollmentId = await enroll(C, ro, s.studentId, addDays(today, -7));
      const inv = await call(C, 'POST', `/students/${s.studentId}/invites`, {
        guardianId: s.guardianId,
      });
      expect(inv.statusCode, inv.body).toBe(201);
      w.inviteId = inv.json().id;
      // Học viên học cả lớp chỉ đọc và lớp còn ghi được: vẫn mời được.
      const shared = await newStudent(C);
      await enroll(C, ro, shared.studentId);
      await enroll(C, ok, shared.studentId);
      w.sharedStudentId = shared.studentId;
      w.sharedGuardianId = shared.guardianId;

      const sessions = await q(
        `select id from sessions where class_id = $1 and status = 'planned' order by starts_at`,
        [ro],
      );
      w.planned = sessions.map((r) => r.id);
      expect(w.planned.length).toBeGreaterThanOrEqual(3);
      const cancel = await call(
        C,
        'POST',
        `/sessions/${w.planned[2]}/cancel`,
        {},
      );
      expect(cancel.statusCode, cancel.body).toBe(200);
      w.cancelled = w.planned[2]!;
      const [{ end }] = await q(
        `update subscriptions set current_period_end = now() - interval '1 minute' where tenant_id = $1
         returning current_period_end::text as end`,
        [C.tenantId],
      );
      w.periodEnd = end;
      const insertSession = async (startsAt: string) => {
        const id = randomUUID();
        await q(
          `insert into sessions (id, tenant_id, class_id, session_date, starts_at, ends_at, status)
           values ($1, $2, $3, ($4::timestamptz at time zone 'Asia/Ho_Chi_Minh')::date, $4, $4::timestamptz + interval '1 hour', 'planned')`,
          [id, C.tenantId, ro, startsAt],
        );
        return id;
      };
      const [{ pre, post }] = await q(
        `select (now() - interval '2 hours')::text pre, now()::text post`,
        [],
      );
      w.preExpirySession = await insertSession(pre);
      w.todaySession = await insertSession(post);
      expect((await call(C, 'GET', `/classes/${ro}`)).json().readOnly).toBe(
        true,
      );
    });

    it('PATCH lớp → 402, dryRun vẫn 200; lớp trong giới hạn sửa được', async () => {
      expectReadOnly(await call(C, 'PATCH', `/classes/${ro}`, { name: 'X' }));
      const dry = await call(
        C,
        'PATCH',
        `/classes/${ro}`,
        { name: 'X', dryRun: true },
        null,
      );
      expect(dry.statusCode, dry.body).toBe(200);
      expect((await call(C, 'GET', `/classes/${ro}`)).json().name).toBe(
        'Lớp 3',
      );
      expect(
        (await call(C, 'PATCH', `/classes/${ok}`, { name: 'Y' })).statusCode,
      ).toBe(200);
    });

    it('PUT schedule-rules → 402, dryRun 200', async () => {
      const body = {
        rules: [{ weekday: 3, startTime: '18:00', durationMin: 60 }],
      };
      expectReadOnly(
        await call(C, 'PUT', `/classes/${ro}/schedule-rules`, body),
      );
      const dry = await call(
        C,
        'PUT',
        `/classes/${ro}/schedule-rules`,
        { ...body, dryRun: true },
        null,
      );
      expect(dry.statusCode, dry.body).toBe(200);
    });

    it('ghi danh, học phí riêng, nhập học viên (commit) → 402; xem trước nhập vẫn 200', async () => {
      const s = await newStudent(C);
      expectReadOnly(
        await call(C, 'POST', `/classes/${ro}/enrollments`, {
          studentId: s.studentId,
        }),
      );
      expectReadOnly(
        await call(C, 'PUT', `/enrollments/${w.enrollmentId}/fee-override`, {
          discounts: [],
        }),
      );
      const rows = [{ row: 1, fullName: 'Nguyễn Văn Nhập' }];
      const preview = await call(C, 'POST', `/classes/${ro}/student-imports`, {
        rows,
      });
      expect(preview.statusCode, preview.body).toBe(200);
      expectReadOnly(
        await call(C, 'POST', `/classes/${ro}/student-imports`, {
          rows,
          commit: true,
        }),
      );
    });

    it('lời mời: học viên chỉ học lớp chỉ đọc → 402 (tạo, gửi lại); còn lớp ghi được → 201', async () => {
      expectReadOnly(
        await call(C, 'POST', `/students/${w.studentId}/invites`, {
          guardianId: w.guardianId,
        }),
      );
      expectReadOnly(await call(C, 'POST', `/invites/${w.inviteId}/resend`));
      const ok2 = await call(
        C,
        'POST',
        `/students/${w.sharedStudentId}/invites`,
        {
          guardianId: w.sharedGuardianId,
        },
      );
      expect(ok2.statusCode, ok2.body).toBe(201);
    });

    it('dời, hủy, bù buổi → 402', async () => {
      const startsAt = new Date(Date.now() + 30 * DAY).toISOString();
      expectReadOnly(
        await call(C, 'POST', `/sessions/${w.planned[0]}/reschedule`, {
          startsAt,
        }),
      );
      expectReadOnly(
        await call(C, 'POST', `/sessions/${w.planned[1]}/cancel`, {}),
      );
      expectReadOnly(
        await call(C, 'POST', `/sessions/${w.cancelled}/makeup`, { startsAt }),
      );
    });

    describe('điểm danh lớp chỉ đọc', () => {
      const batch = (sessionId: string) => ({
        deviceId: randomUUID(),
        deviceTime: new Date().toISOString(),
        sessionId,
        markSessionTaught: true,
        mutations: [
          {
            clientMutationId: randomUUID(),
            studentId: w.studentId,
            status: 'present',
            note: null,
            clientUpdatedAt: new Date().toISOString(),
          },
        ],
      });
      const statusOf = async (id: string) =>
        (await q(`select status from sessions where id = $1`, [id]))[0];
      const canEdit = async (id: string) => {
        const got = await call(C, 'GET', `/sessions/${id}/attendance`);
        expect(got.statusCode, got.body).toBe(200);
        return got.json().canEdit as boolean;
      };
      let postBatch: ReturnType<typeof batch>;

      it('buổi bắt đầu sau lúc hết Pro: 200, mọi phần tử rejected READONLY_PLAN_LIMIT, không chuyển đã dạy; canEdit = false', async () => {
        postBatch = batch(w.todaySession);
        const res = await call(C, 'POST', '/attendance/sync', postBatch);
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json().results).toEqual([
          expect.objectContaining({
            result: 'rejected',
            errorCode: 'READONLY_PLAN_LIMIT',
          }),
        ]);
        expect(await statusOf(w.todaySession)).toEqual({ status: 'planned' });
        expect(
          await q(
            `select count(*)::int n from attendance where session_id = $1`,
            [w.todaySession],
          ),
        ).toEqual([{ n: 0 }]);
        expect(await canEdit(w.todaySession)).toBe(false);
      });

      it('buổi bắt đầu trước lúc hết Pro (ghi offline khi còn Pro): applied, chuyển đã dạy; canEdit = true', async () => {
        expect(await canEdit(w.preExpirySession)).toBe(true);
        const res = await call(
          C,
          'POST',
          '/attendance/sync',
          batch(w.preExpirySession),
        );
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json().results).toEqual([
          expect.objectContaining({ result: 'applied' }),
        ]);
        expect(await statusOf(w.preExpirySession)).toEqual({
          status: 'taught',
        });
      });

      it('nâng cấp lại gói rồi gửi lại đúng lô đã bị từ chối → applied', async () => {
        await q(
          `update subscriptions set current_period_end = now() + interval '30 days' where tenant_id = $1`,
          [C.tenantId],
        );
        try {
          expect(await canEdit(w.todaySession)).toBe(true);
          const res = await call(C, 'POST', '/attendance/sync', postBatch);
          expect(res.statusCode, res.body).toBe(200);
          expect(res.json().results).toEqual([
            expect.objectContaining({ result: 'applied' }),
          ]);
          expect(await statusOf(w.todaySession)).toEqual({
            status: 'taught',
          });
        } finally {
          await q(
            `update subscriptions set current_period_end = $2 where tenant_id = $1`,
            [C.tenantId, w.periodEnd],
          );
        }
      });
    });

    it('tenant khác gọi lên lớp/buổi của C → 404, không lộ chỉ đọc', async () => {
      expect(
        (await call(A, 'PATCH', `/classes/${ok}`, { name: 'Z' })).statusCode,
      ).toBe(404);
      expect(
        (await call(A, 'POST', `/sessions/${w.planned[1]}/cancel`, {}))
          .statusCode,
      ).toBe(404);
    });
    it('lưu trữ lớp chỉ đọc vẫn được (200)', async () => {
      const res = await call(C, 'POST', `/classes/${ro}/archive`);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().status).toBe('archived');
    });
  });
});
