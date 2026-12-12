ALTER TABLE "app"."users" ADD COLUMN "last_seen_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "users_email_prefix_idx" ON "app"."users" USING btree (lower("email") text_pattern_ops);--> statement-breakpoint
CREATE INDEX "users_last_seen_at_index" ON "app"."users" USING btree ("last_seen_at");--> statement-breakpoint
-- Seed from what already proves a visit, so the column does not start empty:
-- the newest session (Better Auth deletes them on sign-out and expiry, so
-- few survive) and the newest payment attempt of any status (checkout needs a
-- signed-in account). The later of the two wins. Accounts with neither stay
-- null until their next visit.
UPDATE "app"."users" u SET "last_seen_at" = seen.at
FROM (
  SELECT uid, max(at) AS at FROM (
    SELECT "user_id" AS uid, max("updated_at") AS at FROM "app"."auth_session" GROUP BY "user_id"
    UNION ALL
    SELECT "user_id" AS uid, max("created_at") AS at FROM "app"."payments" GROUP BY "user_id"
  ) sources GROUP BY uid
) seen
WHERE seen.uid = u."uid" AND (u."last_seen_at" IS NULL OR u."last_seen_at" < seen.at);
