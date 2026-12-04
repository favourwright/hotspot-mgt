ALTER TABLE "app"."routers" ADD COLUMN "attention_count" integer;--> statement-breakpoint
ALTER TABLE "app"."routers" ADD COLUMN "attention_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."routers" ADD COLUMN "attention_alerted_at" timestamp with time zone;