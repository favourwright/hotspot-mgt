# Supabase migration: plan

Status: phase 1 built on branch `supabase-migration`, 2026-12-03: schema
(`lib/db-schema.ts`, 43 tables), migrations (`drizzle/`), the lockdown, and
`npm run db:check`, applied to the staging project. The local test database
moves to phase 3, with the first emulator test it replaces.

Phase 2 built 2026-12-03: `npm run pg:copy` (forward, verified) and
`npm run pg:copy-back` (the rollback), both driven by `scripts/pg-copy/spec.mts`.
Production Firestore copied into staging twice in a row with every check
clean (2,390 rows), and the round trip back into an emulator matches
production document for document.

## Objective

Move the application database from Firestore to Supabase Postgres, on
Supabase's free plan, under hotspot-mgt's own Supabase account, in London.
Then move auth off Firebase too (phase 7) and close the Firebase project, so
the product runs on one provider instead of two.

1. Remove the class of outage the Spark read quota causes, without paying for
   Blaze.
2. Cut a database round trip from about 180ms (London to Johannesburg) to a
   few milliseconds (London to London).
3. Replace the Firestore query traps that have caused most of the recorded
   incidents with ordinary SQL.
4. Lose no data, no payment and no fulfilment on the way.

## What there is to move

Measured read-only against production on 2026-11-29: document counts with
`count()`, size from 25 sampled documents per collection, as raw JSON.

| Collection | Docs | Avg bytes | Approx MB |
| --- | ---: | ---: | ---: |
| `pendingPurchases` | 443 | 596 | 0.26 |
| `tenants/*/vouchers` | 363 | 696 | 0.25 |
| `fulfilments` | 125 | 1343 | 0.17 |
| `tenants/*/voucherBatches` | 145 | 986 | 0.14 |
| `tenants/*/payments` | 225 | 480 | 0.11 |
| `platformRevenue` | 227 | 243 | 0.06 |
| `users` | 140 | 147 | 0.02 |
| `tenants/*/customers` | 111 | 165 | 0.02 |
| `tenants` | 8 | 2099 | 0.02 |
| 22 smaller collections | 80 | | 0.05 |
| **Total** | **about 1,870** | | **about 1.1** |

- 8 tenants. The largest tenant document is 8 KB (the logo data URI).
- Last 30 days: 256 vouchers, 118 payments, 118 fulfilments, 2 billing
  charges. Roughly 0.5 MB of raw JSON a month.
- Postgres stores this larger once row overhead and indexes are counted; allow
  3 to 4 times. At today's rate that is about 2 MB a month against the free
  plan's 500 MB. Even at 50 times today's volume it lasts well over two years,
  and `voucher-reap` and the ledger purge already bound the biggest tables.
- The legacy flat collections (`locations`, `plans`, `vouchers`, `payments`)
  no longer exist at the top level. Nothing to migrate or skip there.
- `hookCalls`, `webhookEvents`, `webhookDeliveries`, `apiKeys`, `creditLedger`
  are empty today. They still need tables.

**Consequence for the approach:** at 1.1 MB the data copies in seconds. There
is no reason to dual-write or migrate area by area in production. The work is
the code, not the data: port it all on a branch, rehearse the copy until it is
boring, then cut over once in a short window.

## What there is to rewrite

| | Count |
| --- | ---: |
| Files using the Admin SDK's Firestore | about 46 in `lib/` and `app/`, plus scripts |
| Transactions and batches | 40, in 16 files |
| `collectionGroup` queries | 72 |
| Composite indexes declared | 46 |
| Emulator-backed tests | 5 (`test:capacity-race`, `test:plan-change-apply`, `test:billing-review`, `test:customer-limit`, `test:display-order`) |

The heaviest files are `lib/firestore-helpers.ts`, `lib/cron-jobs.ts`,
`lib/voucher-generation.ts` and `lib/voucher-fulfilment.ts`. The browser never
touches Firestore (`firestore.rules` denies everything), there are no realtime
listeners and no Firebase Storage, so nothing client-side changes.

