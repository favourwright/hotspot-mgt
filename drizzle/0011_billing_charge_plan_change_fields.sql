ALTER TABLE "app"."billing_charges" ALTER COLUMN "tenant_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."billing_charges" ADD COLUMN "from_plan_id" text;--> statement-breakpoint
ALTER TABLE "app"."billing_charges" ADD COLUMN "quoted_paid_through" timestamp with time zone;