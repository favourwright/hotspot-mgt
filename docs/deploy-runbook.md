# VPS Deployment Runbook

Operational companion to `AGENTS.md`, which carries the hard rules and the
doc index. This file is the steps; `docs/deployment.md` is why they are shaped
this way.

The exact command sequence for deploying this app - written so another agent can follow it mechanically. For *why* it's shaped this way (the OOM incident, the port-8080 coexistence with Apache, etc.), see `docs/deployment.md` - this section is deliberately just the steps.

The production VPS (`193.123.183.184`) also runs two unrelated, still-live products (`mikhmon`, `globlinksadmin`) under Apache on port 80. **Never touch Apache, port 80, or anything under those two products.** Everything below only ever touches this app's own systemd service (`hotspot-mgt`) and the separate `wg-manager` service.

SSH key: `~/.ssh/ssh-key-2026-06-06.key`. Run everything below from the repo root on your own machine, not on the VPS.

## From GitHub Actions instead

`.github/workflows/deploy.yml` runs steps 0 to 4 below: Actions tab, **Deploy**,
**Run workflow** on `main`, action `deploy`. It is manual only and never runs on
push. It fails, before touching the VPS, on: a blank or a `.env.local`, a
`NEXT_PUBLIC_*` value that differs from the VPS, a name missing from the VPS
that is not in the workflow's `LOCAL_ONLY_VARS`, or `deps:check`. It no
longer runs `check:indexes`: that reads Firestore, which production stopped
using on 2026-12-04. A server-side value that differs is a warning, as with
`env:diff`. It swaps `next` only when the version changed, snapshots
`.next.prev`, then ships, restarts, matches `BUILD_ID` and runs
`scripts/deploy-smoke.sh`. Action `rollback` is step 2's rollback, with the
same caveats.

It does not do step 3 (still broken), step 5 onwards, the signed-in check,
or any `npm install` that `deps:check` asks for. The run summary lists them.

One-time setup, in a `production` GitHub Environment (Settings, Environments):

- `VPS_SSH_KEY`: a key used only by CI, its public half in
  `~ubuntu/.ssh/authorized_keys` on the VPS. Revoke it by deleting that line.
- `VPS_KNOWN_HOSTS`: `ssh-keyscan -t ed25519 193.123.183.184`, so a changed
  host key fails the run.
- `ENV_PRODUCTION`: the whole of `.env.production`. Update it whenever
  that file changes, or CI builds from the old values.
- Add yourself as a required reviewer if you want each run to wait for your
  approval, and limit deployment branches to `main`.

The manual steps below are still the reference, and still work.

## 0. Pre-flight (every time, before touching the VPS)

```bash
npx tsc --noEmit && npm run build
```

There are two local env files and no `.env.local`. `npm run build` reads
**`.env.production`** (live values); `npm run dev` reads
`.env.development.local` (test values). Same names in both. First check they
have not drifted, and that no `.env.local` has appeared to shadow them:

```bash
npm run env:check
```

A blank in `.env.production` is the dangerous direction: it builds clean,
passes every smoke test below, and the feature silently does nothing in
production. A `.env.local` is worse - it outranks `.env.production` in *every*
environment, so test values in it get baked straight into the deploy build.
`env:check` fails on either.

Then diff build-time env vars against the VPS - a mismatch here ships a client bundle pointed at the wrong URL/port, silently, in production:

```bash
grep "^NEXT_PUBLIC_" .env.production | sort > /tmp/local-vars.txt
ssh -i ~/.ssh/ssh-key-2026-06-06.key ubuntu@193.123.183.184 \
  "grep '^NEXT_PUBLIC_' /home/ubuntu/hotspot-mgt/.env.local | sort" > /tmp/vps-vars.txt
diff /tmp/local-vars.txt /tmp/vps-vars.txt && echo IDENTICAL
rm /tmp/local-vars.txt /tmp/vps-vars.txt
```

That diff covers `NEXT_PUBLIC_*` *values* only, because those are what gets
baked into the bundle. Server-side vars fail the opposite way - missing one
never breaks the build and never fails a smoke test, the feature just
silently does nothing - so compare the *names* too:

```bash
npm run env:diff
npm run env:push -- CRON_SECRET   # to add one, named explicitly
```