## Decisions

These follow Uhere (`../uhere-hub-mgt/docs/plan.md`), which already runs this
stack on the same plan.

| Area | Choice | Why |
| --- | --- | --- |
| Database | Supabase Postgres, free plan, London region, own account | Free, and next to the VPS |
| Queries | Drizzle ORM over `postgres` (postgres.js), SQL migrations in the repo | Same as Uhere. Typed queries, plain SQL where a transaction needs it. Pure JS, so it bundles into `.next/` and needs nothing installed on the VPS (confirm with `npm run deps:check`) |
| Connection | Supabase's pooler, **session mode**, over IPv4 | The direct connection may be IPv6-only on the free plan. Session mode keeps transactions and prepared statements normal |
| Data API | **Not used.** Tables in a schema the Data API does not expose, RLS enabled on every table with no policies, the public key never used | The equivalent of today's deny-all `firestore.rules`. Supabase publishes the `public` schema over HTTP by default, which would be a world-readable database |
| Auth | Firebase Auth through phase 6, then Better Auth in phase 7 | One cutover at a time. Auth depends on the `users` table being the real one, which happens at the database cutover. The `users` table stays independent of the auth provider: role and tenant are plain columns, and claims are derived from them |
| IDs | Keep every Firestore document id as the row's `text` primary key | Payment ids (`hs_<millis>_<random>`), coupon codes, deterministic webhook event ids and slugs are referenced across documents, emails and Knomad Pay metadata. Changing them rewrites history |
| Tenancy | Subcollections become tables with a `tenant_id` column and foreign key, and every tenant query filters on it | Firestore's path did the isolation. In SQL a forgotten filter leaks across tenants, so the data layer takes `tenantId` as a required argument rather than leaving it to call sites |
| Types | Timestamps to `timestamptz`, kobo to `bigint`, queried fields to columns, never-queried nested objects to `jsonb` | Queried fields need to be real columns to be indexed and constrained |
| Old data | Normalised on the way in by the copy script, never by hand | Missing `sortOrder`, missing `source`, `role: "admin"`: the copy writes what the schema defaults to today, and each rule is listed in the script |
| Cutover | One short maintenance window, no dual-writes | The data is tiny. Dual-writing 40 transactions is more risk than it removes |
| Firestore after cutover | Kept, untouched and read-only, for 30 days, then the database is deleted | The rollback path and the audit trail |

## Firestore patterns and what replaces them

| Today | In Postgres |
| --- | --- |
| `runTransaction` (optimistic, retried by the SDK) | `sql.begin` with `SELECT ... FOR UPDATE` on the rows read. Each of the 40 is ported by hand and its retry assumptions checked: Firestore re-runs the whole function on contention, Postgres blocks instead |
| `tenantSlugs`, `tenantOwners` (a document created in the same batch so two signups cannot both win) | `UNIQUE` constraints on `tenants.slug` and `tenants.owner_uid` |
| `capacityLocks` (an empty document read and written to serialise creates) | `SELECT ... FOR UPDATE` on the tenant row, or `pg_advisory_xact_lock`. `check:lock-coverage` is rewritten to check for it |
| `FieldValue.increment` | `UPDATE ... SET x = x + $1` |
| `count()` / `sum()` aggregations | `COUNT` / `SUM`. The "split two sums" and "aggregation needs its own index" rules go away |
| Cursor paging on `createdAt` and `__name__` | Keyset paging on `(created_at, id)`. `lib/transactions.ts` stays the reference shape; the cursor-splitting trap goes away |
| Free-text search as an exact lookup | Can become `ILIKE` or trigram search, later, as its own change |
| `generatedCodeIndex` (an array of `username:batchId` strings in one document per router) | A table of `(router_id, username, batch_id)` |
| `statsMonthly` / `platformStatsMonthly` (one document per month, a field per day) | Kept as rollup rows at first so the dashboards do not change shape. Replacing them with `GROUP BY` over payments is a later, separate change |
| `deleteAt` plus purge in `payment-reconcile` | Stays a cron purge. A plain `DELETE ... WHERE delete_at < now()` |
| Queries that cannot match a missing field | Columns with defaults. The rules in `docs/decisions-and-gotchas.md` about `source`, `sortOrder` and `voucher-reap`'s cursor become obsolete; they are marked so, not deleted, in the last phase |

