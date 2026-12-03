ALTER TABLE "app"."fee_waivers" ADD COLUMN "ending_notified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."fee_waivers" ADD COLUMN "due_notified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."tenants" ADD COLUMN "plan_period_ending_notified_for" bigint;--> statement-breakpoint
ALTER TABLE "app"."tenants" ADD COLUMN "plan_period_due_notified_for" bigint;