`env:diff` compares `.env.production`'s names against the VPS's `.env.local`,
because those are the two places a *live* value lives. A name present locally
but not on the VPS is either something that needs adding there or something
deliberately local-only (`CLOUDFLARE_API_TOKEN`). Decide which, every time -
"copy whatever is missing" is wrong here. Why, and what `env:push` does to the
remote file: `docs/deployment.md`.

Adding a server-side var needs a `systemctl restart hotspot-mgt`, but **not** a
rebuild - unlike a `NEXT_PUBLIC_*` value, which needs the full deploy below.

**Most new dependencies need nothing on the VPS.** This used to say that
any dependency added since the last deploy needed a separate `npm install`
there. That is not true, and acting on it would have meant installing five
packages that are still absent from the box while the features using them
run in production.

The deploy ships `.next/`, and the App Router bundles dependencies into
that output, client and server alike. Three kinds of package are not
bundled and genuinely have to exist in the VPS's `node_modules`:

- anything on Next's own default-external list (`firebase-admin`, `sharp`,
  `bcrypt`, `canvas` and about 75 others),
- anything named in `serverExternalPackages` in `next.config.ts`,
- native modules, which ship compiled binaries nothing can inline.

Today exactly one dependency qualifies, `firebase-admin`, and it is
already installed. Rather than re-deriving that by hand:

```bash
npm run deps:check
```

It classifies every dependency, names the ones that must be on the VPS and
why, checks which are actually there, and exits non-zero with the exact
targeted install command if any are missing. Run it whenever
`package.json` changed, and whenever `serverExternalPackages` did - adding
one line there silently converts a bundled package into one the next
deploy must install.

Worth the check rather than a rule of thumb, because the failure is silent
everywhere you would look: a missing externalised package does not fail
`npm run build`, does not fail the restart, and does not fail the smoke
tests in step 4. It throws `MODULE_NOT_FOUND` at runtime, on the one route
that touches it.

## 1. Build locally - never on the VPS

```bash
npm run build
```

Never run `npm run build` or `npm install` on the VPS itself. It caused a real outage once (956MB RAM, no swap at the time, the build hung and eventually took the whole VPS offline, requiring a hard reboot). This is the load-bearing reason the process looks like this at all.

## 2. Ship the build output

```bash
rsync -az --delete \
  --exclude 'cache' --exclude 'dev' --exclude 'turbopack' --exclude '*.map' \
  -e "ssh -i ~/.ssh/ssh-key-2026-06-06.key" \
  .next/ ubuntu@193.123.183.184:/home/ubuntu/hotspot-mgt/.next/
rsync -az -e "ssh -i ~/.ssh/ssh-key-2026-06-06.key" \
  next.config.ts ubuntu@193.123.183.184:/home/ubuntu/hotspot-mgt/next.config.ts
ssh -i ~/.ssh/ssh-key-2026-06-06.key ubuntu@193.123.183.184 \
  "find /home/ubuntu/hotspot-mgt/.next/server -name '*.map' -delete"
```

**`.next/node_modules` has to ship.** It holds one symlink,
`firebase-admin-<hash> -> ../../node_modules/firebase-admin`, and the server code imports
that hashed name. It used to be excluded here, which only worked while the VPS's old
symlink happened to have the same hash. If they differ, every route touching the database
returns 500 while the static pages stay 200. The rsync copies it as a symlink, so the
real package on the box is still what runs.

**Server source maps stay off the box.** They are about 59 MB and most hold the
original source with its comments, on a VPS shared with two other products. Nothing
needs them at runtime; the cost is minified stack traces in the journal. The `find`
is there because `--delete` skips excluded files, so maps from older deploys would
otherwise stay forever.

**`next.config.ts` has to ship too.** Headers are baked into the build, but
`next start` reads every other setting from the file on disk. The VPS copy went
stale when `git pull` broke, which is why production kept sending `x-powered-by`
long after `poweredByHeader: false` was committed.

**When the `next` version changes**, `.next/` must run on the same version. Never run
`npm install next@<version>` in the app directory, even with `--no-save`: npm
reconciles the whole tree against the VPS's stale `package.json`. A rehearsal on a
partial tree added about 800 packages and changed `firebase-admin` and `react`, the kind
of load on this box that the hard rule exists to prevent. `scripts/vps-swap-next.sh` runs npm in an empty folder
and copies across only what that produced. Run it before the rsync, with the versions
from `package.json`:

