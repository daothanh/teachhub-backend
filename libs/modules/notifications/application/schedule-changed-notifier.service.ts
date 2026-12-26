import { Injectable, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { uuidv7 } from '@teachhub/core';
import { TxService } from '@teachhub/db';
import { formatInZone } from '@teachhub/modules/schedule';
import {
  AbsenceNotifier,
  type Pending,
  PushDeliveryError,
} from './absence-notifier.service.js';
import { quietUntilFor } from './delivery-plan.js';
import { isEnabled } from '../domain/notification-settings.js';

export const TYPE_SCHEDULE_CHANGED = 'schedule_changed';
/** Đổi lịch chạm tới chừng này giờ tới là tin khẩn, không hoãn vì giờ yên lặng (US-6.5 AC2). */
const URGENT_WITHIN_MS = 24 * 3_600_000;

export const scheduleChangedJobSchema = z.object({
  eventId: z.uuid(),
  tenantId: z.uuid(),
  payload: z.object({
    change: z.enum(['rescheduled', 'cancelled', 'makeup']),
    sessionId: z.uuid(),
    previousStartsAt: z.iso.datetime().nullable(),
    startsAt: z.iso.datetime(),
    reason: z.string().nullable(),
  }),
});

/**
 * Xử lý sự kiện outbox `schedule_changed` (US-2.2 AC1): giáo viên dời, hủy hoặc tạo buổi bù → thông báo + push cho phụ huynh đã
 * kích hoạt và tài khoản học sinh của học viên đang ở lớp. Mỗi người một tin dù có nhiều con cùng lớp; payload không có dữ liệu học viên.
 * Idempotent theo `eventId` (khóa `(recipient, dedupe_key)`), phần gửi dùng lại `AbsenceNotifier.deliver`.
 * Giờ yên lặng (US-6.5): buổi ở giờ cũ hoặc giờ mới đang diễn ra hay bắt đầu trong 24 giờ tới là tin khẩn, gửi ngay; còn lại do job
 * `notify.deferred-push` gửi.
 * Mỗi lần đổi là một tin. Buổi đã đổi tiếp trước khi worker chạy thì bỏ sự kiện cũ, trừ tin khẩn: lần đổi sau có thể không khẩn và bị
 * hoãn, phụ huynh sẽ đưa con tới theo giờ cũ.
 */
@Injectable()
export class ScheduleChangedNotifier {
  private readonly log = new Logger(ScheduleChangedNotifier.name);

  constructor(
    private readonly tx: TxService,
    private readonly delivery: AbsenceNotifier,
  ) {}

  async handle(job: unknown): Promise<void> {
    const { eventId, tenantId, payload } = scheduleChangedJobSchema.parse(job);
    const pending = await this.tx.run({ userId: null }, async (tx) => {
      const s = (
        await tx.execute<{
          class_id: string;
          class_name: string;
          settings: unknown;
          tz: string;
          duration_ms: number;
          stale: boolean;
        }>(sql`
          select s.class_id, c.name as class_name, c.notification_settings as settings, t.timezone as tz,
                 (extract(epoch from s.ends_at - s.starts_at) * 1000)::float8 as duration_ms,
                 s.starts_at <> ${payload.startsAt}::timestamptz
                   or (s.status = 'cancelled') <> ${payload.change === 'cancelled'} as stale
            from sessions s
            join classes c on c.tenant_id = s.tenant_id and c.id = s.class_id
            join tenants t on t.id = s.tenant_id
           where s.tenant_id = ${tenantId} and s.id = ${payload.sessionId}`)
      ).rows[0];
      if (!s || !isEnabled(s.settings, TYPE_SCHEDULE_CHANGED)) return [];
      const now = Date.now();
      const urgent = [payload.startsAt, payload.previousStartsAt].some(
        (iso) => {
          if (!iso) return false;
          const at = Date.parse(iso);
          return at + s.duration_ms > now && at <= now + URGENT_WITHIN_MS;
        },
      );
      if (s.stale && !urgent) return [];

      const recipients = (
        await tx.execute<{ user_id: string; membership_id: string }>(sql`
          with roster as (
            select st.id from enrollments e
            join students st on st.tenant_id = e.tenant_id and st.id = e.student_id and st.status <> 'left'
            where e.tenant_id = ${tenantId} and e.class_id = ${s.class_id} and e.left_on is null
              and e.joined_on <= (greatest(${payload.startsAt}::timestamptz, ${payload.previousStartsAt}::timestamptz) at time zone ${s.tz})::date
          )
          select distinct on (user_id) user_id, membership_id from (
            select m.user_id, m.id as membership_id, m.role
              from roster r
              join guardians g on g.tenant_id = ${tenantId} and g.student_id = r.id and g.deleted_at is null
              join memberships m on m.user_id = g.user_id and m.role = 'parent' and m.status = 'active'
                and (m.student_id is null or m.student_id = r.id)
            union all
            select m.user_id, m.id, m.role
              from roster r
              join memberships m on m.student_id = r.id and m.role = 'student' and m.status = 'active'
          ) q order by user_id, role, membership_id`)
      ).rows;

      const zoned = (iso: string) => formatInZone(new Date(iso), s.tz);
      const body = {
        classId: s.class_id,
        className: s.class_name,
        sessionId: payload.sessionId,
        change: payload.change,
        sessionStartsAt: zoned(payload.startsAt),
        previousStartsAt:
          payload.change === 'rescheduled' && payload.previousStartsAt
            ? zoned(payload.previousStartsAt)
            : null,
        reason: payload.reason,
      };
      const until = urgent ? null : await quietUntilFor(tx, tenantId);
      const out: Pending[] = [];
      for (const r of recipients) {
        const row = (
          await tx.execute<{ id: string; deferred: boolean }>(sql`
            insert into notifications (id, tenant_id, recipient_user_id, membership_id, type, urgency, payload, dedupe_key, event_at, send_after)
            values (${uuidv7()}, ${tenantId}, ${r.user_id}, ${r.membership_id}, ${TYPE_SCHEDULE_CHANGED}, ${urgent ? 'urgent' : 'normal'},
                    ${JSON.stringify(body)}::jsonb, ${`${TYPE_SCHEDULE_CHANGED}:${eventId}`}, now(), coalesce(${until}::timestamptz, now()))
            on conflict (recipient_user_id, dedupe_key) do update set dedupe_key = excluded.dedupe_key
            returning id, send_after > now() as deferred`)
        ).rows[0];
        // Tin hoãn do giờ yên lặng: không gửi lúc này, job `notify.deferred-push` gửi khi tới `send_after`.
        if (row && !row.deferred)
          out.push({
            notificationId: row.id,
            userId: r.user_id,
            type: TYPE_SCHEDULE_CHANGED,
            urgent,
          });
      }
      return out;
    });
    let failed = 0;
    for (const p of pending) {
      try {
        if (!(await this.delivery.deliver(p))) failed++;
      } catch (e) {
        failed++;
        this.log.error(
          `gửi thông báo ${p.notificationId} lỗi: ${e instanceof Error ? e.name : 'lỗi'}`,
        );
      }
    }
    if (failed) throw new PushDeliveryError(`${failed} lần gửi push lỗi tạm`);
  }
}
