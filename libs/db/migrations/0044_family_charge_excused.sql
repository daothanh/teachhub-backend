-- Issue #233 (US-3.4 AC4): phụ huynh biết buổi vắng có phép của con có bị tính tiền không, theo từng lớp.
-- Hàm mới bọc family_students() (giữ nguyên đường truy cập linked_student_ids()); không đổi kiểu trả của
-- family_students() vì policy của files/payment_claims phụ thuộc hàm đó.
-- charge_excused khớp calculator billing: chỉ lớp theo buổi mới bỏ tiền buổi vắng có phép
-- (mức riêng của học viên → quy tắc lớp → mặc định true); lớp tháng/trọn khóa vắng vẫn đóng đủ → true;
-- lớp chưa có học phí → false.
create or replace function app_private.family_students_fees()
returns table (student_id uuid, full_name text, class_id uuid, class_name text, teacher_name text, charge_excused boolean)
language sql stable security definer set search_path = '' as $$
  select fs.student_id, fs.full_name, fs.class_id, fs.class_name, fs.teacher_name,
         case
           when c.fee_type is null then false
           when c.fee_type <> 'per_session' then true
           else coalesce(
             case when jsonb_typeof(e.fee_override -> 'chargeExcused') = 'boolean'
                  then (e.fee_override ->> 'chargeExcused')::boolean end,
             case when jsonb_typeof(c.fee_rules -> 'chargeExcused') = 'boolean'
                  then (c.fee_rules ->> 'chargeExcused')::boolean end,
             true)
         end
    from app_private.family_students() fs
    left join public.classes c on c.id = fs.class_id
    left join public.enrollments e on e.class_id = fs.class_id and e.student_id = fs.student_id and e.left_on is null
   order by fs.full_name, fs.student_id, fs.class_name, fs.class_id;
$$;
--> statement-breakpoint
-- Như các hàm family khác: báo cáo/BI và worker không được gọi.
revoke execute on function app_private.family_students_fees() from teachhub_worker, teachhub_readonly, public;