```bash
ssh -i ~/.ssh/ssh-key-2026-06-06.key ubuntu@193.123.183.184 'bash -s' -- <next> <react> \
  < scripts/vps-swap-next.sh
```

The running process keeps its loaded code until the restart in step 4, so keep the gap
to the restart short.

**Keep a way back.** Before the rsync, snapshot the running build. Hard links make this
instant and nearly free, and rsync replaces files rather than editing them, so the
snapshot stays intact:

```bash
ssh -i ~/.ssh/ssh-key-2026-06-06.key ubuntu@193.123.183.184 \
  "cd /home/ubuntu/hotspot-mgt && rm -rf .next.prev && cp -al .next .next.prev"
```

**To roll back**, while the Firestore rules have not been deployed:

```bash
ssh -i ~/.ssh/ssh-key-2026-06-06.key ubuntu@193.123.183.184 'bash -s' -- --rollback \
  < scripts/vps-swap-next.sh
ssh -i ~/.ssh/ssh-key-2026-06-06.key ubuntu@193.123.183.184 \
  "cd /home/ubuntu/hotspot-mgt && rsync -a --delete .next.prev/ .next/ && sudo systemctl restart hotspot-mgt"
```

If the deny-all rules are already live, redeploy the rules from the older commit too,
because the older build reads Firestore from the browser. Do not roll back past the
router credentials code once any password is encrypted
(`docs/auth-and-security.md`). Delete `.next.prev` and `~/.next-swap` once the new build
has run cleanly for a day.

## 3. Keep the VPS's source checkout in sync (best-effort, skippable)

```bash
ssh -i ~/.ssh/ssh-key-2026-06-06.key ubuntu@193.123.183.184 \
  "cd /home/ubuntu/hotspot-mgt && git fetch origin && git status --short"
```

If that shows local changes on the VPS, don't blindly `git pull` or `reset --hard` over them - diff each one against what's already committed upstream first (`git diff origin/main:<path> <path>` on the VPS) and only discard a file once it's confirmed byte-identical to what pulling would give you anyway. Then:

```bash
ssh -i ~/.ssh/ssh-key-2026-06-06.key ubuntu@193.123.183.184 \
  "cd /home/ubuntu/hotspot-mgt && git pull origin main"
```

**This step currently fails** (`could not read Username for
'https://github.com'`) and is safe to skip - `next start` only needs `.next/`
and `node_modules/`. Do not add a credential or deploy key to the VPS to work
around it without asking the user first. → `docs/open-items.md`

## 4. Restart and verify

```bash
ssh -i ~/.ssh/ssh-key-2026-06-06.key ubuntu@193.123.183.184 "
  sudo systemctl restart hotspot-mgt
  sleep 3
  sudo systemctl is-active hotspot-mgt
  sudo journalctl -u hotspot-mgt --no-pager -n 20
"
```

Confirm the deployed build is actually the one you just built:

```bash
diff <(cat .next/BUILD_ID) \
     <(ssh -i ~/.ssh/ssh-key-2026-06-06.key ubuntu@193.123.183.184 "cat /home/ubuntu/hotspot-mgt/.next/BUILD_ID") \
  && echo MATCH
```

External smoke test - the app is served over **HTTPS on `ogawifi.online`** only. Port 8080 now just 301s there, and port 80 is Apache's and must never be touched:

```bash
curl -s -o /dev/null -w "%{http_code}\n" https://ogawifi.online/
curl -s -o /dev/null -w "%{http_code}\n" https://ogawifi.online/onboarding
curl -s -o /dev/null -w "%{http_code}\n" https://ogawifi.online/auth
# Reads Firestore through firebase-admin, so it fails when the server cannot load it.
# Every check above can stay 200 while this one is 500.
curl -s -o /dev/null -w "%{http_code}\n" "https://ogawifi.online/api/auth/check-slug?slug=deploy-check"
# A tenant subdomain, which exercises the wildcard cert and proxy.ts routing:
curl -s -o /dev/null -w "%{http_code}\n" https://superadmin.ogawifi.online/
```

A deploy isn't done until `BUILD_ID` matches and every one of those returns `200`.

**Any deploy can be done behind maintenance mode** (`npm run maintenance --
on|off|status`, `vps/maintenance/README.md`) when it must not serve a half-way
state, such as a data migration: check the new build from the VPS on
`127.0.0.1:3000`, then turn maintenance off and run the external checks.

