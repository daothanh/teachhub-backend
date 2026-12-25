-- "Nhắc ngay" (T11): RLS của `manual_reminders` (bảng tạo ở 0045) và hàm đếm người nhận. Viết tay theo ADR-TH-BE-001 §2.
-- RLS + FORCE; nhân sự tenant đọc, chỉ chủ tenant ghi (khớp controller `tenant_owner`). Chỉ thêm: không có policy sửa, không xóa.
alter table manual_reminders enable row level security;
--> statement-breakpoint
alter table manual_reminders force row level security;
--> statement-breakpoint
create policy manual_reminders_staff_read on manual_reminders for select to teachhub_app
  using (tenant_id in (select app_private.staff_tenant_ids()));
--> statement-breakpoint
create policy manual_reminders_owner_insert on manual_reminders for insert to teachhub_app
  with check (tenant_id in (select app_private.owner_tenant_ids()));
--> statement-breakpoint
revoke update, delete, truncate on manual_reminders from teachhub_app, teachhub_worker, teachhub_readonly;
--> statement-breakpoint
-- Số phụ huynh sẽ nhận nhắc nợ của một học viên (cùng điều kiện với `PaymentReminderNotifier`: người giám hộ còn hiệu lực, có
-- tài khoản và vai trò `parent` đang hoạt động) và số người có email. Giáo viên không đọc được `users`/`memberships` của phụ
-- huynh nên đi qua security definer; chỉ đếm (không lộ id/email) và chỉ cho học viên thuộc tenant mà người gọi là chủ.
create or replace function app_private.payment_reminder_recipients(p_student_id uuid)
returns table (recipients int, with_email int)
language sql stable security definer set search_path = '' as $$
  select count(*)::int, (count(*) filter (where r.email is not null))::int
    from (
      select g.user_id, min(coalesce(g.email, u.email)) as email
        from public.guardians g
        join public.users u on u.id = g.user_id
       where g.student_id = p_student_id
         and g.tenant_id in (select app_private.owner_tenant_ids())
         and g.deleted_at is null and g.user_id is not null
         and exists (select 1 from public.memberships m
                      where m.user_id = g.user_id and m.role = 'parent' and m.status = 'active'
                        and (m.student_id is null or m.student_id = g.student_id))
       group by g.user_id
    ) r;
$$;
