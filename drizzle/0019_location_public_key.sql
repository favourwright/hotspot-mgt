ALTER TABLE "app"."locations" ADD COLUMN "public_key" text;--> statement-breakpoint
-- Backfill: the same shape lib/location-key.ts builds (lowercase, runs of
-- anything else become one hyphen, trimmed, at most 40 characters), and a
-- -2, -3 suffix for a name repeated within a tenant, oldest keeps it bare.
UPDATE "app"."locations" AS l
SET "public_key" = k.key
FROM (
  SELECT id, CASE WHEN rn = 1 THEN base ELSE base || '-' || rn END AS key
  FROM (
    SELECT id, base,
      row_number() OVER (PARTITION BY tenant_id, base ORDER BY created_at, id) AS rn
    FROM (
      SELECT id, tenant_id, created_at,
        coalesce(
          nullif(trim(both '-' from left(regexp_replace(lower(name), '[^a-z0-9]+', '-', 'g'), 40)), ''),
          'location'
        ) AS base
      FROM "app"."locations"
    ) named
  ) ranked
) k
WHERE l.id = k.id AND l."public_key" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "locations_tenant_id_public_key_index" ON "app"."locations" USING btree ("tenant_id","public_key");