Nothing above signs in, and development shares the live Firebase project, so the
flows that depend on `/api/auth/me` and `/api/voucher/*` need a person, once, after
any change to them: sign in as an owner (lands on the dashboard, name in the nav)
and as a customer (`/my-vouchers` lists vouchers, a voucher page shows the login).

## 5. Firestore rules/indexes - separate from the app deploy, only when they changed

**Obsolete since the move to Postgres (2026-12-04).** Do not run anything in this
step: production no longer uses Firestore, which stays read-only and untouched until
it is deleted. Kept until then for the record.

**The rules deny the client SDK everything, so deploy them after an app build that
does not use it.** Browsers on an older build lose voucher pages until they reload.

**If this deploy touches any Firestore query, check its index first:**

```bash
npm run check:indexes
```

A query that gains a `where` on a field it already orders by needs a
composite index, and **nothing in the build catches a missing one**: `tsc`
passes, `npm run build` passes, every test passes, and it fails at runtime
with `9 FAILED_PRECONDITION` on the one page that runs it. It has shipped
twice - once taking `/admin/users` down completely, once leaving the
transactions email lookup broken from the day it shipped until somebody
happened to paste an email into it. `check:indexes` runs every query shape
the app uses against the live project and names the call site of any that
has no index.

```bash
firebase deploy --only firestore:rules,firestore:indexes
```

A newly added composite index can take a moment to finish building after this returns - a query depending on it will fail with an explicit "index is currently building" error until then, not silently misbehave. Re-run `npm run check:indexes` after the deploy to confirm it finished.

## 5b. Addon paywalls - only when adding or pricing one

**Pricing an addon takes the feature away from everyone already using it.**
Entitlement resolution fails closed, so the moment an addon stops being free,
every tenant without an entitlement loses whatever it gates. This has already
caused one live outage: pricing `captive-portal` left a venue's wifi customers
unable to sign in or buy vouchers, with nothing in the UI saying why.

Before changing an addon from free to paid, always:

```bash
npm run addons:seed -- --target production --grandfather
```

That grants a permanent entitlement to tenants already using the feature, so
charging starts with new customers instead of taking something away. The plain
`npm run addons:seed -- --target production` is the safe-by-default version and creates any
unconfigured addon as **free**, which is what keeps the deploy that introduces a
gate from being the thing that breaks production.

After touching `lib/entitlements.ts`, run the grace-window table:

```bash
npm run test:entitlements
```

Full workflow for adding a new addon, including why the key list is in code and
not in the database: `docs/addons.md`.

## 5c. Scheduled jobs - only when adding one

**Deploying a new cron job schedules nothing.** The runner is an external
cron-job.org account that no part of this repo can see or configure, so a job
added to `CRON_JOBS` sits there unrun until the user adds the entry by hand.
Give them the exact details to paste: the URL
(`https://ogawifi.online/api/cron/<job>`), the method, the schedule, and the
`x-cron-secret` header - it is a **header**, not `Authorization: Bearer`,
which has already been got wrong once and returns a bare `{"error":"Not found"}`.

The systemd units in `deploy/` are a kept fallback and are **not** installed.
Before concluding a job is broken, check it actually ran:

```bash
ssh -i ~/.ssh/ssh-key-2026-06-06.key ubuntu@193.123.183.184 \
  "sudo grep -h '/api/cron' /var/log/nginx/access.log | tail -20"
```

A failing job returns 200 and alerts nobody, by design. → `docs/cron-jobs.md`

## 5d. Login secrets - once, before the deploy that ships Better Auth

Sign-in is Better Auth (`lib/auth.ts`). A production server without
`BETTER_AUTH_SECRET` refuses to start its auth, so set these **before** that
deploy, each with the user's sign-off like any credential:

1. `BETTER_AUTH_SECRET`: `openssl rand -base64 32`, into `.env.production`
   only (development has its own). Changing it later signs everyone out.
