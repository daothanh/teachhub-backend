import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { TxService } from '@teachhub/db';
import type { PushMessage } from '@teachhub/infra';
import * as schema from '../libs/db/src/schema/index.js';
import { formatInZone } from '../libs/modules/schedule/domain/zoned-time.js';
import { startTestApp, type TestApp } from './support/app.js';
import { seedTenant, type SeededTenant } from './support/seed.js';

type Who = SeededTenant & { token: string };
type Rule = { weekday: number; startTime: string; durationMin: number };

const TZ = 'Asia/Ho_Chi_Minh';
const DAY = 86_400_000;
const addDays = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const today = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(
  new Date(),
);
const nextMonday = (() => {
  let d = addDays(today, 2);
  while (new Date(`${d}T00:00:00Z`).getUTCDay() !== 1) d = addDays(d, 1);
  return d;
})();
const T3: Rule = { weekday: 2, startTime: '18:00', durationMin: 90 };
const T5: Rule = { weekday: 4, startTime: '18:00', durationMin: 90 };
/** `HH:MM` giờ VN của thời điểm cách bây giờ `h` giờ. */
const hhmm = (h: number) =>
  formatInZone(new Date(Date.now() + h * 3_600_000), TZ).slice(11, 16);

// US-2.2: phụ huynh nhận thông báo đổi lịch (một buổi và lịch lặp), qua outbox → ScheduleChangeNotifier.
describe('[tenant-isolation] thông báo đổi lịch cho phụ huynh', () => {
  let t: TestApp;
  let A: Who;
  let B: Who;
  let sent: PushMessage[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let notifier: any;

  const q = async (sql: string, params: unknown[] = []) =>
    (await t.worker.query(sql, params)).rows;
  const call = (
    who: Who,
    method: 'GET' | 'POST' | 'PUT' | 'PATCH',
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

  /** Lớp 2 tuần T3 + T5, một học viên có 2 phụ huynh có tài khoản (+ 1 chưa có vai trò parent), học viên khác của tenant B. */
  const world = async (who: Who) => {
    const c = await call(who, 'POST', '/classes', {
      name: 'Toán 9A',
      subject: 'Toán',
      grade: 9,
      mode: 'online',
      startDate: nextMonday,
      endDate: addDays(nextMonday, 13),
    });
    expect(c.statusCode, c.body).toBe(201);
    const classId = c.json().id as string;
    expect(
      (
        await call(who, 'PUT', `/classes/${classId}/schedule-rules`, {
          rules: [T3, T5],
        })
      ).statusCode,
    ).toBe(200);
    // Sự kiện của lần đặt lịch đầu (chưa có học viên) xử lý ngay, như relay; không ai nhận.
    await drain(who);
    const students: string[] = [];
    for (let i = 0; i < 2; i++) {
      const s = await call(who, 'POST', '/students', {
        fullName: `Học viên ${randomUUID()}`,
      });
      const studentId = s.json().id as string;
      students.push(studentId);
      expect(
        (
          await call(who, 'POST', `/classes/${classId}/enrollments`, {
            studentId,
          })
        ).statusCode,
      ).toBe(201);
    }
    const user = async () => {
      const id = randomUUID();
      await q(`insert into users (id, email) values ($1, $2)`, [
        id,
        `${id}@example.com`,
      ]);
      await q(
        `insert into memberships (id, user_id, role) values ($1, $2, 'parent')`,
        [randomUUID(), id],
      );
      await q(
        `insert into devices (id, user_id, token, platform) values ($1, $2, $3, 'android')`,
        [randomUUID(), id, `fcm-${randomUUID()}`],
      );
      return id;
    };
    const guard = (studentId: string, userId: string | null) =>
      q(
        `insert into guardians (id, tenant_id, student_id, full_name, user_id) values ($1, $2, $3, 'PH', $4)`,
        [randomUUID(), who.tenantId, studentId, userId],
      );
    // P1 là phụ huynh của cả hai con (chỉ nhận một tin), P2 của con thứ hai; phụ huynh còn lại chưa kích hoạt tài khoản → không nhận.
    const [p1, p2] = [await user(), await user()];
    await guard(students[0]!, p1);
    await guard(students[1]!, p1);
    await guard(students[1]!, p2);
    await guard(students[0]!, null);
    const parents = [p1, p2];
    const sessions = await q(
      `select id from sessions where class_id = $1 order by starts_at`,
      [classId],
    );
    return {
      classId,
      parents,
      sessionIds: sessions.map((r) => r.id as string),
    };
  };

  /** Chạy consumer cho mọi sự kiện đổi lịch chưa xử lý của tenant (như outbox relay), trả số sự kiện. */
  const handled = new Set<string>();
  const drain = async (who: Who) => {
    const evs = await q(
      `select id, type, payload from outbox_events where tenant_id = $1
         and type in ('schedule_changed', 'schedule_rules_changed') order by created_at, id`,
      [who.tenantId],
    );
    let n = 0;
    for (const e of evs) {
      if (handled.has(e.id)) continue;
      handled.add(e.id);
      n++;
      const job = { eventId: e.id, tenantId: who.tenantId, payload: e.payload };
      await (e.type === 'schedule_changed'
        ? notifier.handleSession(job)
        : notifier.handleRules(job));
    }
    return { n, evs };
  };
  const notes = (userIds: string[]) =>
    q(
      `select recipient_user_id as u, type, urgency, payload, send_after > created_at as deferred
       from notifications where recipient_user_id = any($1::uuid[]) order by created_at, id`,
      [userIds],
    );
  const setQuiet = (who: Who, start: string, end: string) =>
    q(
      `update tenants set settings = jsonb_set(settings, '{quietHours}', $2::jsonb) where id = $1`,
      [who.tenantId, JSON.stringify({ start, end })],
    );

  beforeAll(async () => {
    t = await startTestApp();
    const mk = async (): Promise<Who> => {
      const s = await seedTenant(t.worker);
      return { ...s, token: await t.tokenFor(s.userId) };
    };
    [A, B] = [await mk(), await mk()];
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
    const { ScheduleChangeNotifier } =
      await import('../libs/modules/notifications/application/schedule-change-notifier.service.js');
    const tx = new TxService(
      drizzle(t.worker, { schema, casing: 'snake_case' }),
    );
    notifier = new ScheduleChangeNotifier(
      tx,
      new AbsenceNotifier(tx, push as never),
    );
  }, 180_000);
  afterAll(() => t?.stop());

  it('dời buổi → mỗi phụ huynh có vai trò nhận một `schedule_changed` + push; phát lại sự kiện không trùng; tenant B không thấy', async () => {
    const w = await world(A);
    const other = await world(B);
    sent = [];
    const res = await call(
      A,
      'POST',
      `/sessions/${w.sessionIds[1]}/reschedule`,
      {
        startsAt: `${addDays(nextMonday, 5)}T09:00:00+07:00`,
        reason: 'Cô bận',
      },
    );
    expect(res.statusCode, res.body).toBe(200);
    const { n, evs } = await drain(A);
    expect(n).toBe(1);
    const rows = await notes(w.parents);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      type: 'schedule_changed',
      urgency: 'normal',
      deferred: false,
      payload: {
        classId: w.classId,
        className: 'Toán 9A',
        sessionId: w.sessionIds[1],
        change: 'rescheduled',
        sessionStartsAt: `${addDays(nextMonday, 5)}T09:00:00+07:00`,
        previousStartsAt: `${addDays(nextMonday, 3)}T18:00:00+07:00`,
        reason: 'Cô bận',
      },
    });
    expect(sent).toHaveLength(2);
    expect(sent[0]!.data).toMatchObject({ type: 'schedule_changed' });

    // Phát lại (relay giao ít nhất một lần): không thêm dòng, không push lại.
    const ev = evs.at(-1)!;
    await notifier.handleSession({
      eventId: ev.id,
      tenantId: A.tenantId,
      payload: ev.payload,
    });
    expect(await notes(w.parents)).toHaveLength(2);
    expect(sent).toHaveLength(2);
    expect(await notes(other.parents)).toHaveLength(0);
  });

  it('hủy buổi trong 24 giờ tới giữa giờ yên lặng → khẩn, gửi ngay; buổi xa hơn → hoãn tới hết khung', async () => {
    const w = await world(A);
    await setQuiet(A, hhmm(-1), hhmm(2));
    try {
      sent = [];
      // Buổi xa (> 24 giờ): hủy giữa giờ yên lặng → normal, send_after = hết khung, chưa push.
      await call(A, 'POST', `/sessions/${w.sessionIds[0]}/cancel`, {});
      await drain(A);
      expect(await notes(w.parents)).toEqual([
        expect.objectContaining({ urgency: 'normal', deferred: true }),
        expect.objectContaining({ urgency: 'normal', deferred: true }),
      ]);
      expect(sent).toHaveLength(0);

      // Dời buổi sang 3 giờ tới → khẩn, gửi ngay dù đang giờ yên lặng.
      await call(A, 'POST', `/sessions/${w.sessionIds[1]}/reschedule`, {
        startsAt: new Date(Date.now() + 3 * 3_600_000).toISOString(),
      });
      await drain(A);
      const urgent = (await notes(w.parents)).filter(
        (r) => r.urgency === 'urgent',
      );
      expect(urgent).toHaveLength(2);
      expect(urgent.every((r) => !r.deferred)).toBe(true);
      expect(sent).toHaveLength(2);
    } finally {
      await setQuiet(A, '03:00', '03:01');
    }
  });

  it('đổi lịch lặp → MỘT `schedule_rules_changed` mỗi phụ huynh (không phải mỗi buổi), khớp `impact.parentsToNotify`; dryRun không gửi', async () => {
    const w = await world(A);
    sent = [];
    const body = { rules: [{ ...T3, startTime: '19:00' }, T5] };
    const dry = await call(A, 'PUT', `/classes/${w.classId}/schedule-rules`, {
      ...body,
      dryRun: true,
    });
    expect(dry.statusCode, dry.body).toBe(200);
    expect(dry.json().impact.parentsToNotify).toBe(2);
    expect((await drain(A)).n).toBe(0);
    expect(await notes(w.parents)).toHaveLength(0);

    const real = await call(
      A,
      'PUT',
      `/classes/${w.classId}/schedule-rules`,
      body,
    );
    expect(real.statusCode, real.body).toBe(200);
    expect(real.json().impact).toMatchObject({
      sessionsChanged: 2,
      parentsToNotify: 2,
    });
    expect((await drain(A)).n).toBe(1);
    const rows = await notes(w.parents);
    expect(rows).toHaveLength(real.json().impact.parentsToNotify);
    expect(rows[0]).toMatchObject({
      type: 'schedule_rules_changed',
      payload: {
        classId: w.classId,
        className: 'Toán 9A',
        firstAffectedOn: real.json().impact.firstAffectedOn,
        sessionsChanged: 2,
        sessionsRemoved: 0,
        sessionsAdded: 0,
      },
    });
    expect(sent).toHaveLength(2);

    // PUT lại cùng lịch: không buổi nào đổi → không sự kiện.
    await call(A, 'PUT', `/classes/${w.classId}/schedule-rules`, body);
    expect((await drain(A)).n).toBe(0);
  });

  it('PATCH lớp đổi endDate/startDate làm buổi đổi → MỘT `schedule_rules_changed` mỗi phụ huynh; dryRun và PATCH không đổi buổi không gửi', async () => {
    const w = await world(A);
    sent = [];
    // Rút ngắn còn 1 tuần: bỏ 2 buổi tuần sau.
    const shorter = { endDate: addDays(nextMonday, 6) };
    const dry = await call(A, 'PATCH', `/classes/${w.classId}`, {
      ...shorter,
      dryRun: true,
    });
    expect(dry.statusCode, dry.body).toBe(200);
    expect((await drain(A)).n).toBe(0);

    const real = await call(A, 'PATCH', `/classes/${w.classId}`, shorter);
    expect(real.statusCode, real.body).toBe(200);
    const { n, evs } = await drain(A);
    expect(n).toBe(1);
    expect(evs.at(-1)).toMatchObject({
      type: 'schedule_rules_changed',
      payload: {
        classId: w.classId,
        firstAffectedOn: addDays(nextMonday, 8),
        firstAffectedAt: new Date(
          `${addDays(nextMonday, 8)}T18:00:00+07:00`,
        ).toISOString(),
        sessionsChanged: 0,
        sessionsRemoved: 2,
        sessionsAdded: 0,
      },
    });
    const rows = await notes(w.parents);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      type: 'schedule_rules_changed',
      payload: { classId: w.classId, sessionsRemoved: 2 },
    });
    expect(sent).toHaveLength(2);

    // Lùi ngày bắt đầu (lớp chưa điểm danh) → bỏ buổi tuần đầu: thêm một sự kiện.
    const later = await call(A, 'PATCH', `/classes/${w.classId}`, {
      startDate: addDays(nextMonday, 3),
    });
    expect(later.statusCode, later.body).toBe(200);
    expect((await drain(A)).evs.at(-1)!.payload).toMatchObject({
      firstAffectedOn: addDays(nextMonday, 1),
      sessionsRemoved: 1,
    });

    // Đổi endDate mà không buổi nào đổi (ngày giữa hai buổi), hay PATCH không đụng kỳ hạn → không sự kiện.
    await call(A, 'PATCH', `/classes/${w.classId}`, {
      endDate: addDays(nextMonday, 5),
    });
    await call(A, 'PATCH', `/classes/${w.classId}`, { name: 'Toán 9B' });
    expect((await drain(A)).n).toBe(0);
  });

  it('lớp tắt `notificationSettings.schedule` → không tạo thông báo, không push (cả một buổi lẫn lịch lặp)', async () => {
    const w = await world(A);
    expect(
      (
        await call(A, 'PATCH', `/classes/${w.classId}`, {
          notificationSettings: { schedule: false },
        })
      ).statusCode,
    ).toBe(200);
    sent = [];
    await call(A, 'POST', `/sessions/${w.sessionIds[0]}/cancel`, {});
    const put = await call(A, 'PUT', `/classes/${w.classId}/schedule-rules`, {
      rules: [T3],
    });
    expect(put.json().impact.parentsToNotify).toBe(0);
    expect((await drain(A)).n).toBe(2);
    expect(await notes(w.parents)).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it('lớp đã lưu trữ khi worker xử lý → bỏ qua', async () => {
    const w = await world(A);
    await call(A, 'POST', `/sessions/${w.sessionIds[0]}/cancel`, {});
    await q(`update classes set status = 'archived' where id = $1`, [
      w.classId,
    ]);
    sent = [];
    expect((await drain(A)).n).toBe(1);
    expect(await notes(w.parents)).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });
});
