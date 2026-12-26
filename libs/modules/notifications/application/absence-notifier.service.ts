import { Injectable, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { uuidv7 } from '@teachhub/core';
import { TxService, type Tx } from '@teachhub/db';
import { PushSender, maskToken, pushCopyFor } from '@teachhub/infra';
import {
  isAbsenceRetracted,
  isNewAbsence,
  type AttendanceRecordedPayload,
} from '@teachhub/modules/attendance';
import { formatInZone } from '@teachhub/modules/schedule';
import { isEnabled } from '../domain/notification-settings.js';

export const TYPE_ABSENT = 'student_absent';
export const TYPE_ABSENT_CORRECTION = 'student_absent_correction';
/** Đính chính chỉ gửi khi cô sửa lại trong chừng này phút kể từ lúc báo vắng (US-3.2). */
export const CORRECTION_WINDOW_MS = 10 * 60_000;
/** Dòng `queued` bỏ dở lâu hơn mức này coi như worker trước đã chết, được nhận lại. */
const STALE_CLAIM_MS = 2 * 60_000;
/** `notification_deliveries.error` của push báo vắng bị hủy vì cô đã đính chính: `failed` nhưng không bao giờ được nhận gửi lại. */
const RETRACTED = 'retracted';

export interface OutboxJobData {
  eventId: string;
  tenantId: string;
  payload: AttendanceRecordedPayload;
}

export interface Pending {
  notificationId: string;
  userId: string;
  type: string;
  /** Mặc định khẩn (báo vắng); tin thường (vd. học phí sẵn sàng) đặt `false`. */
  urgent?: boolean;
  /** Push báo vắng tương ứng đang gửi dở: chưa biết có tới không, để lần thử lại của job quyết định. */
  wait?: boolean;
}

type Recipient = {
  user_id: string;
  membership_id: string | null;
  /** Chỉ có ở đính chính: push của tin vắng đã gửi, đang gửi dở, hay chưa gửi (đã hủy). */
  absence_push?: 'sent' | 'queued' | 'none';
};

/** Lỗi tạm thời của FCM: ném để BullMQ thử lại cả job (dòng đã `failed` sẽ được nhận lại, không gửi trùng cái đã `sent`). */
export class PushDeliveryError extends Error {}

/**
 * shortcut: đọc chéo module (attendance, guardians, memberships, sessions) bằng SQL thô trong worker để khỏi kéo cả service của module khác; đổi sang port/reader khi có consumer thứ hai.
 * shortcut: nhiều thiết bị của một người nhận tính `sent` khi MỘT thiết bị nhận được; thiết bị còn lại lỗi tạm không được thử lại riêng.
 *
 * Xử lý sự kiện `attendance_recorded` (S3-BE-06) trong worker: tạo thông báo cho phụ huynh rồi gửi FCM (khay chữ chung + `data` định danh).
 * Idempotent theo `eventId`: khóa `(recipient, dedupe_key)` cho thông báo và `(notification, channel)` cho lần gửi.
 */
@Injectable()
export class AbsenceNotifier {
  private readonly log = new Logger(AbsenceNotifier.name);

  constructor(
    private readonly tx: TxService,
    private readonly push: PushSender,
  ) {}

  /**
   * Gửi theo từng người nhận, lỗi của người này không chặn người khác; gom lại và ném MỘT lần để BullMQ thử lại cả job
   * (người đã `sent` bị bỏ qua nhờ khóa delivery).
   * shortcut: at-least-once. Worker chết giữa lúc FCM đã nhận và lúc ghi `sent` thì sau 2 phút dòng `queued` được nhận
   * lại và có thể gửi trùng một tin; đủ cho báo vắng, đổi sang exactly-once cần khóa phía FCM.
   */
  async handle(job: OutboxJobData): Promise<void> {
    const pending = await this.tx.run({ userId: null }, (tx) =>
      this.createNotifications(tx, job),
    );
    let failed = 0;
    for (const p of pending) {
      try {
        if (p.wait || !(await this.deliver(p))) failed++;
      } catch (e) {
        failed++;
        this.log.error(
          `gửi thông báo ${p.notificationId} lỗi: ${e instanceof Error ? e.name : 'lỗi'}`,
        );
      }
    }
    if (failed) throw new PushDeliveryError(`${failed} lần gửi push lỗi tạm`);
  }

  private async createNotifications(
    tx: Tx,
    { eventId, tenantId, payload }: OutboxJobData,
  ): Promise<Pending[]> {
    const interesting = payload.changes.filter(
      (c) =>
        isNewAbsence(c.previousStatus, c.status) ||
        isAbsenceRetracted(c.previousStatus, c.status),
    );
    if (!interesting.length) return [];

    const ctx = (
      await tx.execute<{
        class_id: string;
        class_name: string;
        starts_at: Date;
        tz: string;
        settings: unknown;
      }>(sql`select s.class_id, c.name as class_name, c.notification_settings as settings, s.starts_at, t.timezone as tz
        from sessions s join classes c on c.tenant_id = s.tenant_id and c.id = s.class_id
        join tenants t on t.id = s.tenant_id
        where s.tenant_id = ${tenantId} and s.id = ${payload.sessionId}`)
    ).rows[0];
    if (!ctx) {
      this.log.warn(
        `buổi ${payload.sessionId} không còn, bỏ qua sự kiện ${eventId}`,
      );
      return [];
    }
    // US-6.2: lớp tắt báo vắng thì không tạo thông báo (không push, không xếp hàng gửi sau). Cả báo vắng lẫn đính chính.
    if (!isEnabled(ctx.settings, TYPE_ABSENT)) return [];
    // Báo vắng và đính chính của cùng buổi xếp hàng: đính chính luôn thấy tin vắng đã tạo, hoặc báo vắng thấy điểm danh đã sửa.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`absence:${payload.sessionId}`}, 0))`,
    );
    const recordedAt = new Date(payload.recordedAt);
    const out: Pending[] = [];

    for (const c of interesting) {
      const type = isNewAbsence(c.previousStatus, c.status)
        ? TYPE_ABSENT
        : TYPE_ABSENT_CORRECTION;
      const cur = (
        await tx.execute<{ status: string }>(
          sql`select status from attendance where tenant_id = ${tenantId} and id = ${c.attendanceId}`,
        )
      ).rows[0];
      const absentNow = cur?.status === 'unexcused';
      // Sự kiện có thể tới sau bản đính chính (retry, đảo thứ tự): chỉ báo khi dòng điểm danh còn vắng không phép.
      if (type === TYPE_ABSENT && !absentNow) continue;
      const student = (
        await tx.execute<{ full_name: string }>(
          sql`select full_name from students where tenant_id = ${tenantId} and id = ${c.studentId}`,
        )
      ).rows[0];
      if (!student) continue;
      const body = {
        studentId: c.studentId,
        studentName: student.full_name,
        classId: ctx.class_id,
        className: ctx.class_name,
        sessionId: payload.sessionId,
        sessionStartsAt: formatInZone(new Date(ctx.starts_at), ctx.tz),
      };

      const dedupeKey = `${type}:${eventId}:${c.studentId}`;
      // Người nhận đính chính: ai đã có tin vắng trong app của buổi này trong 10 phút trước đó; push theo push của tin vắng.
      const recipients: Recipient[] =
        type === TYPE_ABSENT
          ? (
              await tx.execute<Recipient>(sql`
                select distinct g.user_id, m.id as membership_id
                from guardians g
                left join memberships m on m.user_id = g.user_id and m.role = 'parent' and m.status = 'active'
                  and (m.student_id is null or m.student_id = g.student_id)
                where g.tenant_id = ${tenantId} and g.student_id = ${c.studentId}
                  and g.deleted_at is null and g.user_id is not null`)
            ).rows
          : await this.retract(
              tx,
              tenantId,
              payload.sessionId,
              c.studentId,
              recordedAt,
              dedupeKey,
            );
      // Cô đã chấm vắng lại: chỉ hủy push vắng cũ ở trên, không nói "có mặt" sau tin vắng mới.
      if (type === TYPE_ABSENT_CORRECTION && absentNow) continue;

      for (const r of recipients) {
        if (!r.membership_id) {
          this.log.warn(
            `phụ huynh chưa có vai trò parent, bỏ qua (event ${eventId})`,
          );
          continue;
        }
        const row = (
          await tx.execute<{ id: string }>(sql`
            insert into notifications (id, tenant_id, recipient_user_id, membership_id, type, urgency, payload, dedupe_key, event_at)
            values (${uuidv7()}, ${tenantId}, ${r.user_id}, ${r.membership_id}, ${type}, 'urgent',
                    ${JSON.stringify(body)}::jsonb, ${dedupeKey}, ${recordedAt})
            on conflict (recipient_user_id, dedupe_key) do update set dedupe_key = excluded.dedupe_key
            returning id`)
        ).rows[0];
        if (row && r.absence_push !== 'none')
          out.push({
            notificationId: row.id,
            userId: r.user_id,
            type,
            wait: r.absence_push === 'queued',
          });
      }
    }
    return out;
  }

  /**
   * Hủy push của các tin vắng (buổi, học viên) ghi trước `recordedAt` mà chưa gửi, kể cả tin quá 10 phút; trả người có tin vắng
   * trong 10 phút và còn liên kết sống với học viên. `sent` khi có tin vắng đã tới mà chưa đính chính nào (trừ chính sự kiện này,
   * `dedupeKey`) được push sau đó; còn tin đang gửi dở thì `queued`.
   * shortcut: dòng trước migration 0022 có event_at NULL thì lấy created_at làm dự phòng; bỏ coalesce khi không còn dòng cũ.
   * shortcut: dòng `queued` bỏ dở quá 2 phút coi như chưa gửi; FCM đã nhận mà worker chết trước khi ghi `sent` thì người đó chỉ
   * có đính chính trong app.
   */
  private async retract(
    tx: Tx,
    tenantId: string,
    sessionId: string,
    studentId: string,
    recordedAt: Date,
    dedupeKey: string,
  ): Promise<Recipient[]> {
    const absences = (
      await tx.execute<{
        id: string;
        user_id: string;
        membership_id: string | null;
        recent: boolean;
        corrected: boolean;
      }>(sql`
        select n.id, n.recipient_user_id as user_id, n.membership_id,
               coalesce(n.event_at, n.created_at) >= ${new Date(recordedAt.getTime() - CORRECTION_WINDOW_MS)}
                 and exists (select 1 from guardians g join memberships m on m.user_id = g.user_id
                              where g.tenant_id = n.tenant_id and g.student_id = ${studentId} and g.user_id = n.recipient_user_id
                                and g.deleted_at is null and m.id = n.membership_id and m.status = 'active') as recent,
               exists (select 1 from notifications k
                         join notification_deliveries d on d.notification_id = k.id and d.channel = 'push' and d.status = 'sent'
                        where k.recipient_user_id = n.recipient_user_id and k.tenant_id = n.tenant_id
                          and k.type = ${TYPE_ABSENT_CORRECTION} and k.dedupe_key <> ${dedupeKey}
                          and k.payload->>'sessionId' = ${sessionId} and k.payload->>'studentId' = ${studentId}
                          and k.event_at >= coalesce(n.event_at, n.created_at)) as corrected
          from notifications n
         where n.tenant_id = ${tenantId} and n.type = ${TYPE_ABSENT}
           and n.payload->>'sessionId' = ${sessionId} and n.payload->>'studentId' = ${studentId}
           and (n.event_at is null or n.event_at <= ${recordedAt})
         order by coalesce(n.event_at, n.created_at), n.id`)
    ).rows;
    const out = new Map<string, Recipient>();
    for (const n of absences) {
      const cancelled = await tx.execute(sql`
        insert into notification_deliveries (id, notification_id, channel, status, error)
        values (${uuidv7()}, ${n.id}, 'push', 'failed', ${RETRACTED})
        on conflict (notification_id, channel) do update set status = 'failed', error = ${RETRACTED}
          where notification_deliveries.status = 'failed'
             or (notification_deliveries.status = 'queued'
                 and notification_deliveries.created_at < now() - ${STALE_CLAIM_MS} * interval '1 millisecond')
        returning id`);
      const push = cancelled.rows.length
        ? 'none'
        : (
            await tx.execute<{ status: 'sent' | 'queued' }>(
              sql`select status from notification_deliveries where notification_id = ${n.id} and channel = 'push'`,
            )
          ).rows[0]!.status;
      if (!n.recent) continue;
      const before = out.get(n.user_id)?.absence_push;
      const state = push === 'sent' && n.corrected ? 'none' : push;
      out.set(n.user_id, {
        user_id: n.user_id,
        membership_id: n.membership_id,
        absence_push:
          before === 'queued' || state === 'queued'
            ? 'queued'
            : before === 'sent'
              ? 'sent'
              : state,
      });
    }
    return [...out.values()];
  }

  /** `true` = xong (đã gửi hoặc không gửi được vĩnh viễn); `false` = lỗi tạm hoặc đang có người khác gửi, cần thử lại. */
  async deliver(p: Pending): Promise<boolean> {
    const claim = await this.tx.run({ userId: null }, async (tx) => {
      const ins = await tx.execute(sql`
        insert into notification_deliveries (id, notification_id, channel)
        values (${uuidv7()}, ${p.notificationId}, 'push') on conflict do nothing returning id`);
      if (ins.rows.length) return 'claimed';
      const re = await tx.execute(sql`
        update notification_deliveries set status = 'queued', error = null, created_at = now()
        where notification_id = ${p.notificationId} and channel = 'push'
          and ((status = 'failed' and error is distinct from ${RETRACTED}) or (status = 'queued' and created_at < now() - ${STALE_CLAIM_MS} * interval '1 millisecond'))
        returning id`);
      if (re.rows.length) return 'claimed';
      const cur = (
        await tx.execute<{ status: string; error: string | null }>(
          sql`select status, error from notification_deliveries where notification_id = ${p.notificationId} and channel = 'push'`,
        )
      ).rows[0];
      return cur?.status === 'sent' || cur?.error === RETRACTED
        ? 'done'
        : 'busy';
    });
    if (claim === 'done') return true;
    // 'busy': lần trước còn dở (dòng queued chưa quá hạn); ném để BullMQ thử lại thay vì coi như xong.
    if (claim === 'busy') return false;

    let status = 'sent';
    let error: string | null = null;
    let transient = false;
    let messageId: string | null = null;
    let invalid: string[] = [];
    try {
      const devices = await this.tx.run({ userId: null }, async (tx) =>
        (
          await tx.execute<{ token: string }>(
            sql`select token from devices where user_id = ${p.userId}`,
          )
        ).rows.map((r) => r.token),
      );
      const copy = pushCopyFor(p.type);
      const results = this.push.enabled
        ? await this.push.send(
            devices.map((token) => ({
              token,
              copy,
              urgent: p.urgent ?? true,
              data: { notificationId: p.notificationId, type: p.type },
            })),
          )
        : [];
      const sent = results.find((r) => r.ok);
      messageId = sent?.ok ? sent.messageId : null;
      invalid = results.flatMap((r, i) => {
        const token = devices[i];
        return !r.ok && r.invalidToken && token ? [token] : [];
      });
      if (!this.push.enabled) {
        status = 'failed';
        error = 'push_disabled';
      } else if (!devices.length) {
        status = 'failed';
        error = 'no_device';
      } else if (!sent) {
        status = 'failed';
        const errs = results.flatMap((r) => (r.ok ? [] : [r]));
        error = errs[0]?.error ?? 'unknown';
        transient = errs.some((r) => !r.invalidToken);
      }
    } catch (e) {
      // Lỗi hạ tầng khi gửi: trả dòng về `failed` để lần thử lại nhận được ngay, rồi báo lỗi tạm.
      status = 'failed';
      error = e instanceof Error ? e.name : 'send_threw';
      transient = true;
    }
    if (invalid.length) {
      this.log.debug(
        `xóa ${invalid.length} token hỏng (${invalid.map(maskToken).join(', ')})`,
      );
    }
    await this.tx.run({ userId: null }, async (tx) => {
      await tx.execute(sql`
        update notification_deliveries set status = ${status}, error = ${error},
          provider_message_id = ${messageId},
          sent_at = ${status === 'sent' ? sql`now()` : null}
        where notification_id = ${p.notificationId} and channel = 'push' and status = 'queued'`);
      for (const token of invalid) {
        await tx.execute(
          sql`delete from devices where token = ${token} and user_id = ${p.userId}`,
        );
      }
    });
    return !transient;
  }
}