## The free plan, and what it leaves to us

- **Pausing after a week without activity.** Covered without a new job:
  `payment-reconcile` reads the database every 15 minutes and the portals read
  it all day. The only way to pause is the VPS or cron-job.org being down for
  a week, and that is already an outage that gets noticed. A dead-man check in
  the existing alerts can be added if wanted.
- **No backups.** Supabase's free plan keeps none, so this becomes ours, the
  way Uhere does it: a nightly `pg_dump`, encrypted with `age` to a public key
  whose private half is never on the VPS, uploaded with a write-only
  credential so a compromised VPS cannot delete past copies, 30 days kept.
  **Needs your decision and sign-off:** where the copies go, the credential
  that lands on the VPS (a hard rule in `AGENTS.md`), and installing the
  PostgreSQL client tools on the VPS for `pg_dump`. A restore is tested before
  cutover, then every 6 months.
- **500 MB.** See the measurements above. A size check goes into the daily
  digest so it is never a surprise.
- **Connection limits.** The pooler's limit on the free plan is far above what
  one Next.js process needs. The client is created once per process with a
  small pool, as `lib/firebase-admin.ts` does today.

## Phases

Each phase ends with something checkable, a commit message and what to stage.
Phases 1 to 4 happen on a branch and change nothing in production.

### Phase 0: decisions and the account

- You create the Supabase account and the projects: `hotspot-mgt-staging`
  and `hotspot-mgt-prod`, both in London. Two free projects on the new
  account.
- You decide where backups go (above).
- Disable the Data API on both projects, or move it off the app's schema.
- Done when: both projects exist, the Data API is off, and you have chosen
  the backup destination.

### Phase 1: schema and the data layer's shape

- Drizzle and postgres.js added. `lib/db.ts` makes the client from
  `DATABASE_URL`.
- The full schema as SQL migrations, one table per collection and
  subcollection, from `types/schemas.ts`. The Zod schemas stay the source of
  truth for shapes, and a test checks every schema field maps to a column or a
  `jsonb` field.
- A local Postgres for tests (Supabase CLI or a plain container), replacing
  the Firestore emulator in the five emulator tests.
- `DATABASE_URL` added to `.env.example`, `npm run env:check` and
  `scripts/push-env.sh`. Names only, never values.
- Done when: migrations apply cleanly to an empty local database and to
  staging.

Built notes:
- `npm run db:generate` makes a migration from `lib/db-schema.ts`;
  `npm run db:migrate` applies them and refuses the transaction pooler;
  `npm run db:check` checks Zod fields against columns, and that every table
  in `app` has RLS on and no grants to `anon` or `authenticated`.
- A new table needs its own `ENABLE ROW LEVEL SECURITY` in a migration;
  `db:check` fails without it.
- Tables were designed from an inventory of every stored field (2026-12-03),
  not only the Zod schemas, which cover about a third of the collections.
- `DATABASE_URL` is in `.env.development.local` only, so `npm run env:check`
  fails until production's is in `.env.production`. Pushing it to the VPS is
  a new credential there and needs sign-off.

### Phase 2: the copy script, rehearsed

Written before most of the port, because it proves the schema against real
data early.

- `scripts/migrate-firestore-to-postgres.mts`: reads every collection, writes
  every row in one transaction, applies the listed normalisation rules, and
  refuses to run against a non-empty database.
