# Overflow billing: implementation plan

Status: phases 0 to 4 built 2026-11-29, none deployed (the user deploys once, after phase 5, and stages the rollout with switches); phase 5 not started.

## Objective

A tenant on a capped monthly plan who reaches `maxCustomers` today can only
upgrade or move wholly to pay-as-you-earn (PAYE). This adds a third outcome:
they stay on their monthly plan and only the customers beyond the limit are
charged the PAYE-style commission, automatically, until active customers drop
back within the limit or the tenant upgrades. Customers within the limit are
untouched.

1. A full tenant keeps selling instead of turning customers away, with no
   action needed from them.
2. The platform earns from that growth, as commission taken in the sale.
3. Tenants are told clearly, before and while it happens.
4. Plan changes stay fair to what they already paid, and the design does not
   create long-term entanglement.

## Principles

- **Decide once, at checkout, and store it.** One pure function decides seat
  or overflow and the rate, in `/api/purchase/initiate`. The decision is saved
  on `pendingPurchases` and `Payment`; verify, receipts, transactions, the
  ledger and statements read the stored decision and never recompute it.
- **Commission is taken in the sale, never invoiced later.** It rides the
  Knomad Pay split like PAYE does, so it can never become unpaid debt.
- **Seats are stored data, freed lazily.** A seat counts only while its
  holder's `lastPurchaseAt` is inside the 30-day window. No cron.
- **When unsure, err in the tenant's favour.** A failed or inconsistent
  classification sells at the plan rate, is logged and counted. Never refused,
  never overcharged.
- **Never charge terms the tenant did not accept.** Rate and limit are
  snapshotted with an acceptance record; plan edits reach a tenant only by
  re-acceptance.
- **Every overflow kobo is in the ledger**, as its own kind, written in the
  same batch as the payment.
- **One switch can suspend it** without returning anyone to a hard cap.
- **Generated codes stay outside it entirely.** They are bounded by their own
  allowance and credits, never create a `TenantCustomer`, and never count
  against `maxCustomers`, so a tenant at their customer limit can keep
  generating and selling them as today. Overflow adds no check to generation
  or activation: they never take a seat and never carry commission. The only
  thing that stops generation is the billing lock, as now.

## Found while scoping

- **A false split-mismatch alert is possible today.** Initiate splits with the
  tenant's `platformFeePercent` at that moment; verify
  (`lib/voucher-fulfilment.ts:406`) re-reads it later. A plan change mid-checkout
  makes them disagree. Fixed by phase 1 regardless of overflow.
- **A seat hold cannot be a `TenantCustomer` document.** Having one exempts a
  buyer from `maxCustomers`, so creating it at initiate would let anyone past a
  full tenant by abandoning a checkout. Holds get their own collection.
- **Upgrade then downgrade inside one period is free today**, because nothing
  is prorated and the new fee starts at the next payment. Phase 0 closes it.

---

## Phase 0: Plan changes that charge fairly

Built: `planChangeTiming` (lib/plan-change.ts), `lib/plan-change-apply.ts`, the
`plan_change` billing charge, the owner route's GET preview, PATCH and DELETE,
the dialog and the settings notice. `test:plan-change`, `test:plan-change-apply`.
After deploying: switch on `owner.plan_change_scheduled` and `owner.plan_changed`
at `/superadmin/emails`, and run `npm run check:indexes`.

Goal: close the upgrade-then-downgrade gap, and stop a mid-month move to PAYE
wasting a fee already paid.

| Move | Takes effect | Money |
| --- | --- | --- |
| Upgrade between paid plans, with paid time ahead | When the top-up is paid | `(newFee - oldFee) x days left / 30` now; billing date unchanged |
| Upgrade while owing, or during a full waiver or trial | Immediately | Nothing now; next payment at the new fee (as today) |
| Downgrade, move to PAYE, or move to free, with paid time ahead | At `nextBillingDate` | None |
| Downgrade with no paid time ahead | Immediately | As today |

