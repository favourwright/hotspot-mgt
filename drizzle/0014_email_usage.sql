CREATE TABLE "app"."email_usage" (
	"day" text PRIMARY KEY NOT NULL,
	"sent" integer DEFAULT 0 NOT NULL,
	"dropped" integer DEFAULT 0 NOT NULL,
	"failed" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "app"."email_config" ADD COLUMN "daily_send_limit" integer;--> statement-breakpoint
ALTER TABLE "app"."email_usage" ENABLE ROW LEVEL SECURITY;