- A verify step in the same script: per table, row counts equal Firestore's
  `count()`, and per tenant, `SUM` of payment amounts, revenue ledger amounts
  and credit balances equal Firestore's `sum()`. Any difference fails the run.
- Run against staging until it passes twice in a row with no changes.
- Done when: a full copy of production into staging passes verification.

Built notes:
- `npm run pg:copy -- --target staging --dry-run` maps and checks without
  writing; `--reset` empties staging first; production must be empty. The
  copy refuses a field with no column, a nested Timestamp at a path the spec
  does not list, a collection with no spec, a value of the wrong type, a row
  for a tenant that does not exist, and an id or tenantId field the spec
  does not expect.
- Verification is three independent checks: counts, every row read back
  column by column (jsonb compared with sorted keys, since Postgres reorders
  them), and Firestore's own `count()`/`sum()` against SQL per tenant.
- **Firestore trap found here:** `count()` in the same aggregation as
  `sum(field)` counts only documents that have that field (151 vouchers, not
  451). Count and sum are separate queries in the check.
- `npm run pg:copy-back:test` copies staging into a Firestore emulator and
  compares every document with production. Tolerated, and listed with
  counts: a field that was absent comes back null or as its column default.
  Null is written only where the document's Zod schema accepts it. Readers of
  the tolerated non-Zod fields were checked: none tells null from absent.
- `db:` and `pg:` scripts take `--target staging|production` and read
  DATABASE_URL from that file only (`scripts/db-target.mts`); there is no
  default, so production is never reached by accident.
- The emulator needs Java 21; the machine default is 20. Run with
  `JAVA_HOME=/opt/homebrew/opt/openjdk@21`. The existing emulator tests need
  the same.
- **Staging now holds a full copy of production**: customer emails, voucher
  passwords, router logins, bank details. Treat its credentials like
  production's.
- Jsonb holds nested times as ISO strings (paths listed in the spec). The
  port in phases 3 and 4 must parse them where the Firestore code read a
  Timestamp.

### Phase 3: port the low-risk areas

Progress (branch `supabase-migration`):

