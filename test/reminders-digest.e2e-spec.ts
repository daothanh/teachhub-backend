import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { TxService } from '@teachhub/db';
import type { PushMessage } from '@teachhub/infra';
import * as schema from '../libs/db/src/schema/index.js';
import { startTestApp, type TestApp } from './support/app.js';
import { seedTenant, type SeededTenant } from './support/seed.js';

type Who = SeededTenant & { token: string };

// US-2.5 (nhắc lịch trước buổi, job schedule.reminders) và US-6.4 (bản tin tuần, job digest.weekly).
describe('nhắc lịch trước buổi và bản tin tuần', () => {
  let t: TestApp;
  let A: Who;
  let sent: PushMessage[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let reminders: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let digest: any;

  const q = async (sql: string, params: unknown[] = []) =>
    (await t.worker.query(sql, params)).rows;
  const call = (
    who: { token: string },
    method: 'GET' | 'PATCH' | 'POST',
    url: string,
    payload?: object,
  ) =>
    t.app.inject({
      method,
      url: `/v1${url}`,
      payload,
      headers: {
        authorization: `Bearer ${who.token}`,
        ...(method === 'GET' ? {} : { 'idempotency-key': randomUUID() }),
      },
    });

  beforeAll(async () => {
    t = await startTestApp();
    const s = await seedTenant(t.worker);
    A = { ...s, token: await t.tokenFor(s.userId) };
    sent = [];
    const push = {
      enabled: true,
      send: (m: PushMessage[]) => {
        sent.push(...m);
        return Promise.resolve(
          m.map(() => ({ ok: true as const, messageId: 'm1' })),
        );
      },
    };
    // import động: @teachhub/core kiểm env khi nạp, mà env chỉ có sau startTestApp.
    const { AbsenceNotifier } =
      await import('../libs/modules/notifications/application/absence-notifier.service.js');
    const { SessionReminderJob } =
      await import('../libs/modules/notifications/application/session-reminder.job.js');
    const { WeeklyDigestJob } =
      await import('../libs/modules/notifications/application/weekly-digest.job.js');
    const tx = new TxService(
      drizzle(t.worker, { schema, casing: 'snake_case' }),
    );
    const runs = {
      track: (_n: string, fn: () => Promise<number>) => fn(),
    } as never;
    const delivery = new AbsenceNotifier(tx, push as never);
    reminders = new SessionReminderJob(tx, runs, delivery);
    digest = new WeeklyDigestJob(tx, runs, delivery);
    // Thiết bị của chủ tenant để kiểm push nhắc lịch.
    await q(
      `insert into devices (id, user_id, token, platform) values ($1, $2, $3, 'android')`,
      [randomUUID(), A.userId, `fcm-${randomUUID()}`],
    );
  }, 180_000);

  afterAll(async () => t?.stop());

  const mkClass = async (
    opts: { reminder?: number | null; digest?: boolean } = {},
  ) => {
    const id = randomUUID();
    await q(
      `insert into classes (id, tenant_id, branch_id, name, subject, grade, mode, start_date, reminder_minutes, weekly_digest)
       values ($1, $2, $3, 'Toán 9A', 'Toán', 9, 'online', '2026-01-01', $4, $5)`,
      [
        id,
        A.tenantId,
        A.branchId,
        opts.reminder === undefined ? 60 : opts.reminder,
        opts.digest ?? true,
      ],
    );
    return id;
  };
  const mkSession = async (
    classId: string,
    startsAt: Date,
    status = 'planned',
  ) => {
    const id = randomUUID();
    await q(
      `insert into sessions (id, tenant_id, class_id, session_date, starts_at, ends_at, status)
       values ($1, $2, $3, ($4::timestamptz at time zone 'Asia/Ho_Chi_Minh')::date, $4, $4::timestamptz + interval '90 minutes', $5)`,
      [id, A.tenantId, classId, startsAt.toISOString(), status],
    );
    return id;
  };
  /** Học viên ghi danh lớp; `account` = có tài khoản học sinh (membership `student`). */
  const mkStudent = async (
    classId: string,
    opts: { account?: boolean; joined?: string } = {},
  ) => {
    const id = randomUUID();
    await q(
      `insert into students (id, tenant_id, full_name) values ($1, $2, 'Nguyễn An')`,
      [id, A.tenantId],
    );
    await q(
      `insert into enrollments (id, tenant_id, class_id, student_id, joined_on) values ($1, $2, $3, $4, $5)`,
      [randomUUID(), A.tenantId, classId, id, opts.joined ?? '2026-01-01'],
    );
    let userId: string | null = null;
    if (opts.account) {
      userId = randomUUID();
      await q(`insert into users (id, email) values ($1, $2)`, [
        userId,
        `${userId}@example.com`,
      ]);
      await q(
        `insert into memberships (id, user_id, role, student_id) values ($1, $2, 'student', $3)`,
        [randomUUID(), userId, id],
      );
    }
    return { id, userId };
  };
  const mkParent = async (studentId: string) => {
    const parent = randomUUID();
    await q(`insert into users (id, email) values ($1, $2)`, [
      parent,
      `${parent}@example.com`,
    ]);
    await q(
      `insert into memberships (id, user_id, role) values ($1, $2, 'parent')`,
      [randomUUID(), parent],
    );
    await q(
      `insert into guardians (id, tenant_id, student_id, full_name, user_id) values ($1, $2, $3, 'PH', $4)`,
      [randomUUID(), A.tenantId, studentId, parent],
    );
    await q(
      `insert into devices (id, user_id, token, platform) values ($1, $2, $3, 'android')`,
      [randomUUID(), parent, `fcm-${randomUUID()}`],
    );
    return parent;
  };
  const notes = (type: string, id: string) =>
    q(
      `select recipient_user_id, payload, dedupe_key from notifications where type = $1 and payload->>$2 = $3`,
      [type, type === 'session_reminder' ? 'sessionId' : 'studentId', id],
    );

  describe('API: reminderMinutes, weeklyDigest của lớp', () => {
    it('mặc định 60 phút và bật bản tin; PATCH đổi được, giá trị ngoài 15/30/60/120 bị 422', async () => {
      const id = await mkClass();
      const g = await call(A, 'GET', `/classes/${id}`);
      expect(g.json()).toMatchObject({
        reminderMinutes: 60,
        weeklyDigest: true,
      });
      const p = await call(A, 'PATCH', `/classes/${id}`, {
        reminderMinutes: 30,
        weeklyDigest: false,
      });
      expect(p.statusCode, p.body).toBe(200);
      expect(p.json()).toMatchObject({
        reminderMinutes: 30,
        weeklyDigest: false,
      });
      const off = await call(A, 'PATCH', `/classes/${id}`, {
        reminderMinutes: null,
      });
      expect(off.json().reminderMinutes).toBeNull();
      const bad = await call(A, 'PATCH', `/classes/${id}`, {
        reminderMinutes: 45,
      });
      expect(bad.statusCode).toBe(422);
      // Sửa trường khác không đụng cài đặt nhắc.
      const keep = await call(A, 'PATCH', `/classes/${id}`, {
        name: 'Toán 9B',
      });
      expect(keep.json()).toMatchObject({
        reminderMinutes: null,
        weeklyDigest: false,
      });
    });
  });

  describe('US-2.5: schedule.reminders', () => {
    const now = new Date();
    const inMin = (m: number) => new Date(now.getTime() + m * 60_000);

    it('AC1: buổi còn 50 phút (mốc 60) → giáo viên và học sinh có tài khoản nhận một lần; chạy lại không trùng', async () => {
      const classId = await mkClass();
      const sessionId = await mkSession(classId, inMin(50));
      const st = await mkStudent(classId, { account: true });
      await mkStudent(classId); // không có tài khoản: không có người nhận
      const before = sent.length;
      await reminders.run(now);
      await reminders.run(now);
      const rows = await notes('session_reminder', sessionId);
      expect(
        rows
          .map((r) => r.recipient_user_id)
          .toSorted((a, b) => String(a).localeCompare(String(b))),
      ).toEqual(
        [A.userId, st.userId].toSorted((a, b) =>
          String(a).localeCompare(String(b)),
        ),
      );
      expect(rows[0].payload).toMatchObject({
        classId,
        className: 'Toán 9A',
        minutesBefore: 60,
      });
      // Chủ tenant có thiết bị: đúng một push, chữ chung.
      const mine = sent
        .slice(before)
        .filter((m) => m.data?.type === 'session_reminder');
      expect(mine).toHaveLength(1);
      expect(mine[0]!.copy.title).toBe('Sắp đến giờ học');
    });

    it('chưa tới mốc, buổi hủy, lớp tắt nhắc, lớp lưu trữ, buổi đã bắt đầu → không nhắc', async () => {
      const c60 = await mkClass();
      const early = await mkSession(c60, inMin(90));
      const cancelled = await mkSession(c60, inMin(30), 'cancelled');
      const started = await mkSession(c60, inMin(-5));
      const off = await mkSession(await mkClass({ reminder: null }), inMin(10));
      const archivedClass = await mkClass();
      await q(
        `update classes set status = 'archived', archived_at = now() where id = $1`,
        [archivedClass],
      );
      const archived = await mkSession(archivedClass, inMin(10));
      await reminders.run(now);
      for (const s of [early, cancelled, started, off, archived])
        expect(await notes('session_reminder', s)).toEqual([]);
    });

    it('AC2: đổi mốc 15 → 120 thì lượt quét kế tiếp nhắc buổi còn 100 phút', async () => {
      const classId = await mkClass({ reminder: 15 });
      const s = await mkSession(classId, inMin(100));
      await reminders.run(now);
      expect(await notes('session_reminder', s)).toEqual([]);
      const p = await call(A, 'PATCH', `/classes/${classId}`, {
        reminderMinutes: 120,
      });
      expect(p.statusCode, p.body).toBe(200);
      await reminders.run(now);
      expect(await notes('session_reminder', s)).toHaveLength(1);
    });

    it('AC3: buổi dời giờ → nhắc lại theo giờ mới, không bị chặn bởi lượt nhắc cũ', async () => {
      const classId = await mkClass();
      const s = await mkSession(classId, inMin(40));
      await reminders.run(now);
      await q(
        `update sessions set starts_at = $2, ends_at = $3, rescheduled_from = starts_at where id = $1`,
        [s, inMin(55).toISOString(), inMin(145).toISOString()],
      );
      await reminders.run(now);
      const rows = await notes('session_reminder', s);
      expect(rows).toHaveLength(2);
      expect(new Set(rows.map((r) => r.dedupe_key)).size).toBe(2);
    });

    it('giờ yên lặng: tenant đang trong khung thì bỏ lượt, không tạo thông báo', async () => {
      const B = await seedTenant(t.worker);
      // Khung gần trọn ngày (bắt đầu và kết thúc phải khác nhau); `now` lúc 12:00 giờ VN chắc chắn trong khung.
      await q(
        `update tenants set settings = jsonb_set(settings, '{quietHours}', '{"start":"00:00","end":"23:59"}'::jsonb) where id = $1`,
        [B.tenantId],
      );
      const noon = new Date('2041-03-12T05:00:00Z');
      const classId = randomUUID();
      await q(
        `insert into classes (id, tenant_id, branch_id, name, subject, grade, mode, start_date) values ($1, $2, $3, 'Lý', 'Lý', 9, 'online', '2026-01-01')`,
        [classId, B.tenantId, B.branchId],
      );
      const s = randomUUID();
      await q(
        `insert into sessions (id, tenant_id, class_id, session_date, starts_at, ends_at) values ($1, $2, $3, '2041-03-12', '2041-03-12T05:30:00Z', '2041-03-12T07:00:00Z')`,
        [s, B.tenantId, classId],
      );
      await reminders.run(noon);
      expect(await notes('session_reminder', s)).toEqual([]);
    });
  });

  describe('US-6.4: digest.weekly', () => {
    // 19:00 Chủ nhật giờ VN (12:00Z); tuần là thứ Hai 2041-03-11 tới Chủ nhật 2041-03-17.
    const sunday = new Date('2041-03-17T12:00:00Z');
    const at = (iso: string) => new Date(iso);

    it('AC1, AC4: mỗi phụ huynh một bản tin cho con: có mặt/tổng buổi đã diễn ra trong tuần và công nợ; chạy lại không trùng', async () => {
      const classId = await mkClass();
      const st = await mkStudent(classId);
      const parent = await mkParent(st.id);
      const s1 = await mkSession(classId, at('2041-03-12T02:00:00Z'));
      const s2 = await mkSession(classId, at('2041-03-14T02:00:00Z'));
      const s3 = await mkSession(
        classId,
        at('2041-03-15T02:00:00Z'),
        'cancelled',
      );
      await mkSession(classId, at('2041-03-17T13:00:00Z')); // sau giờ chạy: chưa diễn ra
      await mkSession(classId, at('2041-03-09T02:00:00Z')); // tuần trước
      for (const [sid, status] of [
        [s1, 'present'],
        [s2, 'unexcused'],
        [s3, 'present'],
      ] as const)
        await q(
          `insert into attendance (id, tenant_id, session_id, student_id, status, client_updated_at) values ($1, $2, $3, $4, $5, now())`,
          [randomUUID(), A.tenantId, sid, st.id, status],
        );
      // Hóa đơn đã phát hành 300.000 đ còn nợ (phát hành cần tài khoản nhận tiền).
      await q(
        `insert into payout_accounts (id, tenant_id, bank_bin, account_no, account_name, is_primary) values ($1, $2, '970436', '0011223344', 'GV', true)`,
        [randomUUID(), A.tenantId],
      );
      const periodId = randomUUID();
      const invoiceId = randomUUID();
      await q(
        `insert into billing_periods (id, tenant_id, period_month, close_date, due_date) values ($1, $2, '2041-02-01', '2041-02-01', '2041-02-10')`,
        [periodId, A.tenantId],
      );
      await q(
        `insert into invoices (id, tenant_id, period_id, student_id, total_amount) values ($1, $2, $3, $4, 300000)`,
        [invoiceId, A.tenantId, periodId, st.id],
      );
      await q(
        `insert into invoice_lines (id, tenant_id, invoice_id, position, kind, description, amount) values ($1, $2, $3, 1, 'monthly', 'Học phí tháng', 300000)`,
        [randomUUID(), A.tenantId, invoiceId],
      );
      const issued = await call(
        A,
        'POST',
        `/billing-periods/${periodId}/issue`,
        { invoiceIds: null },
      );
      expect(issued.statusCode, issued.body).toBe(200);

      const before = sent.length;
      await digest.run(sunday);
      await digest.run(sunday);
      const rows = await notes('weekly_digest', st.id);
      expect(rows).toHaveLength(1);
      expect(rows[0].recipient_user_id).toBe(parent);
      expect(rows[0].payload).toEqual({
        studentId: st.id,
        studentName: 'Nguyễn An',
        weekStart: '2041-03-11',
        weekEnd: '2041-03-17',
        sessionsTotal: 2,
        sessionsPresent: 1,
        debtAmount: 300000,
      });
      const mine = sent
        .slice(before)
        .filter((m) => m.data?.type === 'weekly_digest');
      expect(mine).toHaveLength(1);
      // Push chữ chung: không tên con, không số tiền.
      expect(JSON.stringify(mine[0]!.copy)).not.toMatch(/Nguyễn|300/);
    });

    it('AC3 và cài đặt lớp: không có buổi trong tuần, lớp tắt bản tin, ghi danh sau buổi → không gửi', async () => {
      const empty = await mkClass();
      const noSession = await mkStudent(empty);
      await mkParent(noSession.id);

      const offClass = await mkClass({ digest: false });
      const off = await mkStudent(offClass);
      await mkParent(off.id);
      await mkSession(offClass, at('2041-03-12T02:00:00Z'));

      const lateClass = await mkClass();
      const late = await mkStudent(lateClass, { joined: '2041-03-16' });
      await mkParent(late.id);
      await mkSession(lateClass, at('2041-03-12T02:00:00Z'));

      await digest.run(sunday);
      for (const s of [noSession, off, late])
        expect(await notes('weekly_digest', s.id)).toEqual([]);
    });
  });
});
