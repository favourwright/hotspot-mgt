ALTER TABLE "app"."credit_ledger" ADD COLUMN "meter" text NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."credit_ledger" ADD COLUMN "by" jsonb;--> statement-breakpoint
ALTER TABLE "app"."credit_ledger" ADD COLUMN "source" jsonb;