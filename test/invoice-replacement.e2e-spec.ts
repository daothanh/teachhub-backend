import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import type { TxService } from '@teachhub/db';
import type { BillingCloseJob } from '../libs/modules/billing/application/billing-close.job.js';
import type {
  BillingPeriodDetail,
  BillingPeriodPage,
  Invoice,
  IssueInvoicesResult,
  VoidInvoiceResult,
} from '../libs/modules/billing/http/billing.schemas.js';
import type { Receivables } from '../libs/modules/billing/http/receivables.schemas.js';
import { localDate } from '../libs/modules/schedule/domain/zoned-time.js';
import { startTestApp, type TestApp } from './support/app.js';
import {
  expectInsertRejected,
  expectRowIsolated,
} from './support/isolation.js';
import { seedMember, seedTenant, type SeededTenant } from './support/seed.js';

type Who = SeededTenant & { token: string };
interface World {
  who: Who;
  cls: string;
  students: string[];
  /** Buổi của lớp chính theo ngày. */
  sess: Map<string, string>;
}

// Kỳ M chốt ngày 01 tháng M+1 lúc 02:00 giờ VN.
const CLOSE_NOV = new Date('2026-11-30T19:00:00Z');
const CLOSE_DEC = new Date('2026-12-31T19:00:00Z');
const CLOSE_JAN = new Date('2027-01-31T19:00:00Z');
const NOV = ['2026-11-10', '2026-11-17'];
const DEC = ['01', '04', '08', '11', '15', '18', '22', '25'].map(
  (d) => `2026-12-${d}`,
);
const JAN = ['05', '12', '19', '26'].map((d) => `2027-01-${d}`);
const REASON = 'Sai số buổi học';

