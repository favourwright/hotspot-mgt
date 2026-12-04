ALTER TABLE "app"."webhook_endpoints" ADD COLUMN "disabled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."webhook_endpoints" ADD COLUMN "created_by" text;--> statement-breakpoint
ALTER TABLE "app"."webhook_endpoints" ADD COLUMN "updated_at" timestamp with time zone;