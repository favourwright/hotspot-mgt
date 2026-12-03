CREATE SCHEMA "app";
--> statement-breakpoint
CREATE TABLE "app"."addons" (
	"key" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"pricing_model" text NOT NULL,
	"amount" bigint DEFAULT 0 NOT NULL,
	"billing_interval" text DEFAULT 'monthly' NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."api_keys" (
	"key_id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"name" text NOT NULL,
	"scopes" text[] NOT NULL,
	"environment" text NOT NULL,
	"secret_hash" text NOT NULL,
	"last4" text NOT NULL,
	"created_by" text NOT NULL,
	"revoked_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"request_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."billing_charges" (
	"reference" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"uid" text NOT NULL,
	"email" text NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"gateway" text NOT NULL,
	"plan_id" text,
	"addon_key" text,
	"credits" integer,
	"coupon_code" text,
	"amount_kobo" bigint NOT NULL,
	"price_kobo" bigint NOT NULL,
	"fee_kobo" bigint NOT NULL,
	"period_from" timestamp with time zone,
	"period_to" timestamp with time zone,
	"applied_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."billing_plans" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"billing_model" text NOT NULL,
	"monthly_fee" bigint DEFAULT 0 NOT NULL,
	"platform_fee_percent" double precision DEFAULT 0 NOT NULL,
	"overflow_fee_percent" double precision,
	"transaction_fee_flat" bigint DEFAULT 0 NOT NULL,
	"billing_interval" text DEFAULT 'monthly' NOT NULL,
	"trial_days" integer DEFAULT 0 NOT NULL,
	"fee_bearer" text,
	"internal" boolean DEFAULT false NOT NULL,
	"limits" jsonb DEFAULT '{"maxLocations":null,"maxRouters":null,"maxCustomers":null,"maxGeneratedVouchers":0}'::jsonb NOT NULL,
	"features" jsonb DEFAULT '{"customBranding":false,"prioritySupport":false}'::jsonb NOT NULL,
	"included_addons" text[] DEFAULT '{}'::text[] NOT NULL,
	"feature_list" text[] DEFAULT '{}'::text[] NOT NULL,
	"badge" text,
	"contact_url" text,
	"active" boolean DEFAULT true NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "app"."billing_terms_log" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"terms" jsonb NOT NULL,
	"source" text NOT NULL,
	"by" text NOT NULL,
	"at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."coupons" (
	"code" text PRIMARY KEY NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"discount_type" text DEFAULT 'percent' NOT NULL,
	"discount_value" integer DEFAULT 100 NOT NULL,
	"duration_days" integer NOT NULL,
	"max_redemptions" integer,
	"times_redeemed" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone,
	"active" boolean DEFAULT true NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."credit_ledger" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"delta" integer NOT NULL,
	"kind" text NOT NULL,
	"batch_id" text,
	"note" text,
	"by_email" text,
	"amount_received_kobo" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."credits" (
	"tenant_id" text NOT NULL,
	"meter" text NOT NULL,
	"balance" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "credits_tenant_id_meter_pk" PRIMARY KEY("tenant_id","meter")
);
--> statement-breakpoint
CREATE TABLE "app"."cron_state" (
	"id" text PRIMARY KEY NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"expires_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."customer_links" (
	"tenant_id" text NOT NULL,
	"uid" text NOT NULL,
	"external_id" text NOT NULL,
	"hook_id" text NOT NULL,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_links_tenant_id_uid_pk" PRIMARY KEY("tenant_id","uid")
);
--> statement-breakpoint
CREATE TABLE "app"."customers" (
	"tenant_id" text NOT NULL,
	"uid" text NOT NULL,
	"email" text NOT NULL,
	"total_vouchers" integer DEFAULT 0 NOT NULL,
	"total_spent" bigint DEFAULT 0 NOT NULL,
	"joined_at" timestamp with time zone NOT NULL,
	"last_purchase_at" timestamp with time zone,
	"seat_held" boolean DEFAULT false NOT NULL,
	CONSTRAINT "customers_tenant_id_uid_pk" PRIMARY KEY("tenant_id","uid")
);
--> statement-breakpoint
CREATE TABLE "app"."docs_feedback" (
	"id" text PRIMARY KEY NOT NULL,
	"group" text NOT NULL,
	"title" text NOT NULL,
	"yes" integer DEFAULT 0 NOT NULL,
	"no" integer DEFAULT 0 NOT NULL,
	"last_yes_at" timestamp with time zone,
	"last_no_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."email_config" (
	"id" text PRIMARY KEY NOT NULL,
	"templates" jsonb,
	"alert_recipients" text[],
	"support_email" text,
	"updated_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "app"."entitlements" (
	"tenant_id" text NOT NULL,
	"addon_key" text NOT NULL,
	"source" text DEFAULT 'purchase' NOT NULL,
	"status" text NOT NULL,
	"pricing_model" text NOT NULL,
	"last_payment_ref" text,
	"amount_paid" bigint DEFAULT 0 NOT NULL,
	"granted_at" timestamp with time zone NOT NULL,
	"current_period_end" timestamp with time zone,
	"past_due_since" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "entitlements_tenant_id_addon_key_pk" PRIMARY KEY("tenant_id","addon_key")
);
--> statement-breakpoint
CREATE TABLE "app"."fee_waivers" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"discount_type" text DEFAULT 'percent' NOT NULL,
	"discount_value" integer DEFAULT 100 NOT NULL,
	"discount_kobo" bigint DEFAULT 0 NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone,
	"source" text NOT NULL,
	"coupon_code" text,
	"reason" text DEFAULT '' NOT NULL,
	"granted_by" text,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."fulfilments" (
	"reference" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"tenant_plan_id" text,
	"state" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_until" timestamp with time zone,
	"buyer" jsonb NOT NULL,
	"plan" jsonb NOT NULL,
	"location" jsonb NOT NULL,
	"payment" jsonb NOT NULL,
	"intent" jsonb NOT NULL,
	"router" jsonb,
	"device_ip" text,
	"device_mac" text,
	"auto_login" boolean DEFAULT false NOT NULL,
	"auto_login_wanted" boolean,
	"activated_expires_at" timestamp with time zone,
	"payment_written" boolean DEFAULT false NOT NULL,
	"voucher_written" boolean DEFAULT false NOT NULL,
	"bookkeeping_applied" boolean DEFAULT false NOT NULL,
	"events_emitted" boolean,
	"seat" boolean,
	"overflow_decision" jsonb,
	"overflow_month" text,
	"notified_at" timestamp with time zone,
	"delete_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."generated_codes" (
	"tenant_id" text NOT NULL,
	"router_id" text NOT NULL,
	"username" text NOT NULL,
	"batch_id" text NOT NULL,
	CONSTRAINT "generated_codes_router_id_username_pk" PRIMARY KEY("router_id","username")
);
--> statement-breakpoint
CREATE TABLE "app"."generation_usage" (
	"tenant_id" text NOT NULL,
	"cycle_key" text NOT NULL,
	"cycle_start" timestamp with time zone NOT NULL,
	"cycle_end" timestamp with time zone NOT NULL,
	"used" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "generation_usage_tenant_id_cycle_key_pk" PRIMARY KEY("tenant_id","cycle_key")
);
--> statement-breakpoint
CREATE TABLE "app"."hook_calls" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"hook_id" text NOT NULL,
	"request_id" text NOT NULL,
	"outcome" text NOT NULL,
	"http_status" integer,
	"latency_ms" integer DEFAULT 0 NOT NULL,
	"error" text,
	"reason" text,
	"code" text,
	"uid" text,
	"plan_id" text,
	"location_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delete_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."hook_link_states" (
	"state" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"hook_id" text NOT NULL,
	"uid" text NOT NULL,
	"return_to" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delete_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."hooks" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"name" text NOT NULL,
	"event" text NOT NULL,
	"url" text NOT NULL,
	"link_url" text,
	"walled_garden_sync" jsonb,
	"secret_ciphertext" text NOT NULL,
	"secret_key_version" integer NOT NULL,
	"previous_secret_ciphertext" text,
	"previous_secret_key_version" integer,
	"previous_secret_expires_at" timestamp with time zone,
	"timeout_ms" integer NOT NULL,
	"fail_strategy" text NOT NULL,
	"plan_ids" text[],
	"location_ids" text[],
	"active" boolean NOT NULL,
	"breaker_alerted_at" timestamp with time zone,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "app"."locations" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"name" text NOT NULL,
	"router_id" text NOT NULL,
	"active" boolean NOT NULL,
	"portal_installed_at" timestamp with time zone,
	"portal_html_directory" text,
	"portal_brand_synced" text,
	"portal_previous_profiles" jsonb,
	"portal_previous_html_directory" text,
	"mac_login_supported" boolean,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "app"."overflow_months" (
	"tenant_id" text NOT NULL,
	"month" text NOT NULL,
	"overflow_sales" integer DEFAULT 0 NOT NULL,
	"overflow_commission_kobo" bigint DEFAULT 0 NOT NULL,
	"rates_charged" double precision[] DEFAULT '{}'::double precision[] NOT NULL,
	"shadow_sales" integer DEFAULT 0 NOT NULL,
	"shadow_commission_kobo" bigint DEFAULT 0 NOT NULL,
	"fresh_sales" integer DEFAULT 0 NOT NULL,
	"refusals" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "overflow_months_tenant_id_month_pk" PRIMARY KEY("tenant_id","month")
);
--> statement-breakpoint
CREATE TABLE "app"."payment_reviews" (
	"reference" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"kind" text NOT NULL,
	"detail" text NOT NULL,
	"amount_kobo" bigint NOT NULL,
	"currency" text NOT NULL,
	"buyer_uid" text,
	"buyer_email" text,
	"charged_email" text,
	"plan_id" text,
	"location_id" text,
	"device_mac" text,
	"resolution" text,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."payments" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"user_id" text NOT NULL,
	"user_email" text NOT NULL,
	"plan_id" text NOT NULL,
	"plan_name" text NOT NULL,
	"location_id" text NOT NULL,
	"location_name" text,
	"amount" bigint NOT NULL,
	"reference" text NOT NULL,
	"status" text NOT NULL,
	"voucher_id" text,
	"payee_reference" text,
	"platform_share_kobo" bigint,
	"tenant_share_kobo" bigint,
	"platform_fee_percent" double precision,
	"commission_basis" text,
	"overflow_decision" jsonb,
	"overflow_month" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."pending_purchases" (
	"reference" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"user_id" text NOT NULL,
	"user_email" text NOT NULL,
	"plan_id" text NOT NULL,
	"location_id" text NOT NULL,
	"intent" text NOT NULL,
	"amount_kobo" bigint NOT NULL,
	"price_kobo" bigint NOT NULL,
	"fee_kobo" bigint NOT NULL,
	"currency" text NOT NULL,
	"bearer" text NOT NULL,
	"payee_reference" text,
	"subaccount_code" text,
	"platform_share_kobo" bigint,
	"transaction_charge_kobo" bigint,
	"platform_fee_percent" double precision,
	"commission_basis" text,
	"overflow_decision" jsonb,
	"hook_decision" jsonb,
	"device_ip" text,
	"device_mac" text,
	"expires_at" timestamp with time zone NOT NULL,
	"delete_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."plans" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"location_id" text NOT NULL,
	"location_name" text NOT NULL,
	"name" text NOT NULL,
	"price" bigint NOT NULL,
	"duration" text NOT NULL,
	"router_duration_value" integer NOT NULL,
	"router_duration_unit" text NOT NULL,
	"data_limit" text,
	"shared_users" text,
	"mikrotik_profile" text NOT NULL,
	"active" boolean NOT NULL,
	"same_credentials" boolean DEFAULT true NOT NULL,
	"sort_order" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "app"."platform_config" (
	"id" text PRIMARY KEY NOT NULL,
	"fee_bearer" text DEFAULT 'platform' NOT NULL,
	"wireguard" jsonb NOT NULL,
	"processing_fee_passthrough" jsonb NOT NULL,
	"plan_fee_grace_days" integer DEFAULT 3 NOT NULL,
	"server_checkout_required_since" timestamp with time zone,
	"overflow_billing" text DEFAULT 'off' NOT NULL,
	"fair_plan_changes" boolean DEFAULT true NOT NULL,
	"voucher_generation" jsonb NOT NULL,
	"updated_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "app"."platform_revenue" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"kind" text NOT NULL,
	"source" text NOT NULL,
	"method" text NOT NULL,
	"reference" text NOT NULL,
	"amount_kobo" bigint NOT NULL,
	"fee_kobo" bigint NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."platform_stats_monthly" (
	"month" text PRIMARY KEY NOT NULL,
	"days" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."reconcile_skips" (
	"reference" text PRIMARY KEY NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."routers" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"name" text NOT NULL,
	"connection_method" text NOT NULL,
	"router_ip" text NOT NULL,
	"router_user" text,
	"router_pass" text,
	"router_pass_ciphertext" text,
	"router_pass_key_version" integer,
	"wireguard_public_key" text,
	"wireguard_tunnel_ip" text,
	"wireguard_interface_name" text,
	"wireguard_listen_port" integer,
	"status" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."seat_holds" (
	"tenant_id" text NOT NULL,
	"uid" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "seat_holds_tenant_id_uid_pk" PRIMARY KEY("tenant_id","uid")
);
--> statement-breakpoint
CREATE TABLE "app"."stats_monthly" (
	"tenant_id" text NOT NULL,
	"month" text NOT NULL,
	"days" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stats_monthly_tenant_id_month_pk" PRIMARY KEY("tenant_id","month")
);
--> statement-breakpoint
CREATE TABLE "app"."tenants" (
	"id" text PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"business_name" text NOT NULL,
	"owner_uid" text NOT NULL,
	"owner_email" text NOT NULL,
	"status" text NOT NULL,
	"plan_id" text NOT NULL,
	"plan_name" text DEFAULT '' NOT NULL,
	"platform_fee_percent" double precision NOT NULL,
	"monthly_fee" bigint NOT NULL,
	"next_billing_date" timestamp with time zone,
	"scheduled_plan_change" jsonb,
	"overflow" jsonb,
	"plan_fee_lock_notified_at" timestamp with time zone,
	"customer_limit_notice" jsonb,
	"payment_gateway" text,
	"knomad_payee_reference" text,
	"bank_name" text,
	"bank_code" text,
	"account_number" text,
	"account_name" text,
	"wireguard_public_key" text,
	"wireguard_tunnel_ip" text,
	"email_opt_outs" text[] DEFAULT '{}'::text[] NOT NULL,
	"portal_mac_notice" boolean DEFAULT true NOT NULL,
	"portal_auto_login" boolean DEFAULT true NOT NULL,
	"support_phone" text,
	"support_phone_is_whatsapp" boolean DEFAULT false NOT NULL,
	"renewal_expiry_mode" text DEFAULT 'extend' NOT NULL,
	"renewal_data_mode" text DEFAULT 'carry' NOT NULL,
	"generated_code_format" jsonb DEFAULT '{"length":8,"charset":"alnum","prefix":"","passwordMode":"same"}'::jsonb NOT NULL,
	"branding" jsonb DEFAULT '{"logo":null,"accentColor":null,"version":0}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."users" (
	"uid" text PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"role" text NOT NULL,
	"tenant_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "app"."voucher_batches" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"router_id" text NOT NULL,
	"location_id" text NOT NULL,
	"location_name" text NOT NULL,
	"state" text NOT NULL,
	"count" integer NOT NULL,
	"unused_count" integer NOT NULL,
	"unused_value_kobo" bigint NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_until" timestamp with time zone,
	"released" boolean DEFAULT false NOT NULL,
	"plan" jsonb NOT NULL,
	"format" jsonb NOT NULL,
	"reservation" jsonb NOT NULL,
	"created_by" jsonb NOT NULL,
	"codes" jsonb NOT NULL,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."voucher_credentials" (
	"tenant_id" text NOT NULL,
	"uid" text NOT NULL,
	"handle" text NOT NULL,
	"suffix" text NOT NULL,
	"password" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "voucher_credentials_tenant_id_uid_pk" PRIMARY KEY("tenant_id","uid")
);
--> statement-breakpoint
CREATE TABLE "app"."vouchers" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"user_id" text,
	"user_email" text,
	"source" text DEFAULT 'purchase' NOT NULL,
	"batch_id" text,
	"cash_sale_kobo" bigint,
	"generated_at" timestamp with time zone,
	"plan_id" text NOT NULL,
	"plan_name" text NOT NULL,
	"location_id" text NOT NULL,
	"location_name" text NOT NULL,
	"username" text NOT NULL,
	"password" text NOT NULL,
	"duration" text NOT NULL,
	"data_limit" text,
	"shared_users" text,
	"device_mac" text,
	"status" text NOT NULL,
	"renewal_of" text,
	"superseded_by" text,
	"superseded_at" timestamp with time zone,
	"data_limit_bytes" bigint,
	"renewal" jsonb,
	"router_user_reaped_at" timestamp with time zone,
	"router_user_removed_by" text,
	"router_user_missing_since" timestamp with time zone,
	"archived_at" timestamp with time zone,
	"reference" text DEFAULT '' NOT NULL,
	"failure_reason" text,
	"retry_count" integer DEFAULT 0 NOT NULL,
	"last_retry_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"expiry_notified_at" timestamp with time zone,
	"expired_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "app"."webhook_deliveries" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"endpoint_id" text NOT NULL,
	"event_id" text NOT NULL,
	"type" text NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"lease_until" timestamp with time zone,
	"last_status" integer,
	"last_error" text,
	"last_attempt_at" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delete_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."webhook_endpoints" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"url" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"events" text[] NOT NULL,
	"secret_ciphertext" text NOT NULL,
	"secret_key_version" integer NOT NULL,
	"previous_secret_ciphertext" text,
	"previous_secret_key_version" integer,
	"previous_secret_expires_at" timestamp with time zone,
	"active" boolean NOT NULL,
	"disabled_reason" text,
	"failing_since" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."webhook_events" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"type" text NOT NULL,
	"subject_id" text NOT NULL,
	"data" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delete_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."wg_peers" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"router_id" text,
	"public_key" text NOT NULL,
	"assigned_ip" text NOT NULL,
	"backfilled" boolean DEFAULT false NOT NULL,
	"released_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."api_keys" ADD CONSTRAINT "api_keys_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."billing_terms_log" ADD CONSTRAINT "billing_terms_log_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."credit_ledger" ADD CONSTRAINT "credit_ledger_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."credits" ADD CONSTRAINT "credits_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."customer_links" ADD CONSTRAINT "customer_links_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."customers" ADD CONSTRAINT "customers_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."entitlements" ADD CONSTRAINT "entitlements_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."fee_waivers" ADD CONSTRAINT "fee_waivers_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."generated_codes" ADD CONSTRAINT "generated_codes_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."generation_usage" ADD CONSTRAINT "generation_usage_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."hooks" ADD CONSTRAINT "hooks_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."locations" ADD CONSTRAINT "locations_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."overflow_months" ADD CONSTRAINT "overflow_months_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."payments" ADD CONSTRAINT "payments_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."plans" ADD CONSTRAINT "plans_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."routers" ADD CONSTRAINT "routers_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."seat_holds" ADD CONSTRAINT "seat_holds_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."stats_monthly" ADD CONSTRAINT "stats_monthly_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."users" ADD CONSTRAINT "users_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."voucher_batches" ADD CONSTRAINT "voucher_batches_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."voucher_credentials" ADD CONSTRAINT "voucher_credentials_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."vouchers" ADD CONSTRAINT "vouchers_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "api_keys_tenant_id_created_at_index" ON "app"."api_keys" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "billing_charges_tenant_id_created_at_index" ON "app"."billing_charges" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "billing_charges_status_created_at_index" ON "app"."billing_charges" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "billing_plans_active_sort_order_index" ON "app"."billing_plans" USING btree ("active","sort_order");--> statement-breakpoint
CREATE INDEX "billing_terms_log_tenant_id_at_index" ON "app"."billing_terms_log" USING btree ("tenant_id","at");--> statement-breakpoint
CREATE INDEX "credit_ledger_tenant_id_created_at_index" ON "app"."credit_ledger" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "customers_uid_index" ON "app"."customers" USING btree ("uid");--> statement-breakpoint
CREATE INDEX "customers_tenant_id_seat_held_last_purchase_at_index" ON "app"."customers" USING btree ("tenant_id","seat_held","last_purchase_at");--> statement-breakpoint
CREATE INDEX "customers_tenant_id_last_purchase_at_index" ON "app"."customers" USING btree ("tenant_id","last_purchase_at");--> statement-breakpoint
CREATE INDEX "entitlements_current_period_end_index" ON "app"."entitlements" USING btree ("current_period_end");--> statement-breakpoint
CREATE INDEX "fee_waivers_tenant_id_starts_at_index" ON "app"."fee_waivers" USING btree ("tenant_id","starts_at");--> statement-breakpoint
CREATE INDEX "fulfilments_state_lease_until_index" ON "app"."fulfilments" USING btree ("state","lease_until");--> statement-breakpoint
CREATE INDEX "fulfilments_delete_at_index" ON "app"."fulfilments" USING btree ("delete_at");--> statement-breakpoint
CREATE INDEX "generated_codes_tenant_id_index" ON "app"."generated_codes" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "generated_codes_batch_id_index" ON "app"."generated_codes" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "hook_calls_hook_id_created_at_index" ON "app"."hook_calls" USING btree ("hook_id","created_at");--> statement-breakpoint
CREATE INDEX "hook_calls_delete_at_index" ON "app"."hook_calls" USING btree ("delete_at");--> statement-breakpoint
CREATE INDEX "hook_link_states_delete_at_index" ON "app"."hook_link_states" USING btree ("delete_at");--> statement-breakpoint
CREATE INDEX "hooks_tenant_id_index" ON "app"."hooks" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "locations_tenant_id_created_at_index" ON "app"."locations" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "payment_reviews_resolved_at_created_at_index" ON "app"."payment_reviews" USING btree ("resolved_at","created_at");--> statement-breakpoint
CREATE INDEX "payments_tenant_id_created_at_index" ON "app"."payments" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "payments_tenant_id_status_created_at_index" ON "app"."payments" USING btree ("tenant_id","status","created_at");--> statement-breakpoint
CREATE INDEX "payments_tenant_id_voucher_id_index" ON "app"."payments" USING btree ("tenant_id","voucher_id");--> statement-breakpoint
CREATE INDEX "payments_user_id_created_at_index" ON "app"."payments" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "payments_user_email_created_at_index" ON "app"."payments" USING btree ("user_email","created_at");--> statement-breakpoint
CREATE INDEX "payments_status_created_at_index" ON "app"."payments" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "payments_reference_index" ON "app"."payments" USING btree ("reference");--> statement-breakpoint
CREATE INDEX "pending_purchases_delete_at_index" ON "app"."pending_purchases" USING btree ("delete_at");--> statement-breakpoint
CREATE INDEX "pending_purchases_tenant_id_created_at_index" ON "app"."pending_purchases" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "plans_tenant_id_location_id_created_at_index" ON "app"."plans" USING btree ("tenant_id","location_id","created_at");--> statement-breakpoint
CREATE INDEX "platform_revenue_tenant_id_occurred_at_index" ON "app"."platform_revenue" USING btree ("tenant_id","occurred_at");--> statement-breakpoint
CREATE INDEX "platform_revenue_source_occurred_at_index" ON "app"."platform_revenue" USING btree ("source","occurred_at");--> statement-breakpoint
CREATE INDEX "routers_tenant_id_created_at_index" ON "app"."routers" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "routers_status_index" ON "app"."routers" USING btree ("status");--> statement-breakpoint
CREATE INDEX "seat_holds_tenant_id_expires_at_index" ON "app"."seat_holds" USING btree ("tenant_id","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "tenants_slug_index" ON "app"."tenants" USING btree ("slug");--> statement-breakpoint
CREATE UNIQUE INDEX "tenants_owner_uid_index" ON "app"."tenants" USING btree ("owner_uid");--> statement-breakpoint
CREATE INDEX "tenants_status_created_at_index" ON "app"."tenants" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "tenants_payment_gateway_index" ON "app"."tenants" USING btree ("payment_gateway");--> statement-breakpoint
CREATE INDEX "users_email_index" ON "app"."users" USING btree ("email");--> statement-breakpoint
CREATE INDEX "users_tenant_id_index" ON "app"."users" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "voucher_batches_tenant_id_created_at_index" ON "app"."voucher_batches" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "voucher_batches_state_index" ON "app"."voucher_batches" USING btree ("state");--> statement-breakpoint
CREATE INDEX "vouchers_tenant_id_created_at_index" ON "app"."vouchers" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "vouchers_tenant_id_status_created_at_index" ON "app"."vouchers" USING btree ("tenant_id","status","created_at");--> statement-breakpoint
CREATE INDEX "vouchers_tenant_id_location_id_created_at_index" ON "app"."vouchers" USING btree ("tenant_id","location_id","created_at");--> statement-breakpoint
CREATE INDEX "vouchers_tenant_id_username_index" ON "app"."vouchers" USING btree ("tenant_id","username");--> statement-breakpoint
CREATE INDEX "vouchers_tenant_id_device_mac_created_at_index" ON "app"."vouchers" USING btree ("tenant_id","device_mac","created_at");--> statement-breakpoint
CREATE INDEX "vouchers_user_id_created_at_index" ON "app"."vouchers" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "vouchers_user_email_created_at_index" ON "app"."vouchers" USING btree ("user_email","created_at");--> statement-breakpoint
CREATE INDEX "vouchers_status_expires_at_index" ON "app"."vouchers" USING btree ("status","expires_at");--> statement-breakpoint
CREATE INDEX "vouchers_batch_id_index" ON "app"."vouchers" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "webhook_deliveries_endpoint_id_created_at_index" ON "app"."webhook_deliveries" USING btree ("endpoint_id","created_at");--> statement-breakpoint
CREATE INDEX "webhook_deliveries_status_next_attempt_at_index" ON "app"."webhook_deliveries" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "webhook_deliveries_delete_at_index" ON "app"."webhook_deliveries" USING btree ("delete_at");--> statement-breakpoint
CREATE INDEX "webhook_endpoints_tenant_id_index" ON "app"."webhook_endpoints" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "webhook_events_delete_at_index" ON "app"."webhook_events" USING btree ("delete_at");--> statement-breakpoint
CREATE INDEX "wg_peers_tenant_id_index" ON "app"."wg_peers" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "wg_peers_assigned_ip_index" ON "app"."wg_peers" USING btree ("assigned_ip");