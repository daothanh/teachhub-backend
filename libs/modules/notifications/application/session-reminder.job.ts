import { Injectable, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { uuidv7 } from '@teachhub/core';
import { TxService } from '@teachhub/db';
import { JobRuns } from '@teachhub/infra';
import { AbsenceNotifier, type Pending } from './absence-notifier.service.js';
import { quietUntilFor } from './delivery-plan.js';

export const JOB_SCHEDULE_REMINDERS = 'schedule.reminders';
export const TYPE_SESSION_REMINDER = 'session_reminder';
/** Mốc nhắc lớn nhất của `classes.reminder_minutes`: chỉ quét buổi bắt đầu trong chừng này phút tới. */
const MAX_REMINDER_MIN = 120;

type Due = {
  session_id: string;
  tenant_id: string;
  class_id: string;
  class_name: string;
  starts_at: Date;
  reminder_minutes: number;
};

/** Khóa chống gửi trùng gồm giờ bắt đầu: buổi bị dời có lượt nhắc mới theo giờ mới (US-2.5 AC3). */
export const reminderDedupeKey = (sessionId: string, startsAt: Date): string =>
  `${TYPE_SESSION_REMINDER}:${sessionId}:${startsAt.toISOString()}`;

/**
 * `schedule.reminders` (US-2.5, Spec §6.7): mỗi 5 phút, buổi `planned` của lớp đang mở có bật nhắc mà giờ bắt đầu đã vào
 * khoảng `reminder_minutes` thì tạo thông báo `session_reminder` cho chủ tenant (giáo viên) và tài khoản học sinh đang học,
 * rồi gửi FCM chữ chung. Đổi mốc nhắc thì lượt quét kế tiếp dùng mốc mới; buổi hủy không còn `planned` nên không nhắc.
 * Idempotent theo `(recipient, dedupe_key)`: chạy trùng hoặc BullMQ thử lại không gửi hai lần.
 * Giờ yên lặng (US-6.5): tenant đang trong khung thì bỏ lượt này; hết khung, lượt kế tiếp nhắc nếu buổi chưa bắt đầu.
 * shortcut: chỉ gửi push cho thông báo vừa tạo; FCM lỗi tạm thì không thử lại (nhắc lịch hết giá trị sau giờ học).
 * shortcut: giáo viên = chủ tenant; khi lớp có phân công giáo viên riêng thì gửi theo phân công.
 */
@Injectable()
export class SessionReminderJob {
  private readonly log = new Logger(SessionReminderJob.name);

  constructor(
    private readonly tx: TxService,
    private readonly runs: JobRuns,
    private readonly delivery: AbsenceNotifier,
  ) {}

  run(now = new Date()): Promise<number> {
    return this.runs.track(JOB_SCHEDULE_REMINDERS, async () => {
      const due = await this.tx.run(
        { userId: null },
        async (tx) =>
          (
            await tx.execute<Due>(sql`
            select s.id as session_id, s.tenant_id, s.class_id, c.name as class_name, s.starts_at, c.reminder_minutes
            from sessions s
            join classes c on c.tenant_id = s.tenant_id and c.id = s.class_id
            where s.status = 'planned' and c.status = 'active' and c.reminder_minutes is not null
              and s.starts_at > ${now}
              and s.starts_at <= ${now}::timestamptz + ${MAX_REMINDER_MIN} * interval '1 minute'
              and s.starts_at <= ${now}::timestamptz + c.reminder_minutes * interval '1 minute'
            order by s.starts_at`)
          ).rows,
      );
      const quiet = new Map<string, boolean>();
      const pending: Pending[] = [];
      for (const d of due) {
        const pend = await this.tx.run({ userId: null }, async (tx) => {
          if (!quiet.has(d.tenant_id))
            quiet.set(
              d.tenant_id,
              (await quietUntilFor(tx, d.tenant_id, now)) !== null,
            );
          if (quiet.get(d.tenant_id)) return [];
          const startsAt = new Date(d.starts_at);
          const recipients = (
            await tx.execute<{ user_id: string; membership_id: string }>(sql`
              select m.user_id, m.id as membership_id from memberships m
              where m.tenant_id = ${d.tenant_id} and m.role = 'tenant_owner' and m.status = 'active'
              union
              select m.user_id, m.id from memberships m
              join students st on st.tenant_id = ${d.tenant_id} and st.id = m.student_id and st.status = 'active'
              join enrollments e on e.tenant_id = st.tenant_id and e.student_id = st.id and e.class_id = ${d.class_id}
                and e.left_on is null
              where m.role = 'student' and m.status = 'active'`)
          ).rows;
          const body = {
            sessionId: d.session_id,
            classId: d.class_id,
            className: d.class_name,
            startsAt: startsAt.toISOString(),
            minutesBefore: d.reminder_minutes,
          };
          const out: Pending[] = [];
          for (const r of recipients) {
            // `do nothing`: dòng đã có = đã nhắc ở lượt trước, không gửi lại.
            const row = (
              await tx.execute<{ id: string }>(sql`
                insert into notifications (id, tenant_id, recipient_user_id, membership_id, type, urgency, payload, dedupe_key, event_at)
                values (${uuidv7()}, ${d.tenant_id}, ${r.user_id}, ${r.membership_id}, ${TYPE_SESSION_REMINDER}, 'normal',
                        ${JSON.stringify(body)}::jsonb, ${reminderDedupeKey(d.session_id, startsAt)}, ${now})
                on conflict (recipient_user_id, dedupe_key) do nothing
                returning id`)
            ).rows[0];
            if (row)
              out.push({
                notificationId: row.id,
                userId: r.user_id,
                type: TYPE_SESSION_REMINDER,
                urgent: false,
              });
          }
          return out;
        });
        pending.push(...pend);
      }
      for (const p of pending) {
        try {
          await this.delivery.deliver(p);
        } catch (e) {
          this.log.error(
            `gửi nhắc lịch ${p.notificationId} lỗi: ${e instanceof Error ? e.name : 'lỗi'}`,
          );
        }
      }
      return pending.length;
    });
  }
}
