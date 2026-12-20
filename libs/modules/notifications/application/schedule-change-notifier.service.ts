import { Injectable, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { uuidv7 } from '@teachhub/core';
import { TxService, type Tx } from '@teachhub/db';
import { formatInZone, scheduleRecipients } from '@teachhub/modules/schedule';
import {
  AbsenceNotifier,
  type Pending,
  PushDeliveryError,
} from './absence-notifier.service.js';
import { quietUntilFor } from './delivery-plan.js';
import { isEnabled } from '../domain/notification-settings.js';
import {
  isScheduleUrgent,
  sessionChangeBody,
} from '../domain/schedule-change.js';

export const TYPE_SCHEDULE_CHANGED = 'schedule_changed';
export const TYPE_SCHEDULE_RULES_CHANGED = 'schedule_rules_changed';

const iso = z.iso.datetime({ offset: true });

export const scheduleChangedJobSchema = z.object({
  eventId: z.uuid(),
  tenantId: z.uuid(),
  payload: z.object({
    change: z.enum(['rescheduled', 'cancelled', 'makeup']),
    sessionId: z.uuid(),
    classId: z.uuid(),
    previousStartsAt: iso.nullable(),
    startsAt: iso,
    reason: z.string().nullable(),
  }),
});

export const scheduleRulesChangedJobSchema = z.object({
  eventId: z.uuid(),
  tenantId: z.uuid(),
  payload: z.object({
    classId: z.uuid(),
    firstAffectedOn: z.iso.date(),
    firstAffectedAt: iso,
    sessionsChanged: z.int().min(0),
    sessionsRemoved: z.int().min(0),
    sessionsAdded: z.int().min(0),
  }),
});

/**
 * Thông báo đổi lịch cho phụ huynh (US-2.2): `schedule_changed` (dời, hủy, buổi bù một buổi) và `schedule_rules_changed`
 * (đổi lịch lặp, MỘT thông báo gộp mỗi phụ huynh mỗi lần đổi). Người nhận = `scheduleRecipients` (cùng truy vấn với
 * `impact.parentsToNotify`). Lớp tắt `notificationSettings.schedule` hoặc đã lưu trữ → không tạo gì.
 * Buổi bị đổi bắt đầu trong 24 giờ tới → khẩn, gửi ngay; còn lại theo giờ yên lặng (`send_after`, job `notify.deferred-push`).
 * Idempotent theo `eventId`: khóa `(recipient, dedupe_key)` cho thông báo và `(notification, channel)` cho push.
 */
@Injectable()
export class ScheduleChangeNotifier {
  private readonly log = new Logger(ScheduleChangeNotifier.name);

  constructor(
    private readonly tx: TxService,
    private readonly delivery: AbsenceNotifier,
  ) {}

  async handleSession(job: unknown): Promise<void> {
    const { eventId, tenantId, payload } = scheduleChangedJobSchema.parse(job);
    await this.send(() =>
      this.tx.run({ userId: null }, (tx) =>
        this.create(
          tx,
          tenantId,
          payload.classId,
          TYPE_SCHEDULE_CHANGED,
          eventId,
          [payload.startsAt, payload.previousStartsAt],
          (className, tz) =>
            sessionChangeBody(payload, className, (t) =>
              formatInZone(new Date(t), tz),
            ),
        ),
      ),
    );
  }

  async handleRules(job: unknown): Promise<void> {
    const { eventId, tenantId, payload } =
      scheduleRulesChangedJobSchema.parse(job);
    await this.send(() =>
      this.tx.run({ userId: null }, (tx) =>
        this.create(
          tx,
          tenantId,
          payload.classId,
          TYPE_SCHEDULE_RULES_CHANGED,
          eventId,
          [payload.firstAffectedAt],
          (className) => ({
            classId: payload.classId,
            className,
            firstAffectedOn: payload.firstAffectedOn,
            sessionsChanged: payload.sessionsChanged,
            sessionsRemoved: payload.sessionsRemoved,
            sessionsAdded: payload.sessionsAdded,
          }),
        ),
      ),
    );
  }

  private async create(
    tx: Tx,
    tenantId: string,
    classId: string,
    type: string,
    eventId: string,
    times: (string | null)[],
    body: (className: string, tz: string) => object,
  ): Promise<Pending[]> {
    const ctx = (
      await tx.execute<{
        name: string;
        status: string;
        settings: unknown;
        tz: string;
      }>(sql`select c.name, c.status, c.notification_settings as settings, t.timezone as tz
        from classes c join tenants t on t.id = c.tenant_id
        where c.tenant_id = ${tenantId} and c.id = ${classId}`)
    ).rows[0];
    if (!ctx || ctx.status === 'archived') return [];
    // US-6.2: lớp tắt thông báo lịch thì không tạo dòng, không push, không xếp hàng gửi sau.
    if (!isEnabled(ctx.settings, type)) return [];
    const urgent = isScheduleUrgent(times);
    const until = urgent ? null : await quietUntilFor(tx, tenantId);
    const json = JSON.stringify(body(ctx.name, ctx.tz));
    const out: Pending[] = [];
    for (const r of await scheduleRecipients(tx, tenantId, classId)) {
      if (!r.membership_id) {
        this.log.warn(
          `phụ huynh chưa có vai trò parent, bỏ qua (event ${eventId})`,
        );
        continue;
      }
      const row = (
        await tx.execute<{ id: string; deferred: boolean }>(sql`
          insert into notifications (id, tenant_id, recipient_user_id, membership_id, type, urgency, payload, dedupe_key, event_at, send_after)
          values (${uuidv7()}, ${tenantId}, ${r.user_id}, ${r.membership_id}, ${type}, ${urgent ? 'urgent' : 'normal'},
                  ${json}::jsonb, ${`${type}:${eventId}`}, now(), coalesce(${until}::timestamptz, now()))
          on conflict (recipient_user_id, dedupe_key) do update set dedupe_key = excluded.dedupe_key
          returning id, send_after > now() as deferred`)
      ).rows[0];
      // Tin hoãn do giờ yên lặng: job `notify.deferred-push` gửi khi tới `send_after`.
      if (row && !row.deferred)
        out.push({ notificationId: row.id, userId: r.user_id, type, urgent });
    }
    return out;
  }

  private async send(create: () => Promise<Pending[]>): Promise<void> {
    let failed = 0;
    for (const p of await create()) {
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
