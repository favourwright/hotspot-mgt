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
Firebase Auth stays where it is.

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
| Auth | Stays on Firebase Auth | Custom claims, session cookies, the action-link rewrite and the reset fallback are a lot of earned behaviour. All database access is server-side, so the database never needs to know about the auth provider |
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

Rules the port follows:
- **A table moves when every reader and writer of it moves**, never one
  module at a time, or the app reads one database and writes the other.
  A read of a table that has not moved yet stays on Firestore, marked
  `pg-port: moves with <table>`; `grep -rn "pg-port:"` lists what is left.
- **Parity before moving on:** each ported read is compared with the
  Firestore version from `main` on a fresh copy of production, and each
  write is exercised on staging.
- **Reads go through `parseRow`** (lib/db-rows.ts): null where the schema
  wants absent, and ISO strings back to Dates inside jsonb.
- **Locking replaces optimistic transactions:** `SELECT ... FOR UPDATE` on
  the rows a check reads, as in `redeemCoupon`. Races are proved on staging
  with real concurrent connections; PGlite (scripts/test-db.mts) is for
  everything else.
- **New ids** come from `newId()`, in Firestore's 20-character shape.
- A field the code writes but no document has yet (so the inventory could
  not see it) shows up as a type error on the ported write; add the column
  then. Found so far: `entitlements.renewalNotifiedFor`.

Docs to update when this lands: `scripts/seed-addons.mts` now needs
`--target` (docs/addons.md, runbook step 5b).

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
