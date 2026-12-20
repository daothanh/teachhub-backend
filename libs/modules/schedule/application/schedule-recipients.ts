import { sql } from 'drizzle-orm';
import type { Tx } from '@teachhub/db';

/**
 * Người nhận thông báo đổi lịch của một lớp: phụ huynh có tài khoản (`guardians.user_id`) của học viên đang học lớp.
 * Dùng chung cho `impact.parentsToNotify` (J04) và consumer `schedule_changed` / `schedule_rules_changed`, để số báo trước
 * đúng bằng số người nhận thật. Một phụ huynh có nhiều con trong lớp chỉ tính một lần.
 * shortcut: `membership_id` chỉ đọc được trong worker (RLS của `memberships` chỉ cho xem của chính mình), nên API đếm theo
 * `guardians.user_id`; khớp vì nhận lời mời luôn tạo vai trò parent cùng lúc gắn `user_id` (redeem_invite). Nếu sau này có
 * chuyện khóa vai trò parent, consumer bỏ qua người đó và số báo trước sẽ dư; khi đó cần hàm security definer để đếm.
 */
export async function scheduleRecipients(
  tx: Tx,
  tenantId: string,
  classId: string,
): Promise<{ user_id: string; membership_id: string | null }[]> {
  return (
    await tx.execute<{ user_id: string; membership_id: string | null }>(sql`
      select g.user_id, min(m.id::text)::uuid as membership_id
      from enrollments e
      join students st on st.tenant_id = e.tenant_id and st.id = e.student_id and st.status <> 'left'
      join guardians g on g.tenant_id = e.tenant_id and g.student_id = e.student_id
        and g.deleted_at is null and g.user_id is not null
      left join memberships m on m.user_id = g.user_id and m.role = 'parent' and m.status = 'active'
        and (m.tenant_id is null or m.tenant_id = g.tenant_id)
        and (m.student_id is null or m.student_id = g.student_id)
      where e.tenant_id = ${tenantId} and e.class_id = ${classId} and e.left_on is null
      group by g.user_id`)
  ).rows;
}
