ALTER TABLE "app"."users" ADD COLUMN "signup_tenant_id" text;--> statement-breakpoint
ALTER TABLE "app"."users" ADD COLUMN "signup_location_id" text;--> statement-breakpoint
ALTER TABLE "app"."users" ADD COLUMN "signup_channel" text;--> statement-breakpoint
ALTER TABLE "app"."users" ADD CONSTRAINT "users_signup_tenant_id_tenants_id_fk" FOREIGN KEY ("signup_tenant_id") REFERENCES "app"."tenants"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."users" ADD CONSTRAINT "users_signup_location_id_locations_id_fk" FOREIGN KEY ("signup_location_id") REFERENCES "app"."locations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "users_signup_tenant_id_index" ON "app"."users" USING btree ("signup_tenant_id");