// backend#239: hủy hóa đơn kèm bản nháp thay thế. Lớp 100.000 đ/buổi, không tính vắng có phép, kỳ 12/2026 có 8 buổi → A = 800.000 đ.
// A = hóa đơn bị hủy, B = bản nháp thay thế. Mỗi ca một tenant riêng; `world` xóa mềm tenant cũ để job chỉ chạy tenant của ca đó.
describe('hủy hóa đơn kèm bản nháp thay thế', () => {
  let t: TestApp;
  let workerPool: pg.Pool;
  let appPool: pg.Pool;
  let appTx: TxService;
  let job: BillingCloseJob;

  const q = async (text: string, params: unknown[] = []) =>
    (await t.worker.query(text, params)).rows;
  const call = (
    who: { token: string },
    method: 'GET' | 'POST',
    url: string,
    payload?: object,
    key: string = randomUUID(),
  ) =>
    t.app.inject({
      method,
      url: `/v1${url}`,
      payload,
      headers: {
        authorization: `Bearer ${who.token}`,
        ...(method === 'POST' ? { 'idempotency-key': key } : {}),
      },
    });
  const ok = async <T>(
    who: { token: string },
    method: 'GET' | 'POST',
    url: string,
    payload?: object,
    status = 200,
  ): Promise<T> => {
    const r = await call(who, method, url, payload);
    expect(r.statusCode, r.body).toBe(status);
    return r.json() as T;
  };

  const addClass = async (
    who: SeededTenant,
    name: string,
    fee: [string, number, object],
    endDate: string | null = null,
  ) => {
    const id = randomUUID();
    await q(
      `insert into classes (id, tenant_id, branch_id, name, subject, grade, mode, start_date, end_date, fee_type, fee_amount, fee_rules)
       values ($1, $2, $3, $4, 'Toán', 9, 'online', '2026-11-01', $5, $6, $7, $8)`,
      [
        id,
        who.tenantId,
        who.branchId,
        name,
        endDate,
        fee[0],
        fee[1],
        JSON.stringify(fee[2]),
      ],
    );
    return id;
  };
  const addStudent = async (who: SeededTenant, name: string) => {
    const id = randomUUID();
    await q(
      `insert into students (id, tenant_id, full_name) values ($1, $2, $3)`,
      [id, who.tenantId, name],
    );
    return id;
  };
  const enroll = (
    who: SeededTenant,
    cls: string,
    stu: string,
    joinedOn = '2026-11-01',
  ) =>
    q(
      `insert into enrollments (id, tenant_id, class_id, student_id, joined_on) values ($1, $2, $3, $4, $5)`,
      [randomUUID(), who.tenantId, cls, stu, joinedOn],
    );
  const addSessions = async (
    who: SeededTenant,
    cls: string,
    stus: string[],
    dates: string[],
  ) => {
    const out = new Map<string, string>();
    for (const d of dates) {
      const id = randomUUID();
      out.set(d, id);
      await q(
        `insert into sessions (id, tenant_id, class_id, session_date, starts_at, ends_at, status)
         values ($1, $2, $3, $4, $5, $6, 'taught')`,
        [id, who.tenantId, cls, d, `${d}T11:00:00Z`, `${d}T12:00:00Z`],
      );
      for (const s of stus)
        await q(
          `insert into attendance (id, tenant_id, session_id, student_id, status, client_updated_at)
           values ($1, $2, $3, $4, 'present', now())`,
          [randomUUID(), who.tenantId, id, s],
        );
    }
    return out;
  };
  const mark = (sessionId: string, stu: string, status: string) =>
    q(
      `update attendance set status = $3 where session_id = $1 and student_id = $2`,
      [sessionId, stu, status],
    );
  const mkTenant = async (): Promise<Who> => {
    await q(`update tenants set deleted_at = now() where deleted_at is null`);
    const s = await seedTenant(t.worker);
    await q(
      `insert into payout_accounts (id, tenant_id, bank_bin, account_no, account_name, is_primary) values ($1, $2, '970436', '0000000000', 'GV', true)`,
      [randomUUID(), s.tenantId],
    );
    return { ...s, token: await t.tokenFor(s.userId) };
  };
  const world = async (
    o: { students?: number; dates?: string[] } = {},
  ): Promise<World> => {
    const who = await mkTenant();
    const cls = await addClass(who, 'Toán 9A', [
      'per_session',
      100_000,
      { chargeExcused: false },
    ]);
    const students: string[] = [];
    for (let i = 0; i < (o.students ?? 1); i++) {
      const s = await addStudent(who, `HS ${i}`);
      await enroll(who, cls, s);
      students.push(s);
    }
    const sess = await addSessions(
      who,
      cls,
      students,
      o.dates ?? [...DEC, ...JAN],
    );
    return { who, cls, students, sess };
  };

  /** Id kỳ `month` và id hóa đơn mới nhất của học viên trong kỳ. */
  const periodId = async (w: World, month: string): Promise<string> =>
    (
      await q(
        `select id from billing_periods where tenant_id = $1 and period_month = $2`,
        [w.who.tenantId, month],
      )
    )[0].id;
  const invoiceId = async (
    w: World,
    month: string,
    stu = w.students[0]!,
  ): Promise<string> =>
    (
      await q(
        `select i.id from invoices i join billing_periods p on p.tenant_id = i.tenant_id and p.id = i.period_id
          where i.tenant_id = $1 and p.period_month = $2 and i.student_id = $3 order by i.created_at desc limit 1`,
        [w.who.tenantId, month, stu],
      )
    )[0].id;
  const row = async (id: string) =>
    (await q(`select * from invoices where id = $1`, [id]))[0];
  const issue = async (w: World, month: string, ids: string[] | null = null) =>
    ok<IssueInvoicesResult>(
      w.who,
      'POST',
      `/billing-periods/${await periodId(w, month)}/issue`,
      { invoiceIds: ids },
    );
  const get = (w: World, id: string) =>
    ok<Invoice>(w.who, 'GET', `/invoices/${id}`);
  /** Chốt kỳ 12 và phát hành; trả id hóa đơn A của học viên đầu tiên. */
  const issuedDec = async (w: World) => {
    await job.run(CLOSE_DEC);
    const r = await issue(w, '2026-12-01');
    expect(r.issuedCount).toBe(w.students.length);
    return invoiceId(w, '2026-12-01');
  };
  const voidRaw = (
    who: { token: string },
    id: string,
    replace: boolean | undefined,
    key?: string,
  ) =>
    call(
      who,
      'POST',
      `/invoices/${id}/void`,
      { reason: REASON, createReplacementDraft: replace },
      key,
    );
  /** Hủy A kèm bản thay thế, trả id B. */
  const replace = async (w: World, id: string): Promise<string> => {
    const r = await voidRaw(w.who, id, true);
    expect(r.statusCode, r.body).toBe(200);
    const b = (r.json() as VoidInvoiceResult).replacementInvoiceId;
    expect(b).toEqual(expect.any(String));
    return b!;
  };
  /** Mọi dữ liệu lệnh hủy có thể đụng tới của tenant (không gồm chính lệnh idempotency). */
  const snapshot = async (tenantId: string) =>
    (
      await q(
        `select
          (select jsonb_agg(to_jsonb(i) order by i.id) from invoices i where i.tenant_id = $1) as invoices,
          (select jsonb_agg(to_jsonb(l) order by l.id) from invoice_lines l where l.tenant_id = $1) as lines,
          (select jsonb_agg(to_jsonb(p) order by p.id) from billing_periods p where p.tenant_id = $1) as periods,
          (select jsonb_agg(to_jsonb(d) order by d.id) from dunning_jobs d where d.tenant_id = $1) as dunning,
          (select count(*) from audit_logs a where a.tenant_id = $1) as audits,
          (select count(*) from outbox_events o where o.tenant_id = $1) as events`,
        [tenantId],
      )
    )[0];
  const expectRefused = async (w: World, id: string, reason: string) => {
    const before = await snapshot(w.who.tenantId);
    const r = await voidRaw(w.who, id, true);
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json()).toMatchObject({
      code: 'CONFLICT_STALE',
      details: { reason },
    });
    expect(await snapshot(w.who.tenantId)).toEqual(before);
  };
  const draftsOf = async (w: World) =>
    (
      await q(
        `select count(*)::int n from invoices where tenant_id = $1 and status = 'draft'`,
        [w.who.tenantId],
      )
    )[0].n as number;
  const outstanding = async (w: World) =>
    (await ok<Receivables>(w.who, 'GET', '/receivables')).summary.totalAmount;
  const adjust = (
    w: World,
    id: string,
    kind: 'surcharge' | 'manual_adjustment',
    amount: number,
  ) =>
    ok<Invoice>(
      w.who,
      'POST',
      `/invoices/${id}/adjustments`,
      { kind, amount, description: 'Khoản tay', adjustmentReason: 'lý do' },
      201,
    );
  const kinds = (i: Invoice, kind: string) =>
    i.lines.filter((l) => l.kind === kind);

  beforeAll(async () => {
    t = await startTestApp();
    const schema = await import('../libs/db/src/schema/index.js');
    const { TxService } = await import('../libs/db/src/tx.service.js');
    const { JobRuns } = await import('../libs/infra/src/job-runs.js');
    const { BillingCloseJob } =
      await import('../libs/modules/billing/application/billing-close.job.js');
    workerPool = new pg.Pool({ connectionString: t.db.url('teachhub_worker') });
    appPool = new pg.Pool({ connectionString: t.db.url('teachhub_app') });
    const tx = new TxService(
      drizzle(workerPool, { schema, casing: 'snake_case' }),
    );
    appTx = new TxService(drizzle(appPool, { schema, casing: 'snake_case' }));
    job = new BillingCloseJob(tx, new JobRuns(tx));
  }, 180_000);
  afterAll(async () => {
    await workerPool?.end();
    await appPool?.end();
    await t?.stop();
  });

  it('V1: sửa 1 buổi rồi hủy có cờ → A void, B nháp 700.000 đ, hai id trỏ nhau, 2 bản ghi audit, kỳ closed → drafting, hết nhắc nợ A, không báo ai', async () => {
    const w = await world();
    const a = await issuedDec(w);
    const status = async () =>
      (
        await q(`select status from billing_periods where tenant_id = $1`, [
          w.who.tenantId,
        ])
      )[0].status;
    expect(await status()).toBe('closed');
    expect(Number((await row(a)).total_amount)).toBe(800_000);
    const before = await snapshot(w.who.tenantId);
    await mark(w.sess.get(DEC[0]!)!, w.students[0]!, 'excused');

    const r = await voidRaw(w.who, a, true);
    expect(r.statusCode, r.body).toBe(200);
    const body = r.json() as VoidInvoiceResult;
    const b = body.replacementInvoiceId!;
    expect(body.invoice).toMatchObject({
      id: a,
      status: 'void',
      voidReason: REASON,
      totalAmount: 800_000,
      replacementInvoiceId: b,
    });
    const draft = await get(w, b);
    expect(draft).toMatchObject({
      status: 'draft',
      totalAmount: 700_000,
      replacesInvoiceId: a,
      replacementInvoiceId: null,
      periodMonth: '2026-12-01',
      studentId: w.students[0],
      code: null,
    });
    expect(draft.lines).toHaveLength(8);
    expect(Number((await row(b)).total_amount)).toBe(700_000);
    expect(await status()).toBe('drafting');

    const audits = await q(
      `select entity_id, action, actor_user_id, after_data from audit_logs
        where tenant_id = $1 and entity = 'invoice' and (entity_id = $2 or after_data->>'status' = 'void') order by action`,
      [w.who.tenantId, b],
    );
    expect(audits).toHaveLength(2);
    expect(audits[0]).toMatchObject({
      entity_id: b,
      action: 'insert',
      actor_user_id: w.who.userId,
      after_data: {
        status: 'draft',
        totalAmount: 700_000,
        replacesInvoiceId: a,
      },
    });
    expect(audits[1]).toMatchObject({
      entity_id: a,
      action: 'update',
      after_data: { status: 'void', reason: REASON, replacementInvoiceId: b },
    });
    expect(
      await q(
        `select 1 from dunning_jobs where tenant_id = $1 and status = 'pending'`,
        [w.who.tenantId],
      ),
    ).toHaveLength(0);
    expect((await snapshot(w.who.tenantId)).events).toBe(before.events);
  });

  it('V2: hủy không cờ (và bỏ trống cờ) rồi chạy lại job đúng ngày chốt → không có bản nháp nào', async () => {
    const w = await world({ students: 2 });
    const a = await issuedDec(w);
    const other = await invoiceId(w, '2026-12-01', w.students[1]);
    for (const [id, flag] of [
      [a, false],
      [other, undefined],
    ] as const) {
      const r = await voidRaw(w.who, id, flag);
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json().replacementInvoiceId).toBeNull();
    }
    await job.run(CLOSE_DEC);
    expect(await draftsOf(w)).toBe(0);
  });

  it('V3: cùng khóa gửi 2 lần và 2 khóa song song → đúng 1 B, mọi phản hồi 200 cùng id B', async () => {
    const w = await world({ students: 2 });
    const a = await issuedDec(w);
    const key = randomUUID();
    const first = await voidRaw(w.who, a, true, key);
    const again = await voidRaw(w.who, a, true, key);
    expect([first.statusCode, again.statusCode]).toEqual([200, 200]);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.json()).toEqual(first.json());

    const a2 = await invoiceId(w, '2026-12-01', w.students[1]);
    const rs = await Promise.all([
      voidRaw(w.who, a2, true),
      voidRaw(w.who, a2, true),
    ]);
    expect(rs.map((r) => r.statusCode)).toEqual([200, 200]);
    const ids = new Set(rs.map((r) => r.json().replacementInvoiceId));
    expect(ids.size).toBe(1);
    expect([...ids][0]).toEqual(expect.any(String));
    for (const id of [a, a2])
      expect(
        await q(`select 1 from invoices where replaces_invoice_id = $1`, [id]),
      ).toHaveLength(1);
  });

  it('V4: 8 lượt hủy có cờ song song với phát hành [A] → cả hai trả 200, đúng 1 B mỗi lượt', async () => {
    const w = await world({ students: 8 });
    await issuedDec(w);
    const period = await periodId(w, '2026-12-01');
    for (const stu of w.students) {
      const a = await invoiceId(w, '2026-12-01', stu);
      const [v, i] = await Promise.all([
        voidRaw(w.who, a, true),
        call(w.who, 'POST', `/billing-periods/${period}/issue`, {
          invoiceIds: [a],
        }),
      ]);
      expect([v.statusCode, i.statusCode], `${v.body} ${i.body}`).toEqual([
        200, 200,
      ]);
      expect(i.json()).toMatchObject({
        issuedCount: 0,
        skipped: [{ invoiceId: a, reason: 'NOT_DRAFT' }],
      });
      expect(
        await q(
          `select status from invoices where replaces_invoice_id = $1 and tenant_id = $2`,
          [a, w.who.tenantId],
        ),
      ).toEqual([{ status: 'draft' }]);
    }
  }, 60_000);

  it('V4: hủy có cờ chờ khóa phát hành của tenant (cùng khóa với issue) rồi mới ghi', async () => {
    const w = await world();
    const a = await issuedDec(w);
    const gate = await t.worker.connect();
    let pending: ReturnType<typeof voidRaw> | undefined;
    try {
      await gate.query('begin');
      await gate.query('select pg_advisory_xact_lock(hashtext($1))', [
        w.who.tenantId,
      ]);
      pending = voidRaw(w.who, a, true);
      // `inject` chỉ chạy khi có người chờ nó.
      void pending.then(() => undefined);
      await vi.waitFor(
        async () =>
          expect(
            await q(
              `select 1 from pg_locks where locktype = 'advisory' and not granted`,
            ),
          ).toHaveLength(1),
        { timeout: 10_000, interval: 50 },
      );
      expect((await row(a)).status).toBe('issued');
    } finally {
      await gate.query('rollback');
      gate.release();
    }
    expect((await pending).statusCode).toBe(200);
    expect((await row(a)).status).toBe('void');
  });

  it('V5: đã có kỳ 01/2027 → 409 newer_period, A vẫn issued 800.000 đ, không ghi gì; hủy không cờ vẫn được', async () => {
    const w = await world();
    const a = await issuedDec(w);
    await job.run(CLOSE_JAN);
    await expectRefused(w, a, 'newer_period');
    expect(await get(w, a)).toMatchObject({
      status: 'issued',
      totalAmount: 800_000,
    });
    expect((await voidRaw(w.who, a, false)).statusCode).toBe(200);
  });

  /** Sau khi B 700.000 đ (nháp) và nháp kỳ 01 cùng tồn tại: chốt 01 trước, B sau. */
  const issueJanThenB = async (w: World, b: string) => {
    expect((await issue(w, '2027-01-01')).issuedCount).toBe(1);
    const jan = await get(w, await invoiceId(w, '2027-01-01'));
    expect(jan.totalAmount).toBe(400_000);
    // Chỉ có buổi của tháng 01: không dòng buổi, điều chỉnh hay nợ nào của kỳ 12.
    expect(
      jan.lines.map((l) => [l.kind, l.sessionDate?.slice(0, 7), l.amount]),
    ).toEqual(JAN.map(() => ['session', '2027-01', 100_000]));
    expect((await issue(w, '2026-12-01', [b])).issuedCount).toBe(1);
    expect(await get(w, b)).toMatchObject({
      status: 'issued',
      totalAmount: 700_000,
      carriedAmount: 0,
      remainingAmount: 700_000,
    });
    expect(await outstanding(w)).toBe(1_100_000);
  };

  it('V6: có B rồi job mới tạo kỳ 01; chốt 01 trước, B sau → 400.000 + 700.000, tổng nợ 1.100.000 đ', async () => {
    const w = await world();
    const a = await issuedDec(w);
    await mark(w.sess.get(DEC[0]!)!, w.students[0]!, 'excused');
    const b = await replace(w, a);
    await job.run(CLOSE_JAN);
    await issueJanThenB(w, b);
  });

  it('V7: như V6 nhưng chốt B trước → hóa đơn 01 = 400.000 + chuyển kỳ 700.000 đ, B.carriedAmount = 700.000, tổng nợ 1.100.000 đ', async () => {
    const w = await world();
    const a = await issuedDec(w);
    await mark(w.sess.get(DEC[0]!)!, w.students[0]!, 'excused');
    const b = await replace(w, a);
    await job.run(CLOSE_JAN);
    await issue(w, '2026-12-01', [b]);
    await issue(w, '2027-01-01');
    const jan = await get(w, await invoiceId(w, '2027-01-01'));
    expect(jan.totalAmount).toBe(1_100_000);
    expect(kinds(jan, 'carry_over').map((l) => l.amount)).toEqual([700_000]);
    expect(kinds(jan, 'prev_adjustment')).toEqual([]);
    expect(await get(w, b)).toMatchObject({
      carriedAmount: 700_000,
      remainingAmount: 0,
    });
    expect(await outstanding(w)).toBe(1_100_000);
  });

  it('V8: job đang tạo kỳ 01 (chưa commit) khi hủy có cờ → 200; commit xong chốt 01 trước, B sau ra số của V6', async () => {
    const w = await world();
    const a = await issuedDec(w);
    await mark(w.sess.get(DEC[0]!)!, w.students[0]!, 'excused');
    // Giữ job ngay trước khi commit: bước cuối của nó ghi outbox_events, lệnh hủy không đụng bảng này.
    const gate = await t.worker.connect();
    let running: Promise<number> | undefined;
    let b: string;
    try {
      await gate.query('begin');
      await gate.query('lock table outbox_events in share row exclusive mode');
      running = job.run(CLOSE_JAN);
      await vi.waitFor(
        async () =>
          expect(
            await q(
              `select 1 from pg_locks where relation = 'outbox_events'::regclass and not granted`,
            ),
          ).toHaveLength(1),
        { timeout: 10_000, interval: 50 },
      );
      expect(await periodIds(w)).toHaveLength(1);
      b = await replace(w, a);
    } finally {
      await gate.query('rollback');
      gate.release();
      await running;
    }
    expect(await periodIds(w)).toHaveLength(2);
    await issueJanThenB(w, b);
  });
  const periodIds = (w: World) =>
    q(`select id from billing_periods where tenant_id = $1`, [w.who.tenantId]);

  it('V9: A có điều chỉnh kỳ 11 -100.000 (700.000 đ), sửa 1 buổi kỳ 12 → B = 600.000 đ, đúng 1 dòng prev_adjustment', async () => {
    const w = await world({ dates: [...NOV, ...DEC] });
    const a = await issuedDecAfterPaidNov(w);
    expect((await get(w, a)).totalAmount).toBe(700_000);
    await mark(w.sess.get(DEC[0]!)!, w.students[0]!, 'excused');
    const b = await get(w, await replace(w, a));
    expect(b.totalAmount).toBe(600_000);
    expect(kinds(b, 'prev_adjustment').map((l) => l.amount)).toEqual([
      -100_000,
    ]);
    // Dòng lưu cùng số với bản xem trước.
    expect(Number((await row(b.id)).total_amount)).toBe(600_000);
  });
  /** Kỳ 11 (2 buổi) đã thu đủ, sau đó sửa một buổi thành vắng có phép; chốt và phát hành kỳ 12. */
  const issuedDecAfterPaidNov = async (w: World) => {
    await job.run(CLOSE_NOV);
    await issue(w, '2026-11-01');
    const nov = await invoiceId(w, '2026-11-01');
    await ok(
      w.who,
      'POST',
      `/invoices/${nov}/payments`,
      { amount: 200_000, method: 'cash' },
      201,
    );
    await mark(w.sess.get(NOV[0]!)!, w.students[0]!, 'excused');
    return issuedDec(w);
  };

  it('V9: điều chỉnh của lớp học viên đã rời vẫn có ở B (chỉ thu hẹp buổi đọc, không thu hẹp lớp)', async () => {
    const w = await world({ dates: NOV });
    const next = await addClass(w.who, 'Lý 9A', [
      'per_session',
      100_000,
      { chargeExcused: false },
    ]);
    await enroll(w.who, next, w.students[0]!, '2026-12-01');
    await addSessions(w.who, next, w.students, DEC);
    await q(
      `update enrollments set left_on = '2026-12-01' where class_id = $1`,
      [w.cls],
    );
    const a = await issuedDecAfterPaidNov(w);
    const b = await get(w, await replace(w, a));
    expect(b.totalAmount).toBe(700_000);
    expect(
      kinds(b, 'prev_adjustment').map((l) => [l.className, l.amount]),
    ).toEqual([['Toán 9A', -100_000]]);
  });

  it('V10: thu A rồi hủy thu, thay, chốt B; ghi thu trước ngày phát hành B → 422, hôm nay → paid, sổ doanh thu còn 700.000 đ', async () => {
    const w = await world();
    const a = await issuedDec(w);
    const pay = (id: string, amount: number, paidOn?: string) =>
      call(w.who, 'POST', `/invoices/${id}/payments`, {
        amount,
        method: 'cash',
        paidOn,
      });
    const p = await pay(a, 800_000);
    expect(p.statusCode, p.body).toBe(201);
    await ok(w.who, 'POST', `/payments/${p.json().payment.id}/void`, {
      reason: 'nhầm',
    });
    await mark(w.sess.get(DEC[0]!)!, w.students[0]!, 'excused');
    const b = await replace(w, a);
    await issue(w, '2026-12-01', [b]);
    const today = localDate(new Date(), 'Asia/Ho_Chi_Minh');
    const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000)
      .toISOString()
      .slice(0, 10);
    const early = await pay(b, 700_000, yesterday);
    expect(early.statusCode).toBe(422);
    expect(early.json().errors).toHaveProperty('paidOn');
    expect((await pay(b, 700_000, today)).statusCode).toBe(201);
    expect((await get(w, b)).status).toBe('paid');
    expect(
      (
        await q(
          `select sum(amount)::int n from revenue_ledger where tenant_id = $1`,
          [w.who.tenantId],
        )
      )[0].n,
    ).toBe(700_000);
  });

  it('V11: giảm trừ và phụ thu của A không chép sang B; GET A vẫn trả đủ', async () => {
    const w = await world();
    await job.run(CLOSE_DEC);
    const a = await invoiceId(w, '2026-12-01');
    await adjust(w, a, 'manual_adjustment', -50_000);
    await adjust(w, a, 'surcharge', 30_000);
    await issue(w, '2026-12-01');
    const b = await get(w, await replace(w, a));
    expect(b.totalAmount).toBe(800_000);
    expect(new Set(b.lines.map((l) => l.kind))).toEqual(new Set(['session']));
    const old = await get(w, a);
    expect(old).toMatchObject({ status: 'void', totalAmount: 780_000 });
    expect(kinds(old, 'manual_adjustment').map((l) => l.amount)).toEqual([
      -50_000,
    ]);
    expect(kinds(old, 'surcharge').map((l) => l.amount)).toEqual([30_000]);
  });

  describe('V12: mỗi lý do từ chối một ca, A và số hóa đơn không đổi (newer_period ở V5, already_void ở V13)', () => {
    it('not_issued: nháp, đang chờ xác nhận, đã thu; không cờ cũng có reason', async () => {
      const w = await world({ students: 2 });
      await job.run(CLOSE_DEC);
      const [a, paid] = [
        await invoiceId(w, '2026-12-01'),
        await invoiceId(w, '2026-12-01', w.students[1]),
      ];
      await expectRefused(w, a, 'not_issued');
      await issue(w, '2026-12-01');
      await q(
        `update invoices set status = 'pending_confirmation' where id = $1`,
        [a],
      );
      await expectRefused(w, a, 'not_issued');
      await ok(
        w.who,
        'POST',
        `/invoices/${paid}/payments`,
        { amount: 100_000, method: 'cash' },
        201,
      );
      await expectRefused(w, paid, 'not_issued');
      const plain = await voidRaw(w.who, paid, false);
      expect(plain.statusCode).toBe(409);
      expect(plain.json().details).toEqual({ reason: 'not_issued' });
    });

    it('carry_over: A mang nợ kỳ trước; hóa đơn đã chuyển nợ báo carry_over trước newer_period', async () => {
      const w = await world({ dates: [...NOV, ...DEC] });
      await job.run(CLOSE_NOV);
      await issue(w, '2026-11-01');
      const a = await issuedDec(w);
      expect((await get(w, a)).totalAmount).toBe(1_000_000);
      await expectRefused(w, a, 'carry_over');
      await expectRefused(w, await invoiceId(w, '2026-11-01'), 'carry_over');
    });

    it('nothing_to_bill: học viên không còn ghi danh trong kỳ', async () => {
      const w = await world();
      const a = await issuedDec(w);
      await q(
        `update enrollments set left_on = '2026-12-01' where tenant_id = $1`,
        [w.who.tenantId],
      );
      await expectRefused(w, a, 'nothing_to_bill');
    });

    it('over_limit: học phí lớp mới làm tổng vượt trần', async () => {
      const w = await world();
      const a = await issuedDec(w);
      await q(`update classes set fee_amount = 100000000000 where id = $1`, [
        w.cls,
      ]);
      await expectRefused(w, a, 'over_limit');
    });
  });

  it('V13: A đã void: có B → 200 id B (có hay không cờ); không B có cờ → 409 already_void; không B không cờ → 200 null', async () => {
    const w = await world({ students: 2 });
    const a = await issuedDec(w);
    const b = await replace(w, a);
    for (const flag of [true, false]) {
      const r = await voidRaw(w.who, a, flag);
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json().replacementInvoiceId).toBe(b);
    }
    const plain = await invoiceId(w, '2026-12-01', w.students[1]);
    expect((await voidRaw(w.who, plain, false)).statusCode).toBe(200);
    await expectRefused(w, plain, 'already_void');
    const again = await voidRaw(w.who, plain, false);
    expect(again.statusCode).toBe(200);
    expect(again.json().replacementInvoiceId).toBeNull();
  });

  /** Mọi buổi kỳ 12 thành vắng có phép rồi thay → B 0 đ. */
  const zeroReplacement = async (w: World) => {
    const a = await issuedDec(w);
    for (const d of DEC) await mark(w.sess.get(d)!, w.students[0]!, 'excused');
    return replace(w, a);
  };
  const periodOf = async (w: World) =>
    (
      await ok<BillingPeriodPage>(
        w.who,
        'GET',
        '/billing-periods?month=2026-12',
      )
    ).items[0]!;

  it('V14: mọi buổi vắng có phép → B 0 đ, kỳ giữ closed, chốt → ZERO_AMOUNT; thêm phụ thu 50.000 rồi chốt riêng → issued 50.000 đ', async () => {
    const w = await world();
    const b = await zeroReplacement(w);
    expect((await get(w, b)).totalAmount).toBe(0);
    expect((await periodOf(w)).status).toBe('closed');
    expect((await issue(w, '2026-12-01', [b])).skipped).toMatchObject([
      { invoiceId: b, reason: 'ZERO_AMOUNT' },
    ]);
    await adjust(w, b, 'surcharge', 50_000);
    expect((await issue(w, '2026-12-01', [b])).issuedCount).toBe(1);
    expect(await get(w, b)).toMatchObject({
      status: 'issued',
      totalAmount: 50_000,
    });
  });

  it('V15: kỳ có 3 nháp, 1 là B → replacementDraftCount = 1 ở danh sách và chi tiết, summary của B có replacesInvoiceId; chốt tất cả → 3 issued', async () => {
    const w = await world({ students: 3 });
    await job.run(CLOSE_DEC);
    const a = await invoiceId(w, '2026-12-01');
    await issue(w, '2026-12-01', [a]);
    const b = await replace(w, a);
    expect(await periodOf(w)).toMatchObject({
      draftCount: 3,
      voidCount: 1,
      replacementDraftCount: 1,
      draftTotalAmount: 2_400_000,
    });
    const detail = await ok<BillingPeriodDetail>(
      w.who,
      'GET',
      `/billing-periods/${await periodId(w, '2026-12-01')}?status=draft`,
    );
    expect(detail.replacementDraftCount).toBe(1);
    expect(detail.invoices.items).toHaveLength(3);
    for (const i of detail.invoices.items)
      expect(i.replacesInvoiceId).toBe(i.id === b ? a : null);
    expect((await issue(w, '2026-12-01')).issuedCount).toBe(3);
    expect(await periodOf(w)).toMatchObject({
      status: 'closed',
      replacementDraftCount: 0,
    });
  });

  it('V16: phụ huynh không thấy B khi còn nháp (404), thấy sau khi phát hành (200)', async () => {
    const w = await world();
    const userId = randomUUID();
    await q(`insert into users (id, email) values ($1, $2)`, [
      userId,
      `${userId}@example.com`,
    ]);
    await q(
      `insert into memberships (id, user_id, role) values ($1, $2, 'parent')`,
      [randomUUID(), userId],
    );
    await q(
      `insert into guardians (id, tenant_id, student_id, full_name, user_id) values ($1, $2, $3, 'PH', $4)`,
      [randomUUID(), w.who.tenantId, w.students[0], userId],
    );
    const parent = { token: await t.tokenFor(userId) };
    await call(parent, 'POST', '/consents', {
      role: 'parent',
      termsVersion: '2026-12-01',
    });
    const a = await issuedDec(w);
    const b = await replace(w, a);
    const read = async (id: string) =>
      (await call(parent, 'GET', `/family/invoices/${id}`)).statusCode;
    expect(await read(a)).toBe(200);
    expect(await read(b)).toBe(404);
    await issue(w, '2026-12-01', [b]);
    expect(await read(b)).toBe(200);
  });

  it('V17: tenant khác hủy kèm thay thế → 404, giáo viên không phải chủ → 403, không ghi gì; RLS cô lập bản nháp thay thế', async () => {
    const w = await world();
    const a = await issuedDec(w);
    const s = await seedTenant(t.worker);
    const other = { ...s, token: await t.tokenFor(s.userId) };
    const teacher = {
      token: await t.tokenFor(
        await seedMember(t.worker, w.who.tenantId, 'teacher'),
      ),
    };
    const before = await snapshot(w.who.tenantId);
    expect((await voidRaw(other, a, true)).statusCode).toBe(404);
    expect((await voidRaw(teacher, a, true)).statusCode).toBe(403);
    expect(await snapshot(w.who.tenantId)).toEqual(before);

    const b = await replace(w, a);
    await expectRowIsolated(appTx, {
      table: 'invoices',
      rowId: b,
      owner: w.who.userId,
      intruder: other.userId,
    });
    await expectInsertRejected(
      appTx,
      other.userId,
      sql`insert into invoices (id, tenant_id, period_id, student_id, replaces_invoice_id)
          values (${randomUUID()}, ${w.who.tenantId}, ${await periodId(w, '2026-12-01')}, ${w.students[0]}, ${a})`,
    );
  });

  it('V18: trả góp 3 đợt, A là đợt 2 → B đợt 2/3; chốt B rồi hủy có cờ → C thay B, A vẫn trỏ B', async () => {
    const who = await mkTenant();
    const cls = await addClass(
      who,
      'Luyện thi',
      ['course', 3_000_000, { installments: 3 }],
      '2027-01-31',
    );
    await q(
      `insert into schedule_rules (id, tenant_id, class_id, weekday, start_time, duration_min) values ($1, $2, $3, 1, '18:00', 90)`,
      [randomUUID(), who.tenantId, cls],
    );
    const stu = await addStudent(who, 'HS góp');
    await enroll(who, cls, stu);
    const w: World = { who, cls, students: [stu], sess: new Map() };
    const a = await issuedDec(w);
    const second = {
      totalAmount: 1_000_000,
      installmentNo: 2,
      installmentCount: 3,
    };
    expect(await get(w, a)).toMatchObject(second);
    const b = await replace(w, a);
    expect(await get(w, b)).toMatchObject({ ...second, status: 'draft' });
    await issue(w, '2026-12-01', [b]);
    const c = await replace(w, b);
    expect(await get(w, c)).toMatchObject({ ...second, replacesInvoiceId: b });
    expect((await get(w, b)).replacementInvoiceId).toBe(c);
    expect((await get(w, a)).replacementInvoiceId).toBe(b);
  });

  it('V20: sửa điểm danh sau khi hủy không đổi B (800.000 đ); chốt B rồi kỳ 01 có prev_adjustment -100.000 đ', async () => {
    const w = await world();
    const a = await issuedDec(w);
    const b = await replace(w, a);
    await mark(w.sess.get(DEC[0]!)!, w.students[0]!, 'excused');
    expect((await get(w, b)).totalAmount).toBe(800_000);
    await issue(w, '2026-12-01', [b]);
    expect((await get(w, b)).totalAmount).toBe(800_000);
    await job.run(CLOSE_JAN);
    const jan = await get(w, await invoiceId(w, '2027-01-01'));
    expect(
      kinds(jan, 'prev_adjustment').map((l) => [l.sessionDate, l.amount]),
    ).toEqual([[DEC[0], -100_000]]);
  });

  /** `replacementDraftCount` của kỳ 12 ở danh sách và ở chi tiết. */
  const replacementCounts = async (w: World) => [
    (await periodOf(w)).replacementDraftCount,
    (
      await ok<BillingPeriodDetail>(
        w.who,
        'GET',
        `/billing-periods/${await periodId(w, '2026-12-01')}`,
      )
    ).replacementDraftCount,
  ];

  it('V21: B không có phát sinh → replacementDraftCount = 0; thêm phụ thu 50.000 đ → 1', async () => {
    const w = await world();
    const b = await zeroReplacement(w);
    expect(await replacementCounts(w)).toEqual([0, 0]);
    await adjust(w, b, 'surcharge', 50_000);
    expect(await replacementCounts(w)).toEqual([1, 1]);
  });

  it('V23: số dư trả thừa trả đủ B (0 đ, có phát sinh) vẫn đếm 1; kỳ 01 chốt trước dùng bớt số dư → B 200.000 đ, đếm 1; chốt B → đếm 0', async () => {
    const w = await world({ dates: [...NOV, ...DEC, ...JAN] });
    await job.run(CLOSE_NOV);
    await issue(w, '2026-11-01');
    const nov = await invoiceId(w, '2026-11-01');
    const pay = async (amount: number) =>
      (
        await ok<{ payment: { id: string } }>(
          w.who,
          'POST',
          `/invoices/${nov}/payments`,
          { amount, method: 'cash' },
          201,
        )
      ).payment.id;
    const first = await pay(200_000);
    const a = await issuedDec(w);
    // Sau khi A đã phát hành (A không mang dòng chuyển kỳ) mới sửa khoản thu kỳ 11 thành trả thừa 1.000.000 đ.
    await ok(w.who, 'POST', `/payments/${first}/void`, { reason: 'nhầm' });
    await pay(1_200_000);
    const balance = async () =>
      (
        await q(
          `select coalesce(sum(debit - credit), 0)::int n from student_ledger where tenant_id = $1`,
          [w.who.tenantId],
        )
      )[0].n;
    expect(await balance()).toBe(-1_000_000);

    const b = await replace(w, a);
    expect((await get(w, b)).totalAmount).toBe(0);
    expect((await periodOf(w)).status).toBe('drafting');
    expect(await replacementCounts(w)).toEqual([1, 1]);

    await job.run(CLOSE_JAN);
    expect((await issue(w, '2027-01-01')).issuedCount).toBe(1);
    expect(await balance()).toBe(-600_000);
    expect((await get(w, b)).totalAmount).toBe(200_000);
    expect(await replacementCounts(w)).toEqual([1, 1]);

    expect((await issue(w, '2026-12-01', [b])).issuedCount).toBe(1);
    expect(await get(w, b)).toMatchObject({
      status: 'issued',
      totalAmount: 200_000,
    });
    expect(await balance()).toBe(0);
    expect(await replacementCounts(w)).toEqual([0, 0]);
  });

  it('V24: B 100.000 đ trừ điều chỉnh kỳ 11 -100.000 đ → phát sinh 0, đếm 0; kỳ 01 chốt trước lấy khoản điều chỉnh → B 100.000 đ, đếm 1 dù kỳ closed, chốt riêng được', async () => {
    const w = await world({ dates: [...NOV, DEC[0]!, ...JAN] });
    await job.run(CLOSE_NOV);
    await issue(w, '2026-11-01');
    await ok(
      w.who,
      'POST',
      `/invoices/${await invoiceId(w, '2026-11-01')}/payments`,
      { amount: 200_000, method: 'cash' },
      201,
    );
    const a = await issuedDec(w);
    await mark(w.sess.get(NOV[0]!)!, w.students[0]!, 'excused');
    const b = await replace(w, a);
    expect((await get(w, b)).lines.map((l) => [l.kind, l.amount])).toEqual([
      ['session', 100_000],
      ['prev_adjustment', -100_000],
    ]);
    expect((await periodOf(w)).status).toBe('closed');
    expect(await replacementCounts(w)).toEqual([0, 0]);

    await job.run(CLOSE_JAN);
    await issue(w, '2027-01-01');
    expect((await get(w, await invoiceId(w, '2027-01-01'))).totalAmount).toBe(
      300_000,
    );
    expect((await get(w, b)).totalAmount).toBe(100_000);
    expect((await periodOf(w)).status).toBe('closed');
    expect(await replacementCounts(w)).toEqual([1, 1]);
    expect((await issue(w, '2026-12-01', [b])).issuedCount).toBe(1);
    expect(await get(w, b)).toMatchObject({
      status: 'issued',
      totalAmount: 100_000,
    });
    expect(await replacementCounts(w)).toEqual([0, 0]);
  });

  it('V22: B 0 đ để nguyên, sửa 1 buổi thành có mặt → kỳ 01 không có prev_adjustment cho buổi đó (giới hạn đã biết)', async () => {
    const w = await world();
    await zeroReplacement(w);
    await mark(w.sess.get(DEC[0]!)!, w.students[0]!, 'present');
    await job.run(CLOSE_JAN);
    const jan = await get(w, await invoiceId(w, '2027-01-01'));
    expect(kinds(jan, 'prev_adjustment')).toEqual([]);
    expect(jan.totalAmount).toBe(400_000);
  });

  it('lọc studentId: lớp 2 học viên điểm danh khác nhau → B chỉ theo điểm danh của học viên bị thay, nháp học viên kia không đổi', async () => {
    const w = await world({ students: 2 });
    const [s1, s2] = w.students as [string, string];
    await mark(w.sess.get(DEC[0]!)!, s2, 'excused');
    await mark(w.sess.get(DEC[1]!)!, s2, 'excused');
    await job.run(CLOSE_DEC);
    const [a, other] = [
      await invoiceId(w, '2026-12-01', s1),
      await invoiceId(w, '2026-12-01', s2),
    ];
    await issue(w, '2026-12-01', [a]);
    await mark(w.sess.get(DEC[7]!)!, s1, 'excused');
    const b = await get(w, await replace(w, a));
    expect(b.studentId).toBe(s1);
    expect(b.totalAmount).toBe(700_000);
    expect(b.lines.filter((l) => !l.charged).map((l) => l.sessionDate)).toEqual(
      [DEC[7]],
    );
    expect(await get(w, other)).toMatchObject({
      status: 'draft',
      totalAmount: 600_000,
    });
  });

  it('thay hóa đơn không cảnh báo về lớp trọn khóa thiếu cấu hình mà học viên không học (job vẫn cảnh báo)', async () => {
    const w = await world();
    const course = await addClass(w.who, 'Khóa khác', [
      'course',
      1_000_000,
      {},
    ]);
    const warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const about = () =>
      warn.mock.calls.filter((c) => String(c[0]).includes(course)).length;
    try {
      const a = await issuedDec(w);
      expect(about()).toBe(1);
      await replace(w, a);
      expect(about()).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });
});