2. `FIREBASE_HASH_SIGNER_KEY`, `FIREBASE_HASH_SALT_SEPARATOR`,
   `FIREBASE_HASH_ROUNDS`, `FIREBASE_HASH_MEM_COST`: Firebase console,
   Authentication > Users > the menu > Password hash parameters. Into both
   env files (the same project's values). Without them no imported account
   can sign in.
3. `npm run env:check`, then `npm run env:push -- BETTER_AUTH_SECRET
   FIREBASE_HASH_SIGNER_KEY FIREBASE_HASH_SALT_SEPARATOR FIREBASE_HASH_ROUNDS
   FIREBASE_HASH_MEM_COST`.
4. Import the accounts, in the same window as the database copy:
   `firebase auth:export <file outside the repo> --format=json --project hotspot-mgt`,
   then `npm run auth:import -- --target production <file> --dry-run`, the
   same without `--dry-run`, and delete the file. It holds every password
   hash.
5. After the deploy: sign in with an account that existed before (its hash
   is replaced on the way), sign out, and check `/api/auth/me` answers
   `data: null`.

Firebase's action URL setting no longer matters: every account link is ours.

## 5e. Overflow billing rollout - once, after the deploy that ships it

Overflow billing (`docs/billing-and-payments.md`, "Overflow billing") ships in one
deploy and is rolled out afterwards by switches, in this order. **Each step waits for the
one before it to look right.** Nothing here charges anyone until step 9, and then only
tenants who have been sent the notice: it starts overflow for them at once.

What changes on deploy day with no switch: plan changes charge an upgrade the
difference for paid time left and book a cheaper plan for when it runs out, and each sale
stores the commission rate it was split at. If plan changes misbehave, switch off "Charge
upgrades, book downgrades" at `/superadmin/config`: new requests move at once as before.

1. **Indexes.** Step 5 above: `npm run check:indexes`, then
   `firebase deploy --only firestore:rules,firestore:indexes`, then `check:indexes` again
   until the seat index (`customers`: `seatHeld`, `lastPurchaseAt`) and the reconcile
   index (`payments`: `commissionBasis`, `createdAt`) have finished building.
2. **Emails.** At `/superadmin/emails`, switch on `owner.plan_change_scheduled` and
   `owner.plan_changed` now. Leave the four `owner.overflow_*` emails off until step 6.
3. **Watch a week.** No split-mismatch alerts. A plan change or two behaves as the
   settings dialog said it would.
4. **Overflow fees on plans.** At `/superadmin/billing-plans`, give each capped plan its
   overflow fee. The editor refuses one below the PAYE rate.
5. **Seats, then recording.** `npm run seats:backfill`, read its report, then
   `npm run seats:backfill -- --apply`. Only then set Overflow billing to **Recording** at
   `/superadmin/config`. Leave it two to four weeks; `/superadmin/overflow` should show
   seats matching active customers for every business within its limit.
6. **Terms of service and tax.** The terms must allow a fee change with notice (overflow
   is on by default after it). Settle VAT and invoicing with an accountant. Then switch on
   `owner.overflow_notice`, `owner.overflow_statement`, `owner.overflow_approaching` and
   `owner.overflow_reached`.
7. **Charging.** Set Overflow billing to **Charging**. From then, overflow starts for a
   business by itself the first time it is full and a new customer tries to buy: that
   customer is let in as its first sale beyond the limit, and the owner is emailed
   (`owner.overflow_notice`), so the emails in step 6 have to be on first. Nothing is sent
   by hand.
8. **Your own business first, if you can.** Fill an internal tenant to its limit and buy
   past it with real money: check the split, the ledger, the "Beyond limit" badge and
   `npm run overflow:reconcile -- --target production`.
9. **From then,** run `npm run overflow:reconcile -- --target production` daily (it exits 1 on any disagreement),
   and check `/superadmin/overflow`, a read-only view of who is being charged.

To stop charging at any point: **Suspended**, never Off. Suspended keeps everyone who was
selling beyond their limit selling, at their usual rate; Off would turn them back into a
hard cap overnight.

## 5f. The payment outage alert - once, after the deploy that ships it

At `/superadmin/emails`, switch on `platform.payment_start_failing`. Like every new
email it ships off (`docs/emails.md`), and until it is on, a payment provider outage is
only `[alert]` lines in the journal. Send yourself the test send from the same page
first: the sending account has been hitting its daily limit (2026-11-28 onwards), and an
alert that cannot be delivered is no alert.

## 5h. Schema migrations - before the deploy that needs them

A new file in `drizzle/` must be applied **before** the build that uses it goes live:
drizzle's `select()` names every column in the schema, so a build that knows a column
the database does not have fails every read of that table. Adding nullable columns is
safe for the build still running, so migrate first, then deploy:

```bash
npm run db:migrate -- --target production
```

**The "By location" card, once, after the deploy that ships it**: the nightly job
stores each day's breakdown from then on, and until a month's older days have one the
card counts that month live (two queries per view, correct either way). To fill them,
`npm run stats:backfill -- --target production --from=2026-01-01` (a dry run, the
twelve months Reports offers, to 2026-12), read it, then again with `--apply`. Safe to repeat.

**Payments amount sort and plan filter (`0024_payments_amount_sort`,
`0025_payments_plan_filter`)**: one index each on `payments`, (tenant, amount, date) for
the Amount sort and (tenant, plan, date) for the plan filter on Transactions. Nothing
reads them by name, so they can go before or after the deploy; without them both are
only slower. Built with a
plain `CREATE INDEX`, which blocks writes to `payments` while each builds: seconds at
today's size, but apply it outside a busy evening.

**Signup origin (`0023_users_signup_origin`)**: three nullable columns on `users` and an
index, with foreign keys to `tenants` and `locations`. Ships with the same build as 0022;
apply both, then deploy (signup writes the new columns).

**Users last seen (`0022_users_last_seen`)**: adds `users.last_seen_at`, two indexes, and
seeds the column from current sessions and each account's latest payment. Required by the build that ships `/superadmin/users`:
every request reads the column, so migrate first, then deploy, or nobody can sign in. The
indexes are on `users`, which is small; the write lock is momentary.

**Location filter indexes (`0021_location_filter_indexes`)**: two plain indexes,
`(tenant_id, location_id, created_at)` on `payments` and on `voucher_batches`, for the
location filter on Transactions and the Generate codes list. Nothing breaks without them,
the filter is only slower, but migrate first, then deploy, as usual. Each `CREATE INDEX`
blocks writes to its table while it builds, so run it outside a busy hour.

**Location link keys (`0019_location_public_key`)**: adds `locations.public_key` and fills it
for every existing location in the same migration. Migrate first, then deploy. The
first router-health pass after the deploy rewrites every installed portal once
(`PORTAL_PAGES_VERSION` 4), which is what sends each router's location to the portal;
until a router has had that pass, its visitors see the location step instead of plans
when the tenant has more than one location.

**A fixed payment fee for tenants who bear it (`0020_pending_purchase_tenant_fee`), once**,
in this order. From this deploy, a tenant on a "Tenant bears the payment fee" plan is
charged the payment fee rate at checkout instead of Monnify's real fee
(`docs/billing-and-payments.md`), so the rate must be right first:

1. `npm run sale-fees:report -- --target production`: Monnify's real fees by sale amount
   and how far the current rate is from them. The defaults are Paystack's figures.
2. Set the rate's figures at `/superadmin/config` (the processing fee section; its
   figures apply whether or not passthrough is on) from that report, and run the report
   again until the gap is small.
