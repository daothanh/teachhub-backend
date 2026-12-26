import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { TxService } from '@teachhub/db';
import type { PushMessage } from '@teachhub/infra';
import * as schema from '../libs/db/src/schema/index.js';
import { formatInZone } from '../libs/modules/schedule/domain/zoned-time.js';
import { startTestApp, type TestApp } from './support/app.js';
import { seedTenant, type SeededTenant } from './support/seed.js';

type Who = SeededTenant & { token: string };
type Job = {
  eventId: string;
  tenantId: string;
  payload: Record<string, unknown>;
};

const TZ = 'Asia/Ho_Chi_Minh';
/** Thời điểm cách bây giờ `h` giờ, tròn phút. */
const inHours = (h: number) =>
  new Date(Math.floor((Date.now() + h * 3_600_000) / 60_000) * 60_000);
const local = (d: Date) => formatInZone(d, TZ);

// US-2.2 AC1, US-6.1, US-6.2 AC3, US-6.5 AC2: dời, hủy, tạo buổi bù qua API → sự kiện outbox → thông báo + push.
describe('schedule_changed: thông báo cho phụ huynh và học sinh của lớp', () => {
  let t: TestApp;
  let A: Who;
  let B: Who;
  let sent: PushMessage[];
  let pushOk: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let notifier: any;

  const q = async (sql: string, params: unknown[] = []) =>
    (await t.worker.query(sql, params)).rows;
  const call = (
    token: string,
    method: 'GET' | 'POST',
    url: string,
    payload?: object,
  ) =>
    t.app.inject({
      method,
      url: `/v1${url}`,
      payload,
      headers: {
        authorization: `Bearer ${token}`,
        ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}),
      },
    });

  beforeAll(async () => {
    t = await startTestApp();
    const mk = async () => {
      const s = await seedTenant(t.worker);
      return { ...s, token: await t.tokenFor(s.userId) };
    };
    A = await mk();
    B = await mk();
    const push = {
      enabled: true,
      send: (m: PushMessage[]) => {
        if (pushOk) sent.push(...m);
        return Promise.resolve(
          m.map(() =>
            pushOk
              ? { ok: true as const, messageId: 'm1' }
              : { ok: false as const, invalidToken: false, error: 'tạm' },
          ),
        );
      },
    };
    // import động: @teachhub/core kiểm env khi nạp, mà env chỉ có sau startTestApp.
    const { AbsenceNotifier } =
      await import('../libs/modules/notifications/application/absence-notifier.service.js');
    const { ScheduleChangedNotifier } =
      await import('../libs/modules/notifications/application/schedule-changed-notifier.service.js');
    const tx = new TxService(
      drizzle(t.worker, { schema, casing: 'snake_case' }),
    );
    notifier = new ScheduleChangedNotifier(
      tx,
      new AbsenceNotifier(tx, push as never),
    );
  }, 180_000);
  beforeEach(() => {
    sent = [];
    pushOk = true;
  });
  afterAll(async () => t?.stop());

  const mkClass = async (who: Who, settings: object = {}) => {
    const id = randomUUID();
    await q(
      `insert into classes (id, tenant_id, branch_id, name, subject, grade, mode, start_date, notification_settings)
       values ($1, $2, $3, 'Toán 9A', 'Toán', 9, 'online', '2026-01-01', $4::jsonb)`,
      [id, who.tenantId, who.branchId, JSON.stringify(settings)],
    );
    return id;
  };
  const mkSession = async (who: Who, classId: string, startsAt: Date) => {
    const id = randomUUID();
    await q(
      `insert into sessions (id, tenant_id, class_id, session_date, starts_at, ends_at)
       values ($1, $2, $3, ($4::timestamptz at time zone '${TZ}')::date, $4, $4::timestamptz + interval '90 minutes')`,
      [id, who.tenantId, classId, startsAt.toISOString()],
    );
    return id;
  };
  const mkStudent = async (
    who: Who,
    classId: string,
    opts: { status?: string; leftOn?: string; joinedOn?: string } = {},
  ) => {
    const id = randomUUID();
    await q(
      `insert into students (id, tenant_id, full_name, status) values ($1, $2, 'Trần Bảo Châu', $3)`,
      [id, who.tenantId, opts.status ?? 'active'],
    );
    await q(
      `insert into enrollments (id, tenant_id, class_id, student_id, joined_on, left_on) values ($1, $2, $3, $4, $5, $6)`,
      [
        randomUUID(),
        who.tenantId,
        classId,
        id,
        opts.joinedOn ?? '2026-01-01',
        opts.leftOn ?? null,
      ],
    );
    return id;
  };
  /** Tài khoản có vai trò `role` và một thiết bị. */
  const mkUser = async (role: 'parent' | 'student', studentId?: string) => {
    const id = randomUUID();
    await q(`insert into users (id, email) values ($1, $2)`, [
      id,
      `${id}@example.com`,
    ]);
    await q(
      `insert into memberships (id, user_id, role, student_id) values ($1, $2, $3, $4)`,
      [randomUUID(), id, role, studentId ?? null],
    );
    await q(
      `insert into devices (id, user_id, token, platform) values ($1, $2, $3, 'android')`,
      [randomUUID(), id, `fcm-${id}`],
    );
    return id;
  };
  const link = (who: Who, studentId: string, userId: string) =>
    q(
      `insert into guardians (id, tenant_id, student_id, full_name, user_id) values ($1, $2, $3, 'PH', $4)`,
      [randomUUID(), who.tenantId, studentId, userId],
    );
  /** Lớp có một buổi, một học viên và phụ huynh đã kích hoạt. */
  const world = async (startsAt = inHours(72), settings: object = {}) => {
    const classId = await mkClass(A, settings);
    const sessionId = await mkSession(A, classId, startsAt);
    const studentId = await mkStudent(A, classId);
    const parent = await mkUser('parent');
    await link(A, studentId, parent);
    return { classId, sessionId, studentId, parent, startsAt };
  };
  /** Gọi API đổi lịch rồi trả đúng dữ liệu job mà relay đẩy vào hàng đợi. */
  const change = async (
    action: 'reschedule' | 'cancel' | 'makeup',
    sessionId: string,
    body: object = {},
    who = A,
  ): Promise<Job> => {
    const res = await call(
      who.token,
      'POST',
      `/sessions/${sessionId}/${action}`,
      body,
    );
    expect(res.statusCode, res.body).toBeLessThan(300);
    const [e] = await q(
      `select id, tenant_id, payload from outbox_events
       where type = 'schedule_changed' and payload->>'sessionId' = $1 order by created_at desc, id desc limit 1`,
      [res.json().id],
    );
    return { eventId: e.id, tenantId: e.tenant_id, payload: e.payload };
  };
  const setQuiet = (who: Who, start: string, end: string) =>
    q(
      `update tenants set settings = jsonb_set(settings, '{quietHours}', $2::jsonb) where id = $1`,
      [who.tenantId, JSON.stringify({ start, end })],
    );
  /** Khung yên lặng của tenant phủ quanh bây giờ. */
  const quietNow = (who: Who, tz = TZ) => {
    const hhmm = (h: number) => formatInZone(inHours(h), tz).slice(11, 16);
    return setQuiet(who, hhmm(-1), hhmm(1));
  };
  const quietOff = (who: Who) => setQuiet(who, '03:00', '03:01');
  const inbox = (userId: string) =>
    q(
      `select n.type, n.urgency, n.payload, n.tenant_id, n.send_after > n.created_at as deferred,
              (select d.status from notification_deliveries d where d.notification_id = n.id and d.channel = 'push') as push
       from notifications n where n.recipient_user_id = $1 order by n.created_at, n.id`,
      [userId],
    );

  it('dời buổi: phụ huynh nhận thông báo giờ mới, giờ cũ, lý do; push chữ chung; thấy trong GET /notifications', async () => {
    const w = await world();
    const to = inHours(96);
    await notifier.handle(
      await change('reschedule', w.sessionId, {
        startsAt: to.toISOString(),
        reason: 'Cô bận việc',
      }),
    );
    const payload = {
      classId: w.classId,
      className: 'Toán 9A',
      sessionId: w.sessionId,
      change: 'rescheduled',
      sessionStartsAt: local(to),
      previousStartsAt: local(w.startsAt),
      reason: 'Cô bận việc',
    };
    expect(await inbox(w.parent)).toEqual([
      {
        type: 'schedule_changed',
        urgency: 'normal',
        payload,
        tenant_id: A.tenantId,
        deferred: false,
        push: 'sent',
      },
    ]);
    expect(sent).toHaveLength(1);
    expect(Object.keys(sent[0]!.data).sort()).toEqual([
      'notificationId',
      'type',
    ]);
    expect(JSON.stringify(sent[0]!.copy)).not.toContain('Toán 9A');

    const res = await call(
      await t.tokenFor(w.parent),
      'GET',
      '/notifications?limit=10',
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({
      items: [{ type: 'schedule_changed', payload }],
      unreadCount: 1,
    });
  });

  it('hủy buổi: change = cancelled, giờ của buổi bị hủy, previousStartsAt null, không lý do → null', async () => {
    const w = await world();
    await notifier.handle(await change('cancel', w.sessionId));
    expect((await inbox(w.parent)).map((n) => n.payload)).toEqual([
      expect.objectContaining({
        sessionId: w.sessionId,
        change: 'cancelled',
        sessionStartsAt: local(w.startsAt),
        previousStartsAt: null,
        reason: null,
      }),
    ]);
    expect(sent).toHaveLength(1);
  });

  it('buổi bù: thông báo trỏ tới buổi mới với giờ mới', async () => {
    const w = await world();
    await notifier.handle(await change('cancel', w.sessionId));
    const at = inHours(120);
    const job = await change('makeup', w.sessionId, {
      startsAt: at.toISOString(),
    });
    await notifier.handle(job);
    const items = await inbox(w.parent);
    expect(items.map((n) => n.payload.change)).toEqual(['cancelled', 'makeup']);
    expect(items[1].payload).toMatchObject({
      sessionId: job.payload.sessionId,
      sessionStartsAt: local(at),
      previousStartsAt: null,
    });
    expect(job.payload.sessionId).not.toBe(w.sessionId);
    expect(sent).toHaveLength(2);
  });

  it('người nhận: phụ huynh và học sinh của lớp, hai con cùng lớp chỉ một tin; không gửi người đã rời lớp, nghỉ học, đã gỡ liên kết, bị thu hồi vai trò, lớp khác', async () => {
    const w = await world();
    await link(A, await mkStudent(A, w.classId), w.parent); // con thứ hai cùng lớp
    const pupil = await mkUser('student', w.studentId);

    const leftClass = await mkUser('parent');
    const gone = await mkStudent(A, w.classId, { leftOn: '2026-02-01' });
    await link(A, gone, leftClass);
    const leftPupil = await mkUser('student', gone);
    const leftSchool = await mkUser('parent');
    await link(
      A,
      await mkStudent(A, w.classId, { status: 'left' }),
      leftSchool,
    );
    const unlinked = await mkUser('parent');
    await link(A, w.studentId, unlinked);
    await q(`update guardians set deleted_at = now() where user_id = $1`, [
      unlinked,
    ]);
    const revoked = await mkUser('parent');
    await link(A, await mkStudent(A, w.classId), revoked);
    await q(`update memberships set status = 'revoked' where user_id = $1`, [
      revoked,
    ]);
    const otherClass = await mkUser('parent');
    await link(A, await mkStudent(A, await mkClass(A)), otherClass);

    await notifier.handle(await change('cancel', w.sessionId));
    expect(await inbox(w.parent)).toHaveLength(1);
    expect(await inbox(pupil)).toHaveLength(1);
    for (const u of [
      leftClass,
      leftPupil,
      leftSchool,
      unlinked,
      revoked,
      otherClass,
    ])
      expect(await inbox(u)).toEqual([]);
    expect(sent.map((m) => m.token).sort()).toEqual(
      [`fcm-${w.parent}`, `fcm-${pupil}`].sort(),
    );
  });

  it('lớp tắt loại `schedule`: không thông báo, không push; bật lại không gửi bù', async () => {
    const w = await world(undefined, { schedule: false });
    await notifier.handle(await change('cancel', w.sessionId));
    await q(
      `update classes set notification_settings = '{"schedule":true}'::jsonb where id = $1`,
      [w.classId],
    );
    expect(await inbox(w.parent)).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('chạy lại sự kiện: một thông báo, một push; push lỗi tạm thì ném lỗi rồi lần sau gửi đúng một lần', async () => {
    const w = await world();
    const job = await change('cancel', w.sessionId);
    pushOk = false;
    await expect(notifier.handle(job)).rejects.toThrow('lỗi tạm');
    pushOk = true;
    await notifier.handle(job);
    await notifier.handle(job);
    expect((await inbox(w.parent)).map((n) => n.push)).toEqual(['sent']);
    expect(sent).toHaveLength(1);
  });

  it('đổi liên tiếp: sự kiện đã lỗi thời (giờ khác hoặc đã hủy) bị bỏ, chỉ báo trạng thái hiện tại', async () => {
    const w = await world();
    const first = await change('reschedule', w.sessionId, {
      startsAt: inHours(96).toISOString(),
    });
    const latest = inHours(100);
    const second = await change('reschedule', w.sessionId, {
      startsAt: latest.toISOString(),
    });
    await notifier.handle(second);
    await notifier.handle(first); // tới muộn, đảo thứ tự
    expect(
      (await inbox(w.parent)).map((n) => n.payload.sessionStartsAt),
    ).toEqual([local(latest)]);

    const third = await change('reschedule', w.sessionId, {
      startsAt: inHours(110).toISOString(),
    });
    const cancelled = await change('cancel', w.sessionId);
    await notifier.handle(third);
    await notifier.handle(cancelled);
    expect((await inbox(w.parent)).map((n) => n.payload.change)).toEqual([
      'rescheduled',
      'cancelled',
    ]);
  });

  it('giờ yên lặng (US-6.5): đổi lịch trong 24 giờ tới gửi ngay và khẩn, kể cả dời buổi tối nay sang tuần sau; xa hơn thì hoãn', async () => {
    await quietNow(A);
    try {
      const soon = await world(inHours(5));
      await notifier.handle(
        await change('reschedule', soon.sessionId, {
          startsAt: inHours(24 * 7).toISOString(),
        }),
      );
      const pulled = await world(inHours(24 * 7));
      await notifier.handle(
        await change('reschedule', pulled.sessionId, {
          startsAt: inHours(20).toISOString(),
        }),
      );
      for (const w of [soon, pulled])
        expect(await inbox(w.parent)).toMatchObject([
          { urgency: 'urgent', deferred: false, push: 'sent' },
        ]);
      expect(sent.map((m) => m.urgent)).toEqual([true, true]);

      const far = await world(inHours(30));
      await notifier.handle(await change('cancel', far.sessionId));
      expect(await inbox(far.parent)).toMatchObject([
        { urgency: 'normal', deferred: true, push: null },
      ]);
      expect(sent).toHaveLength(2);
    } finally {
      await quietOff(A);
    }
  });

  it.each(['reschedule', 'cancel'] as const)(
    'giờ yên lặng: dời buổi trong 24 giờ tới rồi %s tiếp trước khi worker chạy → tin khẩn đầu vẫn gửi ngay, kể cả sau lỗi push tạm',
    async (next) => {
      await quietNow(A);
      try {
        const w = await world(inHours(8));
        const e1 = await change('reschedule', w.sessionId, {
          startsAt: inHours(72).toISOString(),
        });
        const e2 = await change(
          next,
          w.sessionId,
          next === 'reschedule' ? { startsAt: inHours(96).toISOString() } : {},
        );
        pushOk = false;
        await expect(notifier.handle(e1)).rejects.toThrow('lỗi tạm');
        pushOk = true;
        await notifier.handle(e1);
        await notifier.handle(e2);
        expect(await inbox(w.parent)).toMatchObject([
          { urgency: 'urgent', deferred: false, push: 'sent' },
          { urgency: 'normal', deferred: true, push: null },
        ]);
        expect(sent).toHaveLength(1);
      } finally {
        await quietOff(A);
      }
    },
  );

  it('hủy buổi đang diễn ra là tin khẩn; buổi đã kết thúc thì không', async () => {
    await quietNow(A);
    try {
      const running = await world(inHours(-1)); // dài 90 phút
      await notifier.handle(await change('cancel', running.sessionId));
      expect(await inbox(running.parent)).toMatchObject([
        { urgency: 'urgent', deferred: false },
      ]);
      const over = await world(inHours(-3));
      await notifier.handle(await change('cancel', over.sessionId));
      expect(await inbox(over.parent)).toMatchObject([
        { urgency: 'normal', deferred: true },
      ]);
    } finally {
      await quietOff(A);
    }
  });

  it('học viên chưa vào học lúc buổi diễn ra thì không báo; dời thì so với ngày muộn hơn giữa giờ cũ và mới', async () => {
    const w = await world(inHours(72));
    const joins = async (h: number) => {
      const parent = await mkUser('parent');
      const s = await mkStudent(A, w.classId, {
        joinedOn: local(inHours(h)).slice(0, 10),
      });
      await link(A, s, parent);
      return parent;
    };
    const between = await joins(120); // sau giờ cũ, trước giờ mới
    const later = await joins(240);
    const count = async (u: string) => (await inbox(u)).length;

    await notifier.handle(
      await change('reschedule', w.sessionId, {
        startsAt: inHours(168).toISOString(),
      }),
    );
    expect([await count(between), await count(later)]).toEqual([1, 0]);
    // Dời về sớm: người vào học trước giờ cũ vẫn cần biết.
    await notifier.handle(
      await change('reschedule', w.sessionId, {
        startsAt: inHours(72).toISOString(),
      }),
    );
    expect([await count(between), await count(later)]).toEqual([2, 0]);
    await notifier.handle(await change('cancel', w.sessionId));
    expect([await count(between), await count(later)]).toEqual([2, 0]);
  });

  it('tenant múi giờ khác VN: giờ trong payload, ngày vào học và giờ yên lặng theo múi giờ tenant', async () => {
    const tz = 'America/New_York';
    const s = await seedTenant(t.worker);
    const C = { ...s, token: await t.tokenFor(s.userId) };
    await q(`update tenants set timezone = $2 where id = $1`, [C.tenantId, tz]);
    // 02:00 UTC: ở New York còn là tối hôm trước, ở VN đã sang ngày.
    const utcDay = inHours(96).toISOString().slice(0, 10);
    const startsAt = new Date(`${utcDay}T02:00:00Z`);
    const classId = await mkClass(C);
    const sessionId = await mkSession(C, classId, startsAt);
    const parent = await mkUser('parent');
    await link(C, await mkStudent(C, classId), parent);
    const nextDay = await mkUser('parent');
    await link(C, await mkStudent(C, classId, { joinedOn: utcDay }), nextDay);
    await quietNow(C, tz);
    await notifier.handle(await change('cancel', sessionId, {}, C));
    expect(await inbox(parent)).toMatchObject([
      {
        payload: { sessionStartsAt: formatInZone(startsAt, tz) },
        urgency: 'normal',
        deferred: true,
      },
    ]);
    expect(await inbox(nextDay)).toEqual([]);
  });

  it('chéo tenant: phụ huynh của tenant B không nhận; sự kiện mang tenantId sai không tạo gì', async () => {
    const w = await world();
    const classB = await mkClass(B);
    const parentB = await mkUser('parent');
    await link(B, await mkStudent(B, classB), parentB);
    const job = await change('cancel', w.sessionId);

    await notifier.handle({ ...job, tenantId: B.tenantId });
    expect(await inbox(w.parent)).toEqual([]);
    expect(await inbox(parentB)).toEqual([]);

    await notifier.handle(job);
    expect(await inbox(w.parent)).toHaveLength(1);
    expect(await inbox(parentB)).toEqual([]);
    const res = await call(
      await t.tokenFor(parentB),
      'GET',
      '/notifications?limit=10',
    );
    expect(res.json().items).toEqual([]);
  });
});
