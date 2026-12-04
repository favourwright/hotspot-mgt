ALTER TABLE "app"."routers" ADD COLUMN "clock_offset_minutes" integer;--> statement-breakpoint
ALTER TABLE "app"."routers" ADD COLUMN "clock_skew_seconds" integer;--> statement-breakpoint
ALTER TABLE "app"."routers" ADD COLUMN "clock_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."routers" ADD COLUMN "clock_problem_since" timestamp with time zone;