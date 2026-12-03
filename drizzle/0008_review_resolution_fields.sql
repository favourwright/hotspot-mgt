ALTER TABLE "app"."payment_reviews" ADD COLUMN "purpose" text DEFAULT 'voucher' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."payment_reviews" ADD COLUMN "billing_kind" text;--> statement-breakpoint
ALTER TABLE "app"."payment_reviews" ADD COLUMN "addon_key" text;--> statement-breakpoint
ALTER TABLE "app"."payment_reviews" ADD COLUMN "credits" integer;--> statement-breakpoint
ALTER TABLE "app"."payment_reviews" ADD COLUMN "resolution_note" text;--> statement-breakpoint
ALTER TABLE "app"."payment_reviews" ADD COLUMN "resolved_by" text;--> statement-breakpoint
ALTER TABLE "app"."payment_reviews" ADD COLUMN "voucher_id" text;--> statement-breakpoint
ALTER TABLE "app"."reconcile_skips" ADD COLUMN "note" text;--> statement-breakpoint
ALTER TABLE "app"."reconcile_skips" ADD COLUMN "created_by" text;