3. Tell the tenants on fee-bearing plans the rate they will be charged (the plan card
   shows it from this deploy).
4. `npm run db:migrate -- --target production`, then deploy as usual.

After that, the platform digest flags the rate if it drifts more than 10% from Monnify's
fees over 30 days.

**The provider's fee on sales (`0015_sale_provider_fee`), once**, in this order:

1. Knomad Pay deployed with `feeKobo` on charges (its repo; client 0.4.0 published).
   Before it, nothing breaks: the fee simply stays null.
2. `npm run db:migrate -- --target production`, then deploy this app as usual.
3. `npm run sale-fees:backfill -- --target production` (a dry run), read the counts, then
   again with `--apply`. Sales from before Knomad Pay are skipped. After that,
   `payment-reconcile` keeps the last week filled in by itself.

## 5g. Cutover: Firestore to Postgres and Better Auth - once

The one-time move of `docs/plans/supabase-migration.md` (phases 5 and 7).
About 20 minutes, at a quiet hour, with the user's go-ahead for that hour.
Before the window: steps 0 and 1 above (env check, `deps:check`, the
`NEXT_PUBLIC_*` diff, a clean local build) and `npm run db:check -- --target
production` against the still-empty production database.

1. **Maintenance on.** `npm run maintenance -- on` (it fails unless the site
   then answers 503). Routers keep working; buying and dashboards pause;
   webhooks and cron calls get the 503 and retry. From here nothing writes
   Firestore.
2. **Copy the data**, once, about 2,400 Firestore reads:
   `npm run pg:copy -- --target production`. It refuses a non-empty target,
   writes in one transaction and runs three checks. **Any failure: stop,
   `npm run maintenance -- off`, and you are still on Firestore**, nothing lost.
