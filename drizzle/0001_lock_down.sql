-- The equivalent of the deny-all firestore.rules. The app connects as the
-- database owner, which bypasses all of this; nothing else may read or write.
--
-- Supabase's Data API reaches the database as the `anon` and `authenticated`
-- roles. The `app` schema is not exposed to it, and these lines make sure
-- that switching it back on, or exposing `app` by mistake, still returns
-- nothing: those roles get no privileges, and every table has row-level
-- security with no policies.
--
-- A table added later needs the same: a migration that runs
-- `ALTER TABLE ... ENABLE ROW LEVEL SECURITY`. The default privileges below
-- cover the grants, but not RLS. `npm run db:check` (scripts/check-db.mts)
-- fails on any table in `app` without it.

REVOKE ALL ON SCHEMA app FROM PUBLIC, anon, authenticated;--> statement-breakpoint
REVOKE ALL ON ALL TABLES IN SCHEMA app FROM PUBLIC, anon, authenticated;--> statement-breakpoint
REVOKE ALL ON ALL SEQUENCES IN SCHEMA app FROM PUBLIC, anon, authenticated;--> statement-breakpoint
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA app FROM PUBLIC, anon, authenticated;--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA app REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated;--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA app REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated;--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA app REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated;--> statement-breakpoint
DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'app' LOOP
    EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', t.tablename);
  END LOOP;
END $$;
