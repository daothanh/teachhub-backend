ALTER TABLE "classes" ADD COLUMN "reminder_minutes" integer DEFAULT 60;--> statement-breakpoint
ALTER TABLE "classes" ADD COLUMN "weekly_digest" boolean DEFAULT true NOT NULL;--> statement-breakpoint
CREATE INDEX "sessions_planned_starts_idx" ON "sessions" USING btree ("starts_at") WHERE "sessions"."status" = 'planned';--> statement-breakpoint
ALTER TABLE "classes" ADD CONSTRAINT "classes_reminder_minutes_check" CHECK ("classes"."reminder_minutes" is null or "classes"."reminder_minutes" in (15, 30, 60, 120));