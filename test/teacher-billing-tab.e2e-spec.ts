import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { daysFromDue } from '../libs/modules/billing/domain/dunning.js';
import { localDate } from '../libs/modules/schedule/domain/zoned-time.js';
import { startTestApp, type TestApp } from './support/app.js';
import {
  familyFixture,
  type Child,
  type Parent,
  type Teacher,
} from './support/family-fixture.js';

type Row = {
  id: string;
  invoiceId: string;
  status: string;
  amount: number;
  claimedBy: { id: string; name: string };
  invoiceCode: string | null;
  periodMonth: string;
  studentId: string;
  studentName: string;
  classNames: string[];
  remainingAmount: number;
  dueDate: string;
};
type Page = { items: Row[]; total: number; page: number; pageSize: number };
type Reminder = {
  id: string;
  invoiceId: string;
  invoiceCode: string | null;
  offsetDays: number;
  sentAt: string;
  channels: string[];
};

const TZ = 'Asia/Ho_Chi_Minh';

// Tab Học phí của giáo viên (T11): danh sách báo chuyển khoản của cả tenant và "Nhắc ngay".
describe('tab Học phí giáo viên: GET /payment-claims, POST /invoices/{id}/reminders', () => {
  let t: TestApp;
  let appPool: pg.Pool;
  let f: ReturnType<typeof familyFixture>;
  let A: Teacher;
  let B: Teacher;
  let P1: Parent;
  let P2: Parent;
  let c1: Child;
  let c2: Child;
  let cB: Child;

  const q = (sql: string, params: unknown[] = []) => f.q(sql, params);
  /** Lần báo dựng thẳng DB (không cần kho S3); `rejected` kèm người xử lý là chủ tenant. */
  const mkClaim = async (
    c: Child,
    p: Parent,
    invoiceId: string,
    o: { status?: 'pending' | 'rejected'; minutesAgo?: number } = {},
  ) => {
    const id = randomUUID();
    const fileId = await f.dbFile({
      tenantId: c.who.tenantId,
      ownerUserId: p.userId,
      entityId: invoiceId,
    });
    const rejected = o.status === 'rejected';
    await q(
      `insert into payment_claims (id, tenant_id, invoice_id, receipt_file_id, status, amount, claimed_by, claimed_by_name,
         resolved_at, resolved_by, resolved_by_name, reject_reason, created_at)
       values ($1, $2, $3, $4, $5, 500000, $6, 'Phụ huynh', $7, $8, $9, $10, now() - make_interval(mins => $11))`,
      [
        id,
        c.who.tenantId,
        invoiceId,
        fileId,
        o.status ?? 'pending',
        p.userId,
        rejected ? new Date() : null,
        rejected ? c.who.userId : null,
        rejected ? 'Cô Lan' : null,
        rejected ? 'Chưa thấy tiền' : null,
        o.minutesAgo ?? 0,
      ],
    );
    return id;
  };
  const remind = (
    who: { token: string },
    invoiceId: string,
    key?: string | null,
  ) =>
    f.call(
      who.token,
      'POST',
      `/invoices/${invoiceId}/reminders`,
      undefined,
      key,
    );
  const pay = async (invoiceId: string, amount: number) => {
    const r = await f.call(A.token, 'POST', `/invoices/${invoiceId}/payments`, {
      amount,
      method: 'cash',
    });
    expect(r.statusCode, r.body).toBe(201);
  };
  const outbox = (invoiceId: string) =>
    q(
      `select id, tenant_id, payload from outbox_events where type = 'payment_reminder' and payload->>'invoiceId' = $1`,
      [invoiceId],
    );
  const manualRows = (invoiceId: string) =>
    q(`select * from manual_reminders where invoice_id = $1`, [invoiceId]);

  beforeAll(async () => {
    t = await startTestApp();
    appPool = new pg.Pool({ connectionString: t.db.url('teachhub_app') });
    f = familyFixture(t);
    A = await f.mkTeacher('Cô Lan');
    B = await f.mkTeacher('Thầy Bình');
    P1 = await f.mkParent(true, 'Phụ huynh Một');
    P2 = await f.mkParent(true, 'Phụ huynh Hai');
    c1 = await f.child(A, P1, 'Lê Gia Bảo');
    c2 = await f.child(A, P2, 'Trần Minh');
    cB = await f.child(B, P2, 'Phạm Vy');
  }, 240_000);
  afterAll(async () => {
    await appPool?.end();
    await t?.stop();
  });

  describe('GET /payment-claims', () => {
    it('mới trước, kèm hóa đơn/học viên/lớp; lọc status; phân trang; tenant khác không thấy; phụ huynh 403; status lạ 422', async () => {
      const inv1 = await f.invoice(c1, {
        status: 'draft',
        total: 1_200_000,
      });
      await q(
        `insert into invoice_lines (id, tenant_id, invoice_id, position, kind, description, amount, class_name)
         values ($1, $3, $4, 1, 'monthly', 'Học phí', 600000, 'Toán 8A'), ($2, $3, $4, 2, 'monthly', 'Học phí', 600000, 'Lý 8B')`,
        [randomUUID(), randomUUID(), A.tenantId, inv1],
      );
      await q(
        `update invoices set status = 'issued', code = 'TH-TAB001', transfer_note = 'TH TAB001', qr_payload = '000201-TH-TAB001',
           payout = '{"bankBin":"970436","bankName":"Vietcombank","accountNo":"0011001234567","accountName":"NGUYEN VAN A"}'::jsonb,
           issued_at = now() where id = $1`,
        [inv1],
      );
      await pay(inv1, 200_000);
      const inv2 = await f.invoice(c2);
      const old = await mkClaim(c1, P1, inv1, {
        status: 'rejected',
        minutesAgo: 30,
      });
      const fresh = await mkClaim(c2, P2, inv2, { minutesAgo: 1 });
      const pendingOld = await mkClaim(c1, P1, inv1, { minutesAgo: 10 });
      const invB = await f.invoice(cB);
      await mkClaim(cB, P2, invB);

      const all = await f.call(A.token, 'GET', '/payment-claims');
      expect(all.statusCode, all.body).toBe(200);
      const page = all.json() as Page;
      expect(page.total).toBe(3);
      expect(page.items.map((r) => r.id)).toEqual([fresh, pendingOld, old]);
      const [period] = await q(
        `select p.period_month::text m, p.due_date::text d, i.code from invoices i join billing_periods p on p.id = i.period_id where i.id = $1`,
        [inv1],
      );
      expect(page.items[1]).toMatchObject({
        invoiceId: inv1,
        status: 'pending',
        amount: 500000,
        claimedBy: { id: P1.userId, name: 'Phụ huynh' },
        invoiceCode: period.code,
        periodMonth: period.m,
        dueDate: period.d,
        studentId: c1.studentId,
        studentName: 'Lê Gia Bảo',
        classNames: ['Lý 8B', 'Toán 8A'],
        remainingAmount: 1_000_000,
      });
      expect(page.items[0]!.classNames).toEqual([]);

      const pending = (
        await f.call(A.token, 'GET', '/payment-claims?status=pending')
      ).json() as Page;
      expect(pending.total).toBe(2);
      expect(pending.items.every((r) => r.status === 'pending')).toBe(true);

      const p2 = (
        await f.call(A.token, 'GET', '/payment-claims?page=2&pageSize=2')
      ).json() as Page;
      expect(p2).toMatchObject({ total: 3, page: 2, pageSize: 2 });
      expect(p2.items.map((r) => r.id)).toEqual([old]);

      const other = (
        await f.call(B.token, 'GET', '/payment-claims')
      ).json() as Page;
      expect(other.total).toBe(1);
      expect(other.items[0]!.invoiceId).toBe(invB);

      expect(
        (await f.call(P1.token, 'GET', '/payment-claims')).statusCode,
      ).toBe(403);
      expect(
        (await f.call(A.token, 'GET', '/payment-claims?status=foo')).statusCode,
      ).toBe(422);
      expect(
        (await f.call(A.token, 'GET', '/payment-claims?pageSize=101'))
          .statusCode,
      ).toBe(422);
    });
  });

  describe('POST /invoices/{id}/reminders', () => {
    it('201: ghi lời nhắc + outbox payment_reminder như nhắc tự động, kể cả khi tenant tắt nhắc tự động; hiện ở dunning và receivables', async () => {
      const off = await f.call(A.token, 'GET', '/tenant/settings/dunning');
      expect(off.statusCode).toBe(200);
      const put = await t.app.inject({
        method: 'PUT',
        url: '/v1/tenant/settings/dunning',
        headers: { authorization: `Bearer ${A.token}` },
        payload: { enabled: false, offsetsDays: [0] },
      });
      expect(put.statusCode, put.body).toBe(200);
      try {
        const inv = await f.invoice(c1, { total: 900_000 });
        const [row] = await q(
          `select i.code, p.due_date::text d from invoices i join billing_periods p on p.id = i.period_id where i.id = $1`,
          [inv],
        );
        const res = await remind(A, inv);
        expect(res.statusCode, res.body).toBe(201);
        const r = res.json() as Reminder;
        expect(r).toMatchObject({
          invoiceId: inv,
          invoiceCode: row.code,
          offsetDays: daysFromDue(localDate(new Date(), TZ), row.d),
          channels: ['in_app', 'push', 'email'],
        });
        expect(r.sentAt).toMatch(/\+07:00$/);

        const rows = await manualRows(inv);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          id: r.id,
          tenant_id: A.tenantId,
          created_by: A.userId,
          offset_days: r.offsetDays,
        });
        const ev = await outbox(inv);
        expect(ev).toHaveLength(1);
        expect(ev[0].tenant_id).toBe(A.tenantId);
        expect(ev[0].payload).toEqual({
          invoiceId: inv,
          studentId: c1.studentId,
          offsetDays: r.offsetDays,
          remainingAmount: 900_000,
          dueDate: row.d,
        });
        // Consumer nhắc nợ hiện có nhận đúng payload này.
        const { paymentReminderJobSchema } =
          await import('../libs/modules/notifications/application/payment-reminder-notifier.service.js');
        expect(() =>
          paymentReminderJobSchema.parse({
            eventId: ev[0].id,
            tenantId: A.tenantId,
            payload: ev[0].payload,
          }),
        ).not.toThrow();

        const dun = await f.call(A.token, 'GET', `/invoices/${inv}/dunning`);
        expect(dun.statusCode, dun.body).toBe(200);
        expect(dun.json().steps).toEqual([
          {
            offsetDays: r.offsetDays,
            scheduledFor: r.sentAt,
            status: 'sent',
            sentAt: r.sentAt,
            kind: 'manual',
          },
        ]);
        const hist = await f.call(
          A.token,
          'GET',
          `/receivables/${c1.studentId}`,
        );
        expect(hist.statusCode, hist.body).toBe(200);
        expect(
          (hist.json().reminders as { invoiceId: string; kind: string }[]).find(
            (x) => x.invoiceId === inv,
          ),
        ).toMatchObject({
          invoiceCode: row.code,
          kind: 'manual',
          status: 'sent',
        });
      } finally {
        await t.app.inject({
          method: 'PUT',
          url: '/v1/tenant/settings/dunning',
          headers: { authorization: `Bearer ${A.token}` },
          payload: { enabled: true, offsetsDays: [-1, 0, 3, 7] },
        });
      }
    });

    it('idempotency: cùng khóa trả đúng kết quả cũ, không gửi thêm; khóa mới trong 24 giờ → 409 REMINDER_TOO_SOON kèm retryAfter', async () => {
      const inv = await f.invoice(c2);
      const key = randomUUID();
      const first = await remind(A, inv, key);
      expect(first.statusCode, first.body).toBe(201);
      const again = await remind(A, inv, key);
      expect(again.statusCode).toBe(201);
      expect(again.json()).toEqual(first.json());
      expect(await manualRows(inv)).toHaveLength(1);
      expect(await outbox(inv)).toHaveLength(1);

      const soon = await remind(A, inv);
      expect(soon.statusCode).toBe(409);
      const sentAt = new Date((first.json() as Reminder).sentAt).getTime();
      expect(soon.json()).toMatchObject({ code: 'REMINDER_TOO_SOON' });
      const retryAfter = soon.json().details.retryAfter as string;
      expect(retryAfter).toMatch(/\+07:00$/);
      expect(new Date(retryAfter).getTime() - sentAt).toBe(24 * 3600 * 1000);
      expect(await outbox(inv)).toHaveLength(1);

      expect(
        (await remind(A, inv, null)).statusCode,
        'thiếu Idempotency-Key',
      ).toBe(422);
    });

    it('giãn cách 24 giờ: lần trước 23 giờ → 409; 25 giờ → 201; nhắc tự động không tính', async () => {
      const soon = await f.invoice(c1);
      const late = await f.invoice(c1);
      const ins = (invoiceId: string, hours: number) =>
        q(
          `insert into manual_reminders (id, tenant_id, invoice_id, offset_days, sent_at, created_by)
           values ($1, $2, $3, 0, now() - make_interval(hours => $4), $5)`,
          [randomUUID(), A.tenantId, invoiceId, hours, A.userId],
        );
      await ins(soon, 23);
      await ins(late, 25);
      await q(
        `insert into dunning_jobs (id, tenant_id, invoice_id, offset_days, scheduled_for, status, sent_at)
         values ($1, $2, $3, 0, now() - interval '1 hour', 'sent', now() - interval '1 hour')`,
        [randomUUID(), A.tenantId, late],
      );
      expect((await remind(A, soon)).statusCode).toBe(409);
      const ok = await remind(A, late);
      expect(ok.statusCode, ok.body).toBe(201);
      expect(await manualRows(late)).toHaveLength(2);
    });

    it('trạng thái: nháp, đã hủy, đã thu đủ, chờ xác nhận → 409 INVOICE_NOT_REMINDABLE, không ghi gì', async () => {
      const draft = await f.invoice(c1, { status: 'draft' });
      const voided = await f.invoice(c1, { status: 'void' });
      const paid = await f.invoice(c1, { total: 300_000 });
      await pay(paid, 300_000);
      const waiting = await f.invoice(c1);
      await q(
        `update invoices set status = 'pending_confirmation' where id = $1`,
        [waiting],
      );
      for (const [id, status] of [
        [draft, 'draft'],
        [voided, 'void'],
        [paid, 'paid'],
        [waiting, 'pending_confirmation'],
      ] as const) {
        const r = await remind(A, id);
        expect(r.statusCode, id).toBe(409);
        expect(r.json()).toMatchObject({
          code: 'INVOICE_NOT_REMINDABLE',
          details: { reason: 'status', status },
        });
        expect(await manualRows(id)).toHaveLength(0);
        expect(await outbox(id)).toHaveLength(0);
      }
      const partial = await f.invoice(c1, { total: 500_000 });
      await pay(partial, 200_000);
      expect((await remind(A, partial)).statusCode).toBe(201);
      expect((await outbox(partial))[0].payload.remainingAmount).toBe(300_000);
    });

    it('chéo tenant / vai trò: giáo viên tenant khác 404, id lạ 404, phụ huynh 403; RLS: tenant B không đọc/ghi manual_reminders của A', async () => {
      const inv = await f.invoice(c1);
      expect((await remind(B, inv)).statusCode).toBe(404);
      expect((await remind(A, randomUUID())).statusCode).toBe(404);
      expect((await remind(P1, inv)).statusCode).toBe(403);
      expect(await manualRows(inv)).toHaveLength(0);
      expect(await outbox(inv)).toHaveLength(0);

      expect((await remind(A, inv)).statusCode).toBe(201);
      const asUser = async (
        userId: string | null,
        sql: string,
        args: unknown[],
      ) => {
        const c = await appPool.connect();
        try {
          await c.query('begin');
          if (userId)
            await c.query(`select set_config('app.user_id', $1, true)`, [
              userId,
            ]);
          return await c.query(sql, args);
        } finally {
          await c.query('rollback').catch(() => undefined);
          c.release();
        }
      };
      const read = `select 1 from manual_reminders where invoice_id = $1`;
      expect((await asUser(A.userId, read, [inv])).rowCount).toBe(1);
      expect((await asUser(B.userId, read, [inv])).rowCount).toBe(0);
      expect((await asUser(null, read, [inv])).rowCount).toBe(0);
      await expect(
        asUser(
          B.userId,
          `insert into manual_reminders (id, tenant_id, invoice_id, offset_days, sent_at, created_by)
           values ($1, $2, $3, 0, now(), $4)`,
          [randomUUID(), A.tenantId, inv, B.userId],
        ),
      ).rejects.toThrow(/row-level security/);
      await expect(
        asUser(
          A.userId,
          `update manual_reminders set offset_days = 1 where invoice_id = $1`,
          [inv],
        ),
      ).rejects.toThrow(/permission denied/);
      await expect(
        asUser(A.userId, `delete from manual_reminders where invoice_id = $1`, [
          inv,
        ]),
      ).rejects.toThrow(/permission denied/);
    });

    it('không ai nhận được → 409 INVOICE_NOT_REMINDABLE kèm reason, không ghi lời nhắc/outbox, không khóa 24 giờ', async () => {
      const expectBlocked = async (invoiceId: string, reason: string) => {
        const r = await remind(A, invoiceId);
        expect(r.statusCode, r.body).toBe(409);
        expect(r.json()).toMatchObject({
          code: 'INVOICE_NOT_REMINDABLE',
          details: { reason },
        });
        expect(await manualRows(invoiceId)).toHaveLength(0);
        expect(await outbox(invoiceId)).toHaveLength(0);
      };

      // settled: còn nợ 0 dù trạng thái vẫn `issued`.
      await expectBlocked(await f.invoice(c1, { total: 0 }), 'settled');

      // student_left: học viên đã nghỉ.
      const leaver = await f.child(A, P1, 'Đỗ Hà');
      const leftInv = await f.invoice(leaver);
      await q(`update students set status = 'left' where id = $1`, [
        leaver.studentId,
      ]);
      await expectBlocked(leftInv, 'student_left');

      // no_parent_account: người giám hộ chưa có tài khoản.
      const orphan = randomUUID();
      await q(
        `insert into students (id, tenant_id, full_name) values ($1, $2, 'Vũ An')`,
        [orphan, A.tenantId],
      );
      await q(
        `insert into guardians (id, tenant_id, student_id, full_name, relation, phone) values ($1, $2, $3, 'Vũ B', 'father', '0912345678')`,
        [randomUUID(), A.tenantId, orphan],
      );
      const orphanInv = await f.invoice({ studentId: orphan, who: A });
      await expectBlocked(orphanInv, 'no_parent_account');

      // class_dunning_disabled: mọi lớp của hóa đơn tắt loại `dunning`; bật lại một lớp thì gửi được (không bị khóa 24 giờ).
      const kid = await f.child(A, P2, 'Ngô Khang');
      const classIds = [randomUUID(), randomUUID()];
      for (const [i, id] of classIds.entries()) {
        await q(
          `insert into classes (id, tenant_id, branch_id, name, subject, grade, mode, start_date, fee_type, fee_amount, notification_settings)
           values ($1, $2, $3, $4, 'Toán', 9, 'online', '2026-11-01', 'monthly', 100000, '{"dunning": false}'::jsonb)`,
          [id, A.tenantId, A.branchId, `Lớp tắt ${i}`],
        );
        await q(
          `insert into enrollments (id, tenant_id, class_id, student_id, joined_on) values ($1, $2, $3, $4, '2026-11-01')`,
          [randomUUID(), A.tenantId, id, kid.studentId],
        );
      }
      const classInv = await f.invoice(kid, { status: 'draft' });
      await q(
        `insert into invoice_lines (id, tenant_id, invoice_id, position, kind, description, amount, class_name)
         values ($1, $3, $4, 1, 'monthly', 'Học phí', 600000, 'Lớp tắt 0'), ($2, $3, $4, 2, 'monthly', 'Học phí', 600000, 'Lớp tắt 1')`,
        [randomUUID(), randomUUID(), A.tenantId, classInv],
      );
      await q(
        `update invoices set status = 'issued', code = 'TH-TAB002', transfer_note = 'TH TAB002', qr_payload = '000201-TH-TAB002',
           payout = '{"bankBin":"970436","bankName":"Vietcombank","accountNo":"0011001234567","accountName":"NGUYEN VAN A"}'::jsonb,
           issued_at = now() where id = $1`,
        [classInv],
      );
      await expectBlocked(classInv, 'class_dunning_disabled');
      await q(
        `update classes set notification_settings = '{"dunning": true}'::jsonb where id = $1`,
        [classIds[1]],
      );
      const ok = await remind(A, classInv);
      expect(ok.statusCode, ok.body).toBe(201);
    });

    it('channels theo người nhận thật: không ai có email → chỉ in_app + push', async () => {
      const kid = await f.child(A, P1, 'Lý Mai');
      await q(`update guardians set email = null where student_id = $1`, [
        kid.studentId,
      ]);
      await q(`update users set email = null where id = $1`, [P1.userId]);
      try {
        const r = await remind(A, await f.invoice(kid));
        expect(r.statusCode, r.body).toBe(201);
        expect((r.json() as Reminder).channels).toEqual(['in_app', 'push']);
      } finally {
        await q(`update users set email = $2 where id = $1`, [
          P1.userId,
          `${P1.userId}@example.com`,
        ]);
      }
    });

    it('đồng thời: hai yêu cầu khác Idempotency-Key cùng lúc → một 201, một 409 REMINDER_TOO_SOON', async () => {
      const inv = await f.invoice(c2);
      const codes = (await Promise.all([remind(A, inv), remind(A, inv)])).map(
        (r) => r.statusCode,
      );
      expect(codes.sort((a, b) => a - b)).toEqual([201, 409]);
      expect(await manualRows(inv)).toHaveLength(1);
      expect(await outbox(inv)).toHaveLength(1);
    });

    it('consumer: payload outbox của lời nhắc thủ công qua PaymentReminderNotifier.handle tạo thông báo cho phụ huynh', async () => {
      const { PaymentReminderNotifier } =
        await import('../libs/modules/notifications/application/payment-reminder-notifier.service.js');
      const { AbsenceNotifier } =
        await import('../libs/modules/notifications/application/absence-notifier.service.js');
      const schema = await import('../libs/db/src/schema/index.js');
      const { TxService } = await import('../libs/db/src/tx.service.js');
      const tx = () =>
        new TxService(drizzle(t.worker, { schema, casing: 'snake_case' }));
      const notifier = new PaymentReminderNotifier(
        tx(),
        new AbsenceNotifier(tx(), {
          enabled: true,
          send: (ms: unknown[]) =>
            Promise.resolve(
              ms.map(() => ({ ok: true as const, messageId: 'm' })),
            ),
        } as never),
        { send: () => Promise.resolve() } as never,
      );
      const inv = await f.invoice(c1, { total: 700_000 });
      const r = await remind(A, inv);
      expect(r.statusCode, r.body).toBe(201);
      const [ev] = await outbox(inv);
      await notifier.handle({
        eventId: ev.id,
        tenantId: A.tenantId,
        payload: ev.payload,
      });
      const notes = await q(
        `select type, payload from notifications where recipient_user_id = $1 and payload->>'invoiceId' = $2`,
        [P1.userId, inv],
      );
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatchObject({
        type: 'payment_reminder',
        payload: {
          invoiceId: inv,
          studentId: c1.studentId,
          studentName: 'Lê Gia Bảo',
          offsetDays: (r.json() as Reminder).offsetDays,
          remainingAmount: 700_000,
        },
      });
    });
  });
});