| Table | Status |
| --- | --- |
| `platform_config`, `email_config`, `docs_feedback` | Ported, parity checked |
| `addons` | Ported (lib/addons.ts, lib/addon-row.ts, and the reads in entitlements, billing charges and the renewal cron) |
| `billing_plans` | Ported, with `writeDisplayOrderSql` |
| `coupons` | Ported (lib/coupons.ts and the admin route) |
| Shared reads (lib/firestore-helpers.ts) | Ported: tenants, locations, routers, plans, vouchers, payments, customers, credentials, platform stats, revenue and earnings. 183 of 183 parity checks match |
| `users`, tenant row cache | Ported: lib/user-row.ts, session, register, auth helpers, server auth, profile creation, email reconcile, getTenantDocById. Checked on staging without Firestore (quota out, see below) |
| Tenant settings, locations, routers, plans, WireGuard peers | Ported: lib/tenant-row.ts, lib/fleet-rows.ts, the owner settings routes, superadmin tenant status, location/router/plan CRUD and portal install, plan order, plans cache, router lookup, fleet, plan limits, wg-peers. Capacity creates use `createWithinCapacity` (advisory lock); test:capacity-race-sql passes on staging |
| Developer platform | Ported: API keys, decision hooks and their call log, breaker alerts, customer links, walled-garden sync, webhook endpoints, events and deliveries, v1 customers/payments/vouchers by id. Migration 0005 adds the endpoint fields the code wrote and no document had (`disabledAt`, `createdBy`, `updatedAt`). Races in test:capacity-race-sql |
| Superadmin billing, waivers, entitlement reads and grants | Ported: lib/fee-waivers.ts, `getEntitlement`, the superadmin billing, waivers and entitlements routes. `readTenantFields` (lib/tenant-row.ts) is the document-shaped tenant read for code that reads a few fields with `??` |
| Paginated lists | Ported: lib/transactions.ts, lib/vouchers-list.ts, on `keysetBefore` (lib/db-rows.ts): `(created_at, id collate "C") <`, so a cursor issued by the Firestore version lands on the same row. Every page of every tenant joins up with no gap or repeat on staging |
| Dashboards and the stats rollup | Ported: lib/stats-rollup.ts, lib/dashboard-stats.ts, scripts/backfill-stats.mts (now takes `--target`). Month rows are merged per day in a locked transaction, as the Firestore merge write did. All 457 stored days recompute to the same figures but one: a tenant created 2026-10-15 and deleted since |
| Customer voucher reads, small owner routes | Ported: /api/voucher/[id], /mine, /usage, can-purchase, voucher credentials (an upsert that never rewrites the suffix, so racing first saves agree on one), hotspot-user delete stamp, voucher archive, the portal's device lookup, notifications' tenant read, the payee reference write, the next-seat time. `routerPasswordUpdateFields` clears with null, not `FieldValue.delete()`. lib/plan-map.ts waits for the router-health cron (phase 4), which shares its voucher read |
| Money paths (phase 4) | Ported as one group: voucher fulfilment and its ledger, payment reviews, the voucher retry, customer seats, holds and the overflow month tallies, the overflow notice, statement and admin view, customer-limit notices, pending purchases, purchase eligibility, voucher generation (batches, the code index as `generated_codes` rows, usage, credits and their ledger), billing charges, plan change apply, the billing and addon checkout routes, and create-tenant (tenant, waiver, terms log, signup charge and owner upgrade in one transaction; UNIQUE on slug and owner replaces the marker documents). Migrations 0006 to 0011 add the fields the code wrote and no copied document had, reshape `credit_ledger` (`meter`, `by`, `source`), and let a pending signup charge have no tenant. On staging: test:capacity-race-sql 23/23 (now with batches across a router and one signup per slug), test:seat-race 28/28, revenue:reconcile 303 of 303, overflow:reconcile clean. On PGlite: test:overflow-live 39, test:plan-change-apply 47, test:billing-review 25, test:customer-limit 36. The Firestore `createWithinCapacity` is gone and the Sql one has its name |
| Money scripts | revenue:refund, revenue:reconcile, overflow:reconcile, knomad-pay:payees and addons:seed take `--target`. test:capacity-race (emulator) is deleted |
| Cron jobs | Ported: all seven, with lib/plan-map.ts. Notice stamps that were never on a copied document got columns (0012: the waiver and paid-period emails). Voucher-expiry closes out every stale voucher in one statement instead of 300 a tick. The purge deletes everything past `deleteAt` instead of 100 per table. The reap cursor and retry list live in the `cron_state` row `voucher-reap`, retry paths kept in Firestore form so a copied list still reads. test:cron-jobs on PGlite: 26/26 |
| Auth (phase 7) | Built: Better Auth on Drizzle (lib/auth.ts, migration 0013: `auth_user`, `auth_session`, `auth_account`, `auth_verification`, RLS on). Our own routes call `auth().api`; the handler is not mounted. Sign-in, signup, sign-out, `/api/auth/me`, and our own single-use link tokens (lib/auth-tokens.ts) for verification, email change and reset. Role and tenant read from `users` per request; custom claims, the bootstrap exchange, the hint cookie and session reconcile are deleted. No Firebase SDK in the browser (the bundle check fails on it). Firebase hashes verify once with lib/firebase-scrypt.ts and are replaced; old Firebase session cookies are read until they expire. scripts/auth-import.mts loads `firebase auth:export`. test:signup on PGlite 44/44, test:firebase-scrypt 3/3, a live signup, sign-in and sign-out against staging. audit:security reads Postgres. Not yet: the import rehearsed with real hashes, /security-review |
| Production project | `hotspot-mgt-prod`, London (eu-west-2), free plan, created 2026-12-03 through the Management API. Data API exposes no schema (an anonymous REST call gets nothing), migrations 0000 to 0013 applied, `db:check` clean. 0014 (`email_usage`, `email_config.daily_send_limit`, from main's daily email count) is not applied to staging or production yet. `DATABASE_URL` in `.env.production` (session pooler). Staging is `ogawifi`, Frankfurt. Not yet: backups (open question 1), and the restore test |
| Still on Firestore | The Firestore parsers left in lib/firestore-helpers.ts, and one-off backfill scripts |

Rules the port follows:
- **Module by module** (decided 2026-12-03). Each module moves wholly to
  Postgres, its transactions included. Tables can't move one at a time:
  `tenants` alone is written inside the same transactions as payments,
  entitlements and the terms log, across 52 files. So until the last module
  is ported the branch runs part on Firestore and part on Postgres, and its
  data is only consistent at the end of phase 4, which the end-to-end run on
  staging proves. Nothing deploys in between, and the cutover copies fresh
  data. `grep -rln "firebase-admin/firestore\|adminDb" lib app` lists what
  is left.
- **Parity before moving on:** each ported read is compared with the
  Firestore version from `main` on a fresh copy of production, and each
  write is exercised on staging.
- **Reads go through `parseRow`** (lib/db-rows.ts): null where the schema
  wants absent, and ISO strings back to Dates inside jsonb.
- **Locking replaces optimistic transactions:** `SELECT ... FOR UPDATE` on
  the rows a check reads, as in `redeemCoupon`. Races are proved on staging
  with real concurrent connections; PGlite (scripts/test-db.mts) is for
  everything else.
- **Firestore's order, kept:** a `createdAt desc` query breaks ties by id
  descending, and ids sort by bytes, so ported queries add
  `desc(byteOrder(t.id))` (`collate "C"`). A field a document never had
  reads as null where the schema allows it; no reader tells the two apart.
- **Dates inside `sql\`\``** go through a column helper (`gte(col, d)`),
  never as a bare `${date}`: postgres.js cannot encode a raw Date there.
- **A row has null where a document had nothing.** `?.`, `??` and truthiness
  treat the two alike; `=== undefined` and `!== undefined` do not. Check every
  such test on a field read from a raw row (the uninstall route had one).
- **Capacity:** `createWithinCapacity` takes `pg_advisory_xact_lock` per
  tenant and resource, then counts and writes in the same transaction.
- **Inside a transaction, only `tx`.** A helper that queries `db()` while a
  transaction holds a connection waits for another; a full pool deadlocks.
  PGlite hangs on it at once, which is how `writePlanChange` was caught.
- **New ids** come from `newId()`, in Firestore's 20-character shape.
- A field the code writes but no document has yet (so the inventory could
  not see it) shows up as a type error on the ported write; add the column
  then. Found so far: `entitlements.renewalNotifiedFor`.

**Read quota, 2026-12-03.** Repeated `pg:copy --reset` runs and parity
checks reading whole collections exhausted the shared project's Spark read
quota at 12:45 Lagos, failing production reads until 09:00 the next day.
Dev and production share one Firebase project, so every script read is one
production cannot make. From then on: refresh staging at most once per
session, run parity against that copy, never reread whole collections from
Firestore, and count a script's reads before running it. The cutover copy
is one pass (about 2,400 reads), taken after a reset.

No test uses a Firebase emulator any more. Database tests run on PGlite, or
on staging under throwaway ids when they need real concurrent connections.

Known failure, not from this work: test:overflow-classify fails one copy
check ("card line: says the limit and the rate") on `main` as well.

Read-mostly and config first, so the port's patterns settle before money:

- Platform config, email config, billing plans, addons, coupons, docs
  feedback.
- Tenants, users, locations, routers, plans, WireGuard peers, API keys,
  hooks, webhook endpoints and deliveries.
- Dashboards, lists, paging and stats rollups.
- `lib/firestore-helpers.ts` becomes the Postgres data layer in place, so call
  sites change as little as possible.
- Done when: those areas run against staging, and every existing test for
  them passes against local Postgres.

### Phase 4: port the money paths

The 40 transactions, ported one by one, each with its test:

- Purchase initiate, pending purchases, fulfilment and the fulfilment runner,
  `lib/voucher-fulfilment.ts`, payment reviews, renewals.
- Voucher generation, the code index, usage and credits.
- Billing charges, plan change apply, fee waivers, entitlements, platform
  revenue.
- Customer seats and overflow, if overflow billing has landed by then. Its
  transactions are ported with the rest, not left on Firestore.
- All seven cron jobs.
- `test:capacity-race` is rewritten to race against Postgres. It is the test
  that proves the locks.
- Done when: the whole app runs against staging with no Firestore import
  left outside `lib/firebase-admin.ts` (auth), every test passes, and a full
  purchase (initiate, Knomad Pay test charge, webhook, voucher on a real
  router) works end to end on staging.

### Phase 5: cutover

Follows a written cutover section in `docs/deploy-runbook.md`, rehearsed once
on staging first.

1. Build the Postgres version locally and stop for your go-ahead (no deploy
   without it).
2. Pick a low-traffic hour. Today that is about 4 sales a day, so a
   15-minute window costs very little.
3. Put the app in maintenance: portals show "back shortly", writes refused.
   Knomad Pay webhooks that arrive get a 503 so they are retried, and
   `payment-reconcile` picks up anything that still falls through, because
   it asks Knomad Pay rather than trusting what arrived.
4. Run the copy script against production Postgres, then its verify step.
   Any mismatch: stop, leave maintenance, stay on Firestore.
5. Deploy the Postgres build. The usual checks: `BUILD_ID` matches and the
   step 4 curl checks return `200`.
6. Leave maintenance. Run one real purchase on a test location.
7. Watch the first `payment-reconcile` and `router-health` ticks.

**Rollback:** until step 6, redeploy the previous build and nothing is lost.
After step 6, writes exist only in Postgres. Rolling back then needs the
reverse copy (Postgres to Firestore) for the rows written since cutover. That
script is written in phase 2 alongside the forward one and rehearsed, so
rollback is a decision, not an emergency build.

### Phase 6: clean up

After 30 days without a rollback:

- Delete the Firestore database. Remove `firestore.indexes.json`,
  `check:indexes`, the emulator config, the `@google-cloud/firestore` pin
  and the Firestore half of `firebase-admin` usage.
- Keep `firestore.rules` deny-all until the database is gone.
- Update `docs/data-model.md`, `docs/architecture.md`, `docs/deployment.md`
  and `docs/local-setup.md`. Mark the Firestore-only entries in
  `docs/decisions-and-gotchas.md` as obsolete with the date rather than
  deleting them, and add the new ones (Data API, session pooler, tenant
  filter, backups).
- Revisit the caching layers. Several exist to save reads against a quota
  that no longer exists, or to hide 180ms that is now a few. Simplify them
  separately, not during the migration.

### Phase 7: move auth off Firebase, then close the project

Decided 2026-12-03. Changed the same day: built before the database cutover
and shipped in the same window, so one end-to-end test covers both (the user
wants to test once). Failures stay isolable because Firebase remains the
fallback for 30 days: old hashes verify at sign-in and old session cookies
are still read until they expire (5 days), and the project is not deleted
until that window closes.

**What there is:** email and password only (no Google, phone or link
sign-in), 157 users, about 20 files: 8 in the browser on `@firebase/auth`,
12 on the server on `firebase-admin/auth` (session cookies, custom claims,
action links). Every auth email is already sent by the app; Firebase only
makes the links.

**Why Better Auth, not Supabase Auth:**
- Login stays on `ogawifi.online`. Buyers sign in behind a tenant's
  paywall, and Supabase's browser client talks to `*.supabase.co`, which
  every router's walled garden would have to allow. Uhere rejected it for
  the same reason.
- Users and sessions are ordinary tables in `app`, so auth moves with a
  database restore if the project ever leaves Supabase.
- The app keeps making its own tokens and sending its own emails.
- Uhere already runs it.

**Steps:**
1. Better Auth on Drizzle, tables in `app`, email and password. Role and
   `tenantId` come from `users` on the session, replacing custom claims.
2. **Passwords without resets.** Export users with their hashes
   (`firebase auth:export`) and the project's hash parameters (console:
   Authentication > Users > Password hash parameters). A Firebase hash is
   verified once, at the user's next sign-in, with Firebase's modified
   scrypt, then replaced with Better Auth's own. The hash key is a secret:
   never printed, never committed.
