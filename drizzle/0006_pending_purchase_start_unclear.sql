ALTER TABLE "app"."pending_purchases" ADD COLUMN "start_unclear_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."pending_purchases" ADD COLUMN "start_unclear_code" text;