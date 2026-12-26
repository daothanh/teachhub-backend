-- Lời mời phụ huynh không được sống lâu hơn không gian đã mời. Chặn kép: (1) delete_account thu hồi mọi lời mời đang chờ
-- của không gian bị xóa; (2) preview_invite và redeem_invite từ chối không gian đã xóa, kể cả xóa trước bản này.
-- Chữ ký, quyền (create or replace giữ ACL), security definer và search_path không đổi nên api bản cũ vẫn chạy.

-- (1) Bản 0024 + thu hồi invites.
create or replace function app_private.delete_account(p_check_only boolean default false) returns text
language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := nullif(current_setting('app.user_id', true), '')::uuid;
  mine uuid[];
  sole uuid[];
begin
  if uid is null then
    raise exception 'delete_account: thiếu app.user_id' using errcode = '42501';
  end if;
  perform 1 from public.users where id = uid and deleted_at is null for update;
  if not found then
    raise exception 'delete_account: tài khoản không còn' using errcode = '42501';
  end if;

  select coalesce(array_agg(distinct m.tenant_id), '{}') into mine
    from public.memberships m
   where m.user_id = uid and m.status = 'active'
     and m.role in ('tenant_owner', 'teacher', 'accountant', 'branch_manager');
  perform 1 from public.tenants where id = any(mine) order by id for update;

  select coalesce(array_agg(t), '{}') into sole from unnest(mine) t
   where not exists (
     select 1 from public.memberships o
      where o.tenant_id = t and o.user_id <> uid and o.status = 'active'
        and o.role in ('tenant_owner', 'teacher', 'accountant', 'branch_manager'));

  if exists (
    select 1 from public.memberships m
     where m.user_id = uid and m.status = 'active' and m.role = 'tenant_owner'
       and m.tenant_id = any(mine) and not (m.tenant_id = any(sole))) then
    return 'OWNER_HAS_STAFF';
  end if;
  if exists (select 1 from public.classes c where c.tenant_id = any(sole) and c.status = 'active') then
    return 'TENANT_HAS_ACTIVE_CLASSES';
  end if;
  if p_check_only then
    return null;
  end if;

  update public.students
     set full_name = 'Học viên đã xóa #' || right(id::text, 4),
         dob = null, school = null, school_class = null, note = null
   where tenant_id = any(sole);
  update public.guardians
     set full_name = 'Phụ huynh đã xóa', phone = null, email = null, user_id = null
   where tenant_id = any(sole);
  -- Sau guardians: cùng thứ tự khóa với redeem_invite và InvitesService.issue.
  update public.invites set status = 'revoked', revoked_at = now()
   where tenant_id = any(sole) and status = 'pending';
  update public.tenants set name = 'Không gian đã xóa', deleted_at = now() where id = any(sole);
  -- Số tài khoản nhận tiền là dữ liệu nhạy cảm: xóa. `invoices.payout` (snapshot) GIỮ có chủ đích vì hóa đơn là chứng từ tài chính.
  delete from public.payout_accounts where tenant_id = any(sole);

  update public.guardians set user_id = null where user_id = uid;
  delete from public.notifications where recipient_user_id = uid;
  delete from public.devices where user_id = uid;
  delete from public.refresh_tokens where user_id = uid;
  delete from public.auth_identities where user_id = uid;
  delete from public.center_waitlist where user_id = uid;
  delete from public.memberships where user_id = uid;
  update public.users
     set email = null, display_name = null, avatar_file_id = null, last_membership_id = null,
         memberships_version = memberships_version + 1, deleted_at = now()
   where id = uid;
  return null;
end;
$$;
--> statement-breakpoint