3. **Nobody signed out.** A request carrying a valid Firebase session
   cookie is verified with `firebase-admin` (Auth, not Firestore) and
   accepted read-only until it expires, at most 5 days. Built that way
   instead of exchanging it for a new session: it needs no write, and the
   next sign-in replaces it anyway.
4. Verification, password reset and email change: our own single-use
   tokens, sent by the emails that exist today. An old Firebase link reads
   as expired (a reset lasts an hour anyway). The old address gets
   `account.email_changed` in place of Firebase's undo mail.
5. Remove `@firebase/app` and `@firebase/auth` from the browser, and the
   session bootstrap (`/api/auth/bootstrap`): a cookie on the parent domain
   is enough once nothing lives in the browser's IndexedDB.
6. Update `docs/auth-and-security.md`, and mark obsolete the gotchas that
   only existed because of Firebase Auth: stale claims and
   `refreshSession()`, the subdomain bootstrap, the authorized-domain list,
   the action URL setting, enumeration protection's `auth/internal-error`.
7. After 30 days with no Firebase session exchanged and no rollback:
   remove `firebase-admin`, the Firebase env vars (and from the VPS), and
   **delete the Firebase project**.

**Risks:** a hash parameter wrong means nobody can sign in, so it is
rehearsed against exported staging users before cutover, and the Firebase
check stays as a fallback until every active user has signed in once.
Auth bugs are security bugs: the phase gets a /security-review before it
ships.

