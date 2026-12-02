import { Injectable, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { uuidv7 } from '@teachhub/core';
import { TxService } from '@teachhub/db';
import { JobRuns } from '@teachhub/infra';
import { AbsenceNotifier, type Pending } from './absence-notifier.service.js';
import { quietUntilFor } from './delivery-plan.js';

export const JOB_DIGEST_WEEKLY = 'digest.weekly';
export const TYPE_WEEKLY_DIGEST = 'weekly_digest';

type StudentWeek = {
  tenant_id: string;
  student_id: string;
  full_name: string;
  week_start: string;
  week_end: string;
  total: number;
  present: number;
  debt: string;
};

/**
 * `digest.weekly` (US-6.4, Spec §6.7): 19:00 Chủ nhật, mỗi phụ huynh đã có tài khoản nhận một bản tin cho mỗi con học ở lớp
 * bật `weekly_digest`: số buổi có mặt (có mặt hoặc muộn) trên tổng buổi đã diễn ra trong tuần (thứ Hai tới lúc chạy, giờ
 * tenant, bỏ buổi hủy và buổi ngoài thời gian ghi danh) và công nợ hiện tại (hóa đơn đã phát hành còn nợ, như nhắc nợ).
 * Con không có buổi nào trong tuần thì không gửi (AC3). Số liệu chốt lúc tạo và lưu trong payload (AC4).
 * Idempotent theo `(recipient, dedupe_key)` = học viên + ngày đầu tuần. Giờ yên lặng: hoãn như tin thường, job
 * `notify.deferred-push` gửi khi hết khung.
 * shortcut: chưa có bài tập, điểm, nhận xét (chưa có module); thêm vào payload khi các module đó có dữ liệu. Chưa có bản tin tháng.
 */
@Injectable()
export class WeeklyDigestJob {
  private readonly log = new Logger(WeeklyDigestJob.name);

  constructor(
    private readonly tx: TxService,
    private readonly runs: JobRuns,
    private readonly delivery: AbsenceNotifier,
  ) {}

  run(now = new Date()): Promise<number> {
    return this.runs.track(JOB_DIGEST_WEEKLY, async () => {
      const weeks = await this.tx.run(
        { userId: null },
        async (tx) =>
          (
            await tx.execute<StudentWeek>(sql`
            select st.tenant_id, st.id as student_id, st.full_name,
              w.week_start::text, w.week_end::text,
              count(distinct s.id)::int as total,
              count(distinct s.id) filter (where a.status in ('present', 'late'))::int as present,
              (select coalesce(sum(i.total_amount - i.paid_amount - i.carried_amount), 0)::text from invoices i
                where i.tenant_id = st.tenant_id and i.student_id = st.id and i.status in ('issued', 'partially_paid')
                  and i.total_amount - i.paid_amount - i.carried_amount > 0) as debt
            from students st
            join tenants tn on tn.id = st.tenant_id
            cross join lateral (
              select date_trunc('week', ${now}::timestamptz at time zone tn.timezone)::date as week_start,
                     (${now}::timestamptz at time zone tn.timezone)::date as week_end) w
            join enrollments e on e.tenant_id = st.tenant_id and e.student_id = st.id
            join classes c on c.tenant_id = e.tenant_id and c.id = e.class_id and c.weekly_digest and c.status = 'active'
            join sessions s on s.tenant_id = c.tenant_id and s.class_id = c.id and s.status <> 'cancelled'
              and s.session_date between w.week_start and w.week_end and s.starts_at <= ${now}
              and s.session_date >= e.joined_on and (e.left_on is null or s.session_date <= e.left_on)
            left join attendance a on a.tenant_id = s.tenant_id and a.session_id = s.id and a.student_id = st.id
            where st.status <> 'left'
            group by st.tenant_id, st.id, st.full_name, w.week_start, w.week_end`)
          ).rows,
      );
      const pending: Pending[] = [];
      for (const w of weeks) {
        const pend = await this.tx.run({ userId: null }, async (tx) => {
          const guardians = (
            await tx.execute<{
              user_id: string;
              membership_id: string | null;
            }>(sql`
              select g.user_id, min(m.id::text)::uuid as membership_id
              from guardians g
              left join memberships m on m.user_id = g.user_id and m.role = 'parent' and m.status = 'active'
                and (m.student_id is null or m.student_id = g.student_id)
              where g.tenant_id = ${w.tenant_id} and g.student_id = ${w.student_id}
                and g.deleted_at is null and g.user_id is not null
              group by g.user_id`)
          ).rows;
          const body = {
            studentId: w.student_id,
            studentName: w.full_name,
            weekStart: w.week_start,
            weekEnd: w.week_end,
            sessionsTotal: w.total,
            sessionsPresent: w.present,
            debtAmount: Number(w.debt),
          };
          const until = await quietUntilFor(tx, w.tenant_id, now);
          const out: Pending[] = [];
          for (const g of guardians) {
            if (!g.membership_id) continue;
            const row = (
              await tx.execute<{ id: string; deferred: boolean }>(sql`
                insert into notifications (id, tenant_id, recipient_user_id, membership_id, type, urgency, payload, dedupe_key, event_at, send_after)
                values (${uuidv7()}, ${w.tenant_id}, ${g.user_id}, ${g.membership_id}, ${TYPE_WEEKLY_DIGEST}, 'normal',
                        ${JSON.stringify(body)}::jsonb, ${`${TYPE_WEEKLY_DIGEST}:${w.student_id}:${w.week_start}`}, ${now},
                        coalesce(${until}::timestamptz, now()))
                on conflict (recipient_user_id, dedupe_key) do update set dedupe_key = excluded.dedupe_key
                returning id, send_after > now() as deferred`)
            ).rows[0];
            // Tin hoãn do giờ yên lặng: `notify.deferred-push` gửi khi tới `send_after`.
            if (row && !row.deferred)
              out.push({
                notificationId: row.id,
                userId: g.user_id,
                type: TYPE_WEEKLY_DIGEST,
                urgent: false,
              });
          }
          return out;
        });
        pending.push(...pend);
      }
      // `deliver` idempotent theo (thông báo, kênh): chạy lại sau lỗi tạm chỉ gửi phần chưa `sent`.
      let failed = 0;
      for (const p of pending) {
        try {
          if (!(await this.delivery.deliver(p))) failed++;
        } catch (e) {
          failed++;
          this.log.error(
            `gửi bản tin ${p.notificationId} lỗi: ${e instanceof Error ? e.name : 'lỗi'}`,
          );
        }
      }
      if (failed) this.log.warn(`${failed} bản tin gửi lỗi tạm`);
      return pending.length;
    });
  }
}