3. **Copy the logins.** A fresh export (anyone who signed up since a
   rehearsal is in it), outside the repo:
   `firebase auth:export <file> --format=json --project hotspot-mgt`, then
   `npm run auth:import -- --target production <file> --dry-run`, the same
   without `--dry-run`, and delete the file. The dry run also counts logins
   with no profile yet; those get one at their first sign-in.
4. **Push the new server values** (step 5d):
   `npm run env:push -- DATABASE_URL BETTER_AUTH_SECRET FIREBASE_HASH_SIGNER_KEY FIREBASE_HASH_SALT_SEPARATOR FIREBASE_HASH_ROUNDS FIREBASE_HASH_MEM_COST`.
   It restarts the old build, which ignores them.
5. **Deploy** the build: steps 2 to 4 above, except that the external curls
   now answer 503. Check the new build from the VPS itself instead:
   ```bash
   ssh -i ~/.ssh/ssh-key-2026-06-06.key ubuntu@193.123.183.184 '
     for p in / /auth /onboarding "/api/auth/check-slug?slug=deploy-check" /api/auth/me; do
       printf "%s %s\n" "$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:3000$p")" "$p"
     done'
   ```
   Every line 200, and `BUILD_ID` matches. **Up to here, rollback is
   redeploying the previous build and `maintenance off`: nothing is lost.**
6. **Maintenance off**, `npm run maintenance -- off`, then the external curls
   of step 4, all 200.
7. **A person checks:** sign in with an account from before (its Firebase
   hash is replaced on the way), as owner and superadmin; one real purchase
   on a test location with a real router.
8. **Watch** the first `payment-reconcile` and `router-health` ticks in
   `journalctl -u hotspot-mgt`. Reconcile picks up any payment made during
   the window.

After step 6, new writes exist only in Postgres. Rolling back then needs
`npm run pg:copy-back` for the rows written since: a decision, not an
emergency. Firestore stays untouched and read-only for 30 days either way.

## 6. WireGuard manager - separate from everything above, only when `vps/wg-manager/app.py` changed

```bash
python3 -m py_compile vps/wg-manager/app.py   # catch a syntax error before it reaches the VPS
scp -i ~/.ssh/ssh-key-2026-06-06.key vps/wg-manager/app.py ubuntu@193.123.183.184:/opt/wg-manager/app.py
ssh -i ~/.ssh/ssh-key-2026-06-06.key ubuntu@193.123.183.184 \
  "sudo systemctl restart wg-manager && curl -s http://127.0.0.1:51821/health"
```

`config.json` on the VPS (`/opt/wg-manager/config.json`) is **not** in the repo and is copied by no step here - it holds the shared secret and the tunnel subnet. Changing the tunnel subnet means changing it in three places that must agree: this file, the VPS interface's own address, and `PlatformConfig.wireguard.tunnelSubnet` in Firestore. A mismatch doesn't error - it provisions routers that silently can't be reached. See `vps/wg-manager/README.md`.

Restarting this service does not drop any live WireGuard tunnels - those are a kernel-level (`wg`/`wg-quick`) construct, independent of whether this small Flask wrapper around it happens to be running.

## Domain, DNS and TLS - not part of a deploy

Nothing in a routine deploy touches any of this. Two things to know before you
edit anything near it:

- **`NEXT_PUBLIC_APP_URL` is the single source of truth for the root domain.**
  `proxy.ts` (subdomain routing), `lib/server-auth.ts` (session cookie
  `Domain`) and `lib/hotspot-portal.ts` (the walled garden) all derive from
  it. Changing it is a rebuild, not a restart. It is set in `.env.production`
  (live) and `.env.development.local` (local), never in a `.env.local`.
- **Changing the domain means reinstalling the captive portal on every
  router**, because each one carries a walled-garden allow-list naming the old
  domain. DNS and nginx alone will not do it.

Full setup, Cloudflare token scopes, certbot and the nginx vhost:
`docs/domain-and-tls.md`.

> Renewal was repaired on 2026-10-23 (new scoped Cloudflare token,
> `certbot renew --dry-run` passing end to end). The first unattended
> renewal is due early December; confirm the served certificate's dates
> change, because HSTS `max-age` is held at one day until it does.
> → `docs/open-items.md`