Build:

- Pure `planChangeTiming()` in `lib/plan-change.ts`.
  Below a floor (about N100, or under a day left) the upgrade is free and
  immediate.
- New billing charge kind `plan_upgrade` (`lib/billing-charges.ts`). The plan
  switch happens in the transaction that flips the charge to `applied`, with
  its revenue entry (`source: plan, kind: upgrade`). `payment-reconcile` picks
  it up like any billing charge.
- `Tenant.scheduledPlanChange { planId, effectiveAt, requestedAt,
  acceptFrozenLimits }`, applied by one `applyDueScheduledPlanChange(tenantId)`:
  - called from the existing `plan-fee-due` job (no new cron to register);
  - called first inside `getPlanFeeState` and the billing-lock resolver, so a
    tenant whose PAYE move is due is never asked for, or locked over, the old fee;
  - cleared by an upgrade or a cancel button.
- `PATCH /api/admin/billing/plan` answers "applied", "checkout needed" or
  "scheduled for <date>". The superadmin route stays immediate, through the
  same apply function.
- **PAYE move pending while overflowing** (gotcha): a tenant who chose PAYE at
  period end must not pay a higher overflow rate meanwhile. Either offer
  "switch now", explicitly forfeiting the paid days left, or charge the lower of
  the two rates while the change is pending. Decide before phase 4.
- **A scheduled downgrade that lands below current usage** starts overflow
  immediately: the scheduling email and dialog name the expected cost.
- Emails `owner.plan_change_scheduled`, `owner.plan_changed`, following the
  call-site rules in `docs/emails.md`. They ship switched off: add them to the
  go-live checklist.

Settled: there are no yearly plans, so proration uses the 30-day
`PLAN_INTERVAL_MS`. If one is ever added, proration must use the paid
period's real length.

Tests: extend `test:plan-change` (proration boundaries, floor, upgrade while
owing, upgrade during a waiver, scheduled change applied before a lock is
decided, upgrade then scheduled downgrade then upgrade).

Exit: a test tenant walks every row of the table in staging.

## Phase 1: Per-sale commission rate

Built: `agreedCommission` (lib/charge-authority.ts), stored on
`pendingPurchases` and `Payment`.

Goal: the rate a sale was split at is stored with it. No behaviour change.

- `PendingPurchase` gains `platformFeePercent` and `commissionBasis: "plan"`
  (later `"overflow"`); initiate writes them.
- Verify uses `pending.platformFeePercent`, falling back to the tenant only for
  pre-deploy records (they age out in 90 days).
- `Payment` records both fields.
- **Every fulfilment path reads the stored rate** (gotcha): the
  `paymentReviews` and superadmin override path included, or the recompute bug
  returns there.

Tests: extend `test:fulfilment-ledger`: a rate change between initiate and
verify raises no mismatch and the ledger entry is right.

Exit: a week in production with zero split-mismatch alerts. Ships alone.

## Phase 2: Seats, in shadow mode

Built: `lib/overflow.ts` (rules), `lib/customer-seats.ts` (`decideOverflow`, holds,
refusal tally), `applyCustomerBookkeeping` in fulfilment, `overflowFeePercent` in the
plan editor with `assertOverflowRates`, the shadow switch at `/superadmin/config`,
`npm run seats:backfill`, the seat index. `test:overflow-classify`, `test:seat-race`.

Deliberately left for phase 3, because nothing writes them until a tenant accepts:
`Tenant.overflow` (the snapshotted rate and limit) and `billingTermsLog`. Shadow mode
reads the plan's live `overflowFeePercent` and `maxCustomers`, which is harmless while
nothing is charged; phase 4 must read the snapshot (gotcha 1). `overflowBilling` has
only `off` and `shadow`: `live` and `suspended` arrive with phase 4, so they cannot be
switched on by mistake. The cash-ratio baseline needs no code: `cashSaleKobo` is
already summed per tenant.