## Risks

| Risk | Effect | Mitigation |
| --- | --- | --- |
| A ported transaction loses a guarantee (double fulfilment, double top-up, two tenants with one slug) | Money or access wrong | Ported one at a time with its test, `UNIQUE` constraints where Firestore used marker documents, `test:capacity-race` against Postgres, an end-to-end purchase on staging |
| A tenant query misses its `tenant_id` filter | One tenant sees another's data | The data layer requires `tenantId`. A check script flags any query on a tenant table without it, in the spirit of `check:lock-coverage` |
| The Data API left on | Database readable from the internet | Phase 0 turns it off. RLS on every table anyway. A check in the deploy smoke test that the anonymous REST endpoint returns nothing |
| Backups never tested | A loss with no way back | A tested restore is a cutover requirement, not a follow-up |
| Supabase pauses the project | Whole app down | 15-minute cron activity. A restore from the dashboard if it ever happens |
| Supabase's free plan changes | Cost or a move | It is plain Postgres with our own dumps. A move is a restore and a new connection string |
| A long branch drifts from `main` | A hard merge, features missing from the port | Freeze new Firestore features while phases 3 and 4 are in flight, or port each one as it lands. Overflow billing is the one in progress now |

## Open questions

1. Where do backups go, and do you sign off on the credential and the
   PostgreSQL client tools on the VPS?
2. Overflow billing is mid-build. Finish it on Firestore first and port it in
   phase 4, or pause it until the migration is done? Recommendation: finish
   it first. Its phases are small, and the port then covers final code.
3. Is a feature freeze during phases 3 and 4 acceptable, and for how long?
