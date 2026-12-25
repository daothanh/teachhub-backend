CREATE TABLE "manual_reminders" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"invoice_id" uuid NOT NULL,
	"offset_days" integer NOT NULL,
	"sent_at" timestamp with time zone NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "manual_reminders" ADD CONSTRAINT "manual_reminders_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manual_reminders" ADD CONSTRAINT "manual_reminders_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manual_reminders" ADD CONSTRAINT "manual_reminders_tenant_invoice_fk" FOREIGN KEY ("tenant_id","invoice_id") REFERENCES "public"."invoices"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "manual_reminders_tenant_invoice_idx" ON "manual_reminders" USING btree ("tenant_id","invoice_id","sent_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "manual_reminders_created_by_idx" ON "manual_reminders" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "payment_claims_tenant_created_idx" ON "payment_claims" USING btree ("tenant_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
-- "Nhắc ngay" (T11): lời nhắc học phí giáo viên gửi thủ công. Bảng mới, không đổi bảng cũ (bản api trước không đọc bảng này).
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