Go-live: deploy, deploy `firestore.indexes.json` and wait for the seat index to build,
`npm run check:indexes`, `npm run seats:backfill` then `-- --apply`, then switch shadow
on.

Goal: real classification on real sales while every split stays as today.

Decide before starting (see Decisions): what overflow is measured on (#1).

Schema:

- `BillingPlan.overflowFeePercent: number | null` (null = hard cap).
  **The plan editor refuses a value below the PAYE plan's rate** (gotcha): any
  lower and the cheapest plan plus overflow undercuts PAYE for nearly everyone.
  Same reasoning for a free plan with a customer limit: decide whether it may
  have overflow at all.
- `Tenant.overflow: { feePercent, maxCustomers, mode: "overflow" | "hard_cap",
  startsAt }`, snapshotted from the plan.
  - **`maxCustomers` is snapshotted here** (gotcha): plan limits are read live
    (`docs/data-model.md`), so tightening a plan's limit would otherwise be an
    unannounced price rise for every tenant on it. Overflow reads the
    snapshot. The plan editor warns when a limit drops on a plan that has
    tenants, and a lower limit follows the addon-pricing rule (runbook step
    5b): grandfather existing tenants first.
- `tenants/{id}/billingTermsLog/{autoId}`: append-only acceptance history
  `{ version, mode, feePercent, maxCustomers, acceptedAt, acceptedBy, source }`
  (gotcha: a single field on the tenant is overwritten by the next toggle, and
  a dispute needs the record for that month). Never deleted.
- `TenantCustomer.seatHeld: boolean`.
- `tenants/{id}/seatHolds/{uid}` with `expiresAt` = the 30-minute checkout
  window.
- `PlatformConfig.overflowBilling: "off" | "shadow" | "live" | "suspended"`.

Classification: pure `classifySale()` from limit, seats in use, live holds,
whether the buyer holds a live seat, mode and rates, returning `plan`,
`overflow` or `refuse` plus whether to hold a seat. Unlimited is always `plan`.

Claiming:

- A buyer already holding a live seat skips everything.
- **The lock is taken only near the limit** (gotcha): Firestore sustains about
  one write per second per document, and a campus or event burst would queue
  every new buyer behind one lock. Far from the limit (seats plus holds below
  limit minus a margin, say 20) room is certain and no lock is needed; within
  the margin, claim under `capacityLocks/customerSeats` as `createWithinCapacity`
  does.
- Fulfilment turns the hold into `seatHeld: true` and deletes it. A late
  payment is honoured at its decided rate even if the hold expired, which can
  briefly put a tenant one seat over, in their favour.
- A freed seat goes to whoever checks out next.

Shadow behaviour:

- Splits unchanged. `Payment.overflowDecision { basis, feePercent,
  wouldBeCommissionKobo }` recorded.
- `noteCustomerLimitRefusal` also counts refusals per tenant per month: on a
  hard-capped tenant, the turned-away customers are the overflow demand.
- **Measure quota cost** (gotcha): each first purchase in the window adds about
  3 to 4 writes and a couple of reads. Project it against Spark's daily limits
  from shadow data; this may be the trigger to move to Blaze.
- **Measure the account-per-person gap** (gotcha, Decision #1): count accounts
  buying many `intent: "fresh"` codes a month, since one account buying for
  others holds one seat.
- **Baseline cash sales** (gotcha): record each tenant's cash-to-online ratio
  now, so a shift to generated codes after overflow starts is visible.

Backfill: `npm run seats:backfill` (dry run unless `--apply`, idempotent):
seats to currently active customers, earliest first, up to the limit. Run
straight after the deploy.

Indexes: the seat count (`seatHeld ==`, `lastPurchaseAt >=`) is an
aggregation: declare it `aggregate` in `check:indexes`. New queries follow the
runbook.

Tests: `test:overflow-classify` (limit 0, 1, N, unlimited, lapsed returner,
holds at the boundary, the lock margin); `test:seat-race` on the emulator (ten
new buyers, one seat, one winner, no `TenantCustomer` at initiate); hold
expiry. Plus a real burst test against staging, since the emulator does not
show per-document write limits.

Exit: two to four weeks of shadow data, and seat counts match active-customer
counts for every tenant.

## Phase 3: Disclosure and choice

Goal: everything a tenant sees and agrees to. No money moves.

Built: `Tenant.overflow` and `billingTermsLog` (lib/overflow-terms.ts),
`tenantOverflowState` and the tenant-facing sentences (lib/overflow.ts), carrying
terms through every plan change (`writePlanChange`), the owner's choice
(`PATCH /api/admin/billing/overflow`, `OverflowChoice`), the overflow line in the
change-plan dialog, `owner.overflow_notice` and `owner.overflow_statement` (written,
not sent), the generated-codes note in the hard-cap limit emails and banner, and
`commissionBasis` in the public API. Also the phase 0 escape hatch,
`PlatformConfig.fairPlanChanges`. `test:overflow-classify`, `test:plan-change-apply`.

Moved to phase 4, because each only means anything once overflow charges: one count
everywhere (seats instead of active customers), the overflow-mode versions of the
approaching and reached emails, the overflow badge and the "this month vs the next
tier" card. The per-sale payout needed nothing: Transactions and `owner.voucher_sold`
already show the tenant's share. Plan cards on the pricing page and onboarding move
to phase 5 with signup acceptance. Still open, and not code: tax and invoicing (below).

- **One count, everywhere** (gotcha): once overflow is live, the usage panel,
  the 80% warning, the reached and reminder emails and the downgrade check all
  read seats, not `getActiveCustomerCount`. Two numbers for one limit is the
  drift `lib/plan-usage.ts` exists to stop.
- Wording once, in `lib/plan-limit-catalog.ts` (an overflow variant of
  `maxCustomers`), read by plan cards, `whileOver`, the usage panel and the
  emails; `test:plan-usage` pins it.
- Owner setting: "When I reach my customer limit: keep selling, X% on extra
  customers / stop taking new customers". Saving appends to `billingTermsLog`.
- Emails: approaching and reached rewritten per mode; new
  `owner.overflow_notice` (announcement with their own shadow numbers) and
  `owner.overflow_statement` (monthly). Financial, so not mutable; shipped
  off, switched on at `/superadmin/emails`. `test:email-content` covers them.
- **Per-sale payout shown** (gotcha): the same voucher now pays the tenant
  different amounts, which reads as short payment against Monnify alerts. Show
  the tenant's share per sale in Transactions and in `owner.voucher_sold`; an
  overflow badge; a "this month's overflow vs the next tier" card from the
  ledger.
- If payments appear in the public API or webhook payloads, `commissionBasis`
  goes through `lib/api-schemas.ts` and `test:api-docs`, never hand-written.
- Portal unchanged for buyers; the "not accepting new customers" message
  appears only in hard-cap mode.
- **Point a full tenant at generated codes.** In hard-cap mode, the reached
  and reminder emails and the customer-limit notice say that generated codes
  still work for new customers, since they do not count against the limit.
  Worded by what the tenant can actually do: with allowance or credits left,
  link to generating a batch; with generation available but nothing left,
  link to buying credits; without generation at all, say it exists as an
  option. The wording lives in the catalog with the rest, and
  `test:email-content` covers each case.
- **Tax and invoicing** (gotcha): confirm with an accountant whether VAT
  applies to platform commission and whether the monthly statement must be a
  formal invoice, before the statement email is written.

## Phase 4: Live, tenant by tenant

Built: `overflowBilling` gains `live` and `suspended`; eligibility sells beyond the limit
for a live tenant; the split at the snapshotted rate (`chargedCommission`), capped by a
booked PAYE move; `commission / overflow` on the ledger; one count in seats for the usage
panel, banner, limit emails (`owner.overflow_approaching`, `owner.overflow_reached`) and
downgrade warning; the month tally in fulfilment's bookkeeping; the notice
(`lib/overflow-notice.ts`) and `/superadmin/overflow`; the statement from `plan-fee-due`;
the "Beyond limit" badge; this month against the next plan on the settings card;
`npm run overflow:reconcile`. `test:overflow-live`, `test:overflow-classify`.

Defaults taken: 30 days' notice; lapsed customers returning while full are overflow;
overflow applies during trials; a booked PAYE move charges the lower rate; no new cron.

1. Internal tenant first: real sales, check splits, ledger and statement end
   to end.
2. Announce: email and in-app banner with their numbers ("23 sales last month,
   about N4,100, or Growth for N15,000"); `overflow.startsAt` = announcement
   plus the notice period.
3. From `startsAt` classification changes the split.
4. Ledger kind `commission / overflow`.
5. **Refunds** (gotcha): a refunded overflow sale is a negative entry of the
   same kind, with the commission recovered from the split. The seat is not
   freed.
6. `npm run overflow:reconcile` daily: every overflow `Payment` has a matching
   ledger entry, and no tenant exceeds their limit by more than the expected
   one seat.
7. Superadmin view of each tenant's seats, limit and month-to-date overflow.
8. **Watch the cash ratio** against the phase 2 baseline (gotcha): generated
   codes pay no commission and do not count as customers, and that stays
   intended: generation is a legitimate way to serve customers beyond the
   limit. The risk is only pricing: if credits are much cheaper than overflow,
   overflow earns little. Tune credit pricing, never restrict generation.

Rollback: `overflowBilling: "suspended"` sells at the plan rate and does not
return anyone to a hard cap. "Off" is for before launch only.

## Phase 5: New signups and docs

- Acceptance at plan selection, in the shared `Step2ChoosePlan`.
- Docs: an overflow section in `docs/billing-and-payments.md`; fields in
  `docs/data-model.md`; ledger kinds in `docs/platform-revenue.md`; entries in
  `docs/decisions-and-gotchas.md` for: holds kept apart because a
  `TenantCustomer` grants the exemption; failed classification sells at plan
  rate; commission taken in the sale; suspended is not off; a scheduled change
  applied before a lock is decided; `maxCustomers` snapshotted for overflow
  while still read live for the hard cap; overflow rate never below PAYE.
- Delete this file once the docs above carry it.

---

## Decisions

| # | Decision | Default | Blocks |
| --- | --- | --- | --- |
| 1 | Measure overflow on customers (accounts) or on sales beyond an allowance? Accounts can be shared via "fresh" codes | **Decided 2026-11-29: customers**, with shadow-phase monitoring; if abuse shows, count every N "fresh" codes an account buys as an extra seat | Done |
| 2 | Existing tenants: default on after notice with opt-out, or explicit opt-in? Depends on whether the terms of service allow fee changes with notice | **Decided 2026-11-29: on by default after notice, with an opt-out.** The terms of service must allow fee changes with notice | Done |
| 3 | Overflow rate per plan | At or above PAYE, set so overflow past about 1.5x the limit costs more than the next tier | Phase 2 |
| 4 | Lapsed customers returning while full | Charged as overflow, replacing today's exemption | Phase 2 |
| 5 | Trials and full waivers | Overflow applies (commission already ignores waivers) | Phase 2 |
| 6 | Free plans with a customer limit | No overflow; they keep the hard cap | Phase 2 |
| 7 | PAYE move pending while overflowing | Charge the lower of the two rates until it applies | Phase 4 |

## Order

Phases 0 and 1 are independent, can be built in parallel, and are worth
shipping even if overflow never does. Phase 2 is the bulk. Phases 3 and 4 wait
on Decision 2. Every phase is its own deploy through
`docs/deploy-runbook.md`.