-- (2) Bản 0025 + kiểm tenants.deleted_at.
create or replace function app_private.preview_invite(p_token_hash text)
returns table (teacher_name text, student_given_name text, expires_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select coalesce(o.display_name, t.name),
         regexp_replace(btrim(s.full_name), '^.*\s', ''),
         i.expires_at
    from public.invites i
    join public.students s on s.tenant_id = i.tenant_id and s.id = i.student_id
    join public.tenants t on t.id = i.tenant_id and t.deleted_at is null
    join public.guardians g on g.id = i.guardian_id and g.deleted_at is null and g.user_id is null
    left join lateral (
      select u.display_name
        from public.memberships m join public.users u on u.id = m.user_id
       where m.tenant_id = i.tenant_id and m.role = 'tenant_owner' and m.status = 'active'
       order by m.created_at limit 1
    ) o on true
   where i.token_hash = p_token_hash and i.status = 'pending' and i.expires_at > now();
$$;
--> statement-breakpoint

-- (2) Bản 0035 + kiểm tenants.deleted_at.
create or replace function app_private.redeem_invite(p_by_code boolean, p_hash text, p_membership_id uuid)
returns table (membership_id uuid, student_id uuid, student_name text, invite_id uuid)
language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := nullif(current_setting('app.user_id', true), '')::uuid;
  inv record;
  m_id uuid;
  m_status text;
  g_id uuid;
begin
  if uid is null then
    raise exception 'redeem_invite: thiếu app.user_id' using errcode = '42501';
  end if;
  perform 1 from public.users u where u.id = uid and u.deleted_at is null for no key update;
  if not found then
    raise exception 'redeem_invite: tài khoản không còn' using errcode = '42501';
  end if;
  -- Tuần tự hóa các lần nhận song song của cùng user: tránh hai lần cùng tạo membership Phụ huynh (unique → 500).
  perform pg_advisory_xact_lock(hashtextextended('redeem_invite:' || uid::text, 0));

  -- shortcut: membership Phụ huynh đã `revoked` thì không khôi phục (bảng chưa phân biệt bị gỡ hay tự gỡ); trả 0 dòng
  -- → 410 đồng nhất. Chờ Owner chốt có cho tự gỡ rồi nhận lại không. Kiểm TRƯỚC khi dùng lời mời để không đốt nó.
  select m.id, m.status into m_id, m_status from public.memberships m
   where m.user_id = uid and m.role = 'parent' and m.tenant_id is null and m.student_id is null;
  if m_id is not null and m_status <> 'active' then
    return;
  end if;

  -- Thứ tự khóa giống InvitesService.issue: phụ huynh (FOR NO KEY UPDATE) trước, lời mời sau, tránh deadlock.
  select i.guardian_id into g_id from public.invites i
   where case when p_by_code then i.short_code_hash = p_hash else i.token_hash = p_hash end
     and i.kind = 'parent' and i.status = 'pending';
  if g_id is null then
    return;
  end if;
  perform 1 from public.guardians g where g.id = g_id for no key update;

  update public.invites i
     set status = 'used', used_at = now(), used_by = uid,
         accepted_by_name = (select coalesce(u.display_name, 'Phụ huynh')
                               from public.users u where u.id = uid)
   where case when p_by_code then i.short_code_hash = p_hash and i.short_code_expires_at > now()
              else i.token_hash = p_hash end
     and i.kind = 'parent' and i.status = 'pending' and i.expires_at > now()
     and exists (select 1 from public.guardians g
                  where g.id = i.guardian_id and g.deleted_at is null and g.user_id is null)
     and exists (select 1 from public.tenants t where t.id = i.tenant_id and t.deleted_at is null)
  returning i.id, i.tenant_id, i.student_id, i.guardian_id into inv;
  if not found then
    return;
  end if;

  update public.guardians set user_id = uid where id = inv.guardian_id;

  if m_id is null then
    insert into public.memberships (id, user_id, role) values (p_membership_id, uid, 'parent') returning id into m_id;
  end if;
  update public.users set memberships_version = memberships_version + 1 where id = uid;

  perform app_private.audit_insert(
    inv.tenant_id, 'invite', inv.id, 'update',
    jsonb_build_object('status', 'pending'),
    jsonb_build_object('status', 'used', 'guardian_id', inv.guardian_id, 'by_code', p_by_code)
  );
  return query
    select m_id, inv.student_id, s.full_name, inv.id
      from public.students s where s.tenant_id = inv.tenant_id and s.id = inv.student_id;
end;
$$;
