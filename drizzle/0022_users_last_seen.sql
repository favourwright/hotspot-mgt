ALTER TABLE "app"."users" ADD COLUMN "last_seen_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "users_email_prefix_idx" ON "app"."users" USING btree (lower("email") text_pattern_ops);--> statement-breakpoint
CREATE INDEX "users_last_seen_at_index" ON "app"."users" USING btree ("last_seen_at");--> statement-breakpoint
-- Seed from the sessions that exist now, so accounts signed in today do not
-- read as never seen on the first day. Sessions already gone (signed out,
-- expired) are lost; those accounts stay null until their next visit.
UPDATE "app"."users" u SET "last_seen_at" = s.seen
FROM (SELECT "user_id", max("updated_at") AS seen FROM "app"."auth_session" GROUP BY "user_id") s
WHERE s."user_id" = u."uid";
