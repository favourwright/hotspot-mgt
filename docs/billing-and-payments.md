# Billing & Payments

Assumes you've read `docs/glossary.md` and `docs/data-model.md`.

Two completely separate money flows exist in this app, and keeping them mentally separate is the key to understanding this whole doc:

1. **Customer → Tenant**: a customer buys a voucher from a tenant's portal. One-off charge, split automatically between the tenant and the platform.
2. **Tenant → Platform**: a tenant pays the platform for using it, per their chosen `BillingPlan`: a one-off payment per month (the first at signup), or nothing at all (usage-based/free plans).

3. **Tenant → Platform, for an addon or credits**: a tenant buys a feature sold separately from their plan, or voucher generation credits (`docs/voucher-generation.md`). Once, or one period at a time, and **independent of flow 2** - a tenant can be paid up on their plan and lapsed on an addon, or the reverse. → `docs/addons.md`

All three go through Knomad Pay, Knomad's own gateway (on Monnify). Flow 1 is split to
the tenant's payee on every charge; flows 2 and 3 are one-off payments to the platform,
recorded in `billingCharges`. Paystack is gone: its account was closed in 2026-11.
Every applied billing charge also writes a platform revenue entry in the same
transaction, which is what reports read (`docs/platform-revenue.md`).

## Fulfilment has three paths, and that is the point

A successful charge becomes a voucher through `fulfilVoucherPurchase`
(`lib/voucher-fulfilment.ts`). Three things can drive it:

1. **The buyer's browser**, calling `/api/payment/verify`. Fast, and the only
   one that can show credentials in the portal dialog and auto-login the
   device while the buyer is still looking at it.
2. **Knomad Pay's `charge.succeeded` event** (`/api/webhooks/knomad-pay`,
   signed with `Knomad-Signature` over the raw body), server-to-server, which
   does not care whether the browser survived. Keyed off the `planId`/
   `locationId`/`tenantId` metadata the checkout attaches.
3. **The `payment-reconcile` cron**, every 15 minutes, which asks Knomad Pay
   about every checkout of the last day and fulfils what was paid.

It is idempotent because of a **ledger document**, `fulfilments/{reference}`,
created at a deterministic id derived from the reference. `create()` fails if
it exists, so of two callers racing exactly one proceeds; the other finds a
live lease and reports `in_progress`. A random id behind a prior query is a
check-then-act, and it loses that race by issuing two vouchers for one charge.

### Verified, decided, written down, then carried out

The ledger holds the decision as well as the claim. Before the router is
touched, fulfilment writes what it is about to do (mint, revive or extend;
the voucher id; the username and password; for a renewal, the exact RouterOS
patch) and `lib/fulfilment-runner.ts` carries it out step by step:
bookkeeping, router, voucher document, payment document, emails. Each step
either records that it happened or is safe to repeat.

The reason is a bug the earlier design had. It wrote the payment document
first and then talked to the router, so a process that died in between left
a payment with no voucher, and every later caller found the payment, said
"already done", and stopped. Now whoever arrives next - the browser
retrying, the webhook, the cron - finds an unfinished ledger whose lease
(3 minutes) has lapsed, claims it in a transaction, and finishes the sale.

Details that matter if you touch it:

- **The payment document is written last**, at its deterministic id, so one
  exists only for a sale that has a voucher behind it. A sale in progress has
  a ledger and no payment, which is exactly what makes the reconcile cron
  pick it up if it stalls.
- **A renewal's patch is computed once and stored.** It is derived from the
  router's comment; recomputing it on a resume would read the date the first
  attempt already extended and extend it again.
- **A resume never mints blind.** It looks the username up first; a user with
  our marker is ours from the first attempt and is revived, a user without
  one is somebody else's and the voucher fails into the Failed Queue instead.
- **Auto-login happens only on the first attempt.** A resume minutes later
  does not log a device in on the buyer's behalf.
- **Auto-login is skipped in three cases**, each of which shows the code and
  a "Get online" button instead: the owner switched it off
  (`Tenant.portalAutoLogin`, on by default, in Settings > Captive portal),
  the buyer chose "Someone else" at checkout (`intent: "fresh"`), or the
  device already holds a hotspot session (`isMacOnline`). The first two are
  decided once into `Ledger.autoLoginWanted`; the third is asked of the
  router just before logging in, and a failed lookup counts as online.
  Before this, a buyer topping up or buying for a friend was logged onto the
  new code, which ended the session they were using and started the new
  code's clock early. That was the tenant complaint; switching the feature
  off by default would have broken the common case to fix it.
- **Emails are at least once.** A crash between sending and recording costs a
  duplicate, never a missing email.
- **The voucher document is written once.** Not repeated on a resume, because
  an owner may have retried a failed voucher from the Failed Queue in the
  meantime, and a blind re-write would put it back to `"failed"`.
- **The ledger holds the password, so it is server-only** by rule, and it is
  never on the payment document, which customers and owners can read.

`npm run test:fulfilment-ledger` stops the runner after every side effect in
turn and proves a resume finishes with one voucher, one payment, one counter
increment and the emails sent.

### Server-side checkout and the cutover

A charge with no `pendingPurchases` record was either started before
server-side checkout shipped, or started by something other than our server.
`PlatformConfig.serverCheckoutRequiredSince` (the "Require server-started
checkout" switch on the superadmin Config page) separates the two: while it
is off, such charges are fulfilled the way they always were; once on, one that
the gateway says was **paid** after that moment goes to Payment reviews as
`unauthorised_charge` (decision D3). A charge whose amount or currency does
not match its record also goes to review (D4). See `lib/charge-authority.ts`,
which `npm run test:purchase-initiate` covers.

Switch it on about an hour after deploying, so a customer who opened the old
checkout page just before the deploy is not caught.

### A charge that cleared and cannot be honoured

Some refusals happen after the money moved: the plan or location was switched
off mid-checkout, the router is gone or inactive, the amount or currency does
not match. These used to return an error and store nothing. Now each writes a
`paymentReviews/{reference}` document and, the first time only, sends
`platform.payment_review` to the platform recipients. The buyer is told
support is on it and not to pay again, rather than the internal reason. The
reconcile cron treats a reference under review as handled.

A buyer mismatch (someone presenting another customer's reference) is not a
review case: the charge is real and its own buyer's webhook fulfils it.

They are resolved at `/superadmin/payment-reviews` (`lib/payment-reviews.ts`),
one of two ways:

- **Fulfil anyway** runs ordinary fulfilment with `overrideReview`, which
  waives the checks a person can overrule (something switched off, an amount
  or currency mismatch) and nothing else. A tenant, plan, location or router
  that no longer exists still cannot be fulfilled against, so those reviews
  offer only a refund. No auto-login: the buyer left the portal long ago.
- **Mark refunded** is recorded after refunding on Monnify's dashboard,
  not instead of it; refunds are irreversible and deliberately not issued
  from here. It also writes `reconcileSkips/{reference}` in the same
  transaction, so the reconcile job can never issue a voucher for it.

**Why three.** Until 2026-10-11 there was only the first, which meant
fulfilment lived exactly as long as the buyer's browser did. A customer paid
500 naira from a captive portal, the verify call never landed, and the result
was no payment record, no voucher, no email and no alert. The only evidence
the sale had happened at all was the payment provider's own receipt to the customer. The
captive portal is where that call is weakest: the buyer is still behind the
paywall, and the bank's 3DS step navigates the page away mid-flow.

A charge that should deliberately never be fulfilled (a refund, a chargeback,
a test charge, one settled off-platform) gets a document in `reconcileSkips`
keyed by reference. Without it the job would reissue a voucher somebody
decided not to honour, on every tick.

## Flow 1: Customer buys a voucher

1. Customer picks a `Plan` on a tenant's storefront or captive portal, and the checkout dialog opens (`CheckoutDialog` or `PortalCheckoutDialog`). It calls `can-purchase` to preview whether they may buy and what a repeat purchase would do.
2. On Pay, the dialog calls `POST /api/purchase/initiate`. The server runs `checkPurchaseEligibility` (billing lock, plan/location/router active, `maxCustomers`, measured against customers active in the last 30 days), refuses a tenant with no payee, works out the amount and split (see "How a sale splits" below), writes a `pendingPurchases/{reference}` record, and starts the charge at Knomad Pay itself. It returns Monnify's checkout link.
   **When Knomad Pay has no clear answer** (Monnify did not answer, `OUTCOME_UNKNOWN`, or the gateway was unreachable), `startKnomadPayCharge` sends the same request again after 1s and 3s, inside 25s. If the outage outlasts that, the record is marked `startUnclearAt`, the buyer is told the provider is not answering and that nothing was charged (`503 PROVIDER_UNAVAILABLE`), and the response carries the reference back. The dialog keeps it in session storage (`lib/checkout-resume-client.ts`) and sends it with the next tap on Pay for that plan, and the server resumes the same charge under the same reference if it is that buyer's, under 15 minutes old, and every amount, rate, split and device still matches the record (`resumeRefusal`, `lib/checkout-resume.ts`); otherwise it is a new checkout, which is always safe. A resumed charge the gateway has already given up on (`failed`, `expired`) or refuses gets one new checkout in its place. This is Knomad Pay's own rule for an unclear answer: the same request again, never a new reference. On 2026-11-27 one buyer at starlinkkonnect tapped Pay seven times through a Monnify outage of at least two and a half minutes, left seven references, and never bought. Three unclear failures within five minutes also email the platform, `platform.payment_start_failing`, at most once every 30 minutes (`lib/payment-start-alert.ts`, in memory, so a restart starts the count again). `npm run test:purchase-initiate` and `test:knomad-pay` pin both.
3. The dialog leaves for that checkout as a full page, as Paystack's popup covered the screen (`leaveForCheckout`, `lib/checkout-return.ts`), keeping for the tab what the return page needs (at the portal, the router session). Once paid, Monnify brings the buyer back to the tenant's own `/payment-return/voucher/<reference>` (`app/[tenantSlug]/payment-return`; the reference is in the path because Monnify appends `?paymentReference=` to the return address even when it already has a query), which calls `POST /api/payment/verify` with the reference - **the client never decides a payment succeeded on its own**; the server asks Knomad Pay, which has checked the payment with Monnify, before doing anything - then shows the voucher (and the way online, at the portal) or opens its page. A frame inside the dialog was tried first and broke real card payments: banks' 3-D Secure and OTP pages refuse to be framed, and browsers withhold a framed page's cookies; the sandbox's test card skips that step, so only a live card showed it. The walled garden allows `*.monnify.com`.
4. The server checks: is this reference already processed (idempotency, in case of a double-submit)? Is the caller the buyer the checkout record names? Do the paid amount and currency match the record? Are the plan, location and router still there and active? With a record, the record decides the tenant, plan, location, buyer and "who is this for" answer; the request and the charge's metadata do not.
5. If all checks pass: a `Payment` record is written, the customer's `TenantCustomer` record is created or updated (see `docs/data-model.md`), and the server attempts to create the actual hotspot user on the tenant's MikroTik router.
6. If the MikroTik step fails, the `Voucher` is still created - just marked `status: "failed"` instead of `"active"` - and the payment is **never** rolled back or treated as failed. The customer paid, so they're entitled to access; a technical hiccup creating the router-side login is the tenant's problem to retry (from their Failed Queue), not the customer's.

### What a repeat purchase actually does

Step 5 used to be "always create another hotspot user". It is not any more,
and the reason is worth understanding before changing it, because it is the
router and not a policy preference that fixes the shape.

Two facts decide everything here:

1. **Expiry is wall-clock from first login, not from purchase.** The
   profile's `on-login` script stamps `now + duration` into the user's
   comment the first time they connect (`docs/cron-jobs.md`, last section).
   So a customer renewing early genuinely has unused days left.
2. **A RouterOS user has exactly one profile, and the profile is what
   carries speed, duration and the data cap.** Two plans cannot share one
   credential.

**The buyer is asked, because this cannot be inferred.** The first version
worked it out from their history alone. On the day it shipped a customer
bought the same daily plan three times in nineteen minutes, meaning to hand
two of the codes to other people, and all three stacked onto his own login:
one code carrying three days, two friends with nothing. Buying for yourself
and buying for someone else are identical from the outside, so the checkout
dialog asks and the answer rides on the charge.

`intent` is `"reuse"` or `"fresh"`, kept on the pending record and the
charge's **metadata** rather than on the verify request. That is what lets
Knomad Pay's event and the reconciliation cron fulfil a sale the same way the
browser would have. Absent or unrecognised means `"reuse"`, which is the behaviour
that shipped first, so an old reference is unaffected.

`resolveVoucherAction` in `lib/voucher-renewal.ts` takes that answer:

| Answer | Their history | What happens |
| --- | --- | --- |
| `fresh` | anything | A new random code. Nothing they hold is touched, **including their saved profile login**. |
| `reuse` | same plan, running | **Extended in place.** The comment date moves out and `limit-bytes-total` goes up. |
| `reuse` | same plan, never used | Refused before the checkout opens. Nothing to extend: the clock has not started. |
| `reuse` | a login of theirs sitting idle | **Reused.** The new plan goes onto that code, counters reset, nothing carried over. |
| `reuse` | nothing usable | A new code. |

Two things about the idle-login row. It is **not** restricted to the same
plan: the login is dead either way, so a customer moving from Daily to
Weekly keeps the code they know and the router stops collecting a user per
sale. And a *live* login is never taken over whatever plan it carries, since
one RouterOS user holds one profile and swapping it would silently change a
plan somebody is in the middle of using.

Holding an unused code no longer refuses the sale outright, only the `reuse`
half of it. Buying a code for somebody else is an ordinary purchase whatever
is sitting unused in your own inbox, and refusing it was the other half of
the same wrong guess.

**What the buyer sees.** `can-purchase` returns an `options` object
describing what a purchase would do, and
`components/shared/purchase-intent-choice.tsx` renders the question - only
when there is genuinely something to decide, which is neither a first
purchase nor a buyer whose logins are all busy. Nothing is preselected and
the Pay button says `Choose who this is for` until they answer: the
automatic decision is precisely what went wrong, and this is the moment it
was being made.

**A renewal still writes a voucher document.** It has to: revenue sums
`payments`, but `totalVouchers` and the superadmin's
`totalVouchersAllTenants` are live `count()` queries over the vouchers
collection, and the payment stores a `voucherId`. A renewal that wrote no
document would under-count sales forever. So one purchase is still one
voucher document - several of them can now share a `username`, and the one
they replaced is marked `"superseded"`.

Three details that are easy to get wrong and hard to notice:

- **By default the new expiry counts from the current expiry, not from
  now.** That is the point of the default: top up with two days left on a
  seven-day plan and you get nine. Counting from now confiscates the
  remainder and looks identical from the outside - which is why the tenant
  setting that does exactly that is announced to the buyer before they pay
  (next section).
- **By default the new cap is `old limit + plan allowance`, and "uncapped"
  is sticky.** RouterOS measures lifetime counters against one number, so
  adding to the limit is what carries the unused data over. A user already
  on unlimited never acquires a cap from a capped plan - that would be
  taking something away mid top-up. `limit-bytes-total` of `0`, empty or
  absent all mean no limit, and reading any of them as a number caps
  someone at zero bytes.
- **Both targets are absolute, written to Firestore before the router is
  patched.** "Whatever is there now, plus the plan" is a read-modify-write,
  and the retry path would top the customer up twice. `npm run
  test:voucher-renewal` covers all of this.

### The two settings that change what renewing means

Tenants asked for renewals that start the plan again rather than stack, and
both halves of it are now their choice, on `/{tenant}/admin/plans`:

| Setting | Off (the default, and what shipped) | On |
| --- | --- | --- |
| `Tenant.renewalExpiryMode` | `extend` - the plan is added to what was left | `reset` - the plan starts again from the moment it is paid for |
| `Tenant.renewalDataMode` | `carry` - unspent data carries over | `reset` - the plan's allowance, and the router's counters cleared |

Tenant-wide rather than per plan, deliberately: it is a house rule about
what renewing means, and a tenant whose Daily reset while their Weekly
accumulated would have to explain the difference to the same customer. Both
are schema defaults rather than a backfill, so every existing tenant keeps
today's behaviour until an owner changes it.

Five things about them that are not obvious:

- **`reset` on the expiry means `now + duration`, stamped into the comment
  immediately.** It does **not** put the credential back to unactivated so
  the clock restarts at next login. That would write a null expiry onto a
  running voucher - the exact shape `resolveVoucherAction` reads as "bought
  and never used" - and would leave a customer with a live session on a user
  the `on-login` script will not re-stamp until they reconnect.
- **A reset expiry can land *earlier* than what the customer had.** Renew a
  Daily with three days of a Weekly still running and the credential now
  ends tomorrow. The checkout dialog says so in words before the Pay button
  (`components/shared/purchase-intent-choice.tsx`), because a buyer shown
  only the new date has no way to tell that their remaining days paid for
  it.
- **`reset` on the data is a cap *and* a counter reset.** RouterOS measures
  lifetime counters against `limit-bytes-total`, so setting the cap alone
  would leave a customer who had spent 4 of 5GB sitting at 5GB used against
  a 5GB limit: already exhausted, on a plan they just paid for.
  `resetHotspotUserCounters` runs after the patch, and the retry path reads
  the mode off `Voucher.renewal` so a retried renewal clears them too. A
  double reset can only over-deliver, which is the right direction for the
  one error this can make.
- **`reset` on the data drops the uncapped stickiness.** The plan is applied
  as bought, so an uncapped credential renewing onto a capped plan becomes
  capped. The setting's help text says so.
- **The modes are recorded on the voucher, not looked up later.**
  `Voucher.renewal` stores the two modes plus the expiry, cap and byte
  counters that were in force before the renewal ran. That is the only
  record of what a reset discarded once the router has been rewritten, and
  it means an owner switching a setting next month does not rewrite what
  last month's renewals are reported as having done.

A renewal also re-applies the plan's MikroTik **profile** to the router
user, and falls back to the previous voucher's `deviceMac` when the renewal
itself has none. Both are staleness fixes rather than features: a tenant who
edited the plan's profile since the first purchase would otherwise have the
new voucher document claiming the new speed and duration while the router
went on enforcing the old profile, and a renewal bought from the storefront
rather than the portal would make the newest voucher for the code one with
no device, losing `lastVoucherForDevice` and the portal's "welcome back"
card for a customer who changed nothing.

**Refusing an unused voucher happens only before payment.** The pre-check is
in `GET /api/tenant/[slug]/can-purchase`, which now takes `planId` and
`locationId`. Fulfilment deliberately does not act on that verdict: once
money has moved, the rule this codebase holds everywhere is that a payment
which already succeeded is never undone by anything downstream, so an unused
voucher that got past the pre-check simply produces a second one.

### Credentials a customer chose for themselves

A customer can set a wifi username and password at `/{tenant}/profile`, and
their vouchers are then issued under it instead of a random code. The whole
design, and the enumeration problem that shapes it, is in
`lib/voucher-credentials.ts`. Three things that matter at this layer:

- **The customer does not own the router username.** They pick a handle and
  the router gets `<handle>-<suffix>`, with a four-character suffix
  generated once per customer and never rotated. That is what makes every
  handle always available, so there is no "is this taken" question anyone
  can ask - and a hotspot login has no rate limiting or lockout behind it.
- **A second purchase after the first expired revives the same router user**
  (`reviveHotspotUser`), counters reset and comment back to `vc`. Their
  username is fixed, so there is nowhere else for it to go, and creating it
  again would fail on the duplicate name.
- **A chosen credential is skipped when they already hold a live voucher at
  that location.** Their handle maps to one RouterOS user and a live one is
  carrying a different plan's profile. The new plan gets a random code and
  the one they know keeps running untouched.

### Before the checkout ever opens: the purchase-limit check

`maxCustomers` counts customers who have paid the tenant in the last 30 days (`TenantCustomer.lastPurchaseAt`, `lib/active-customers.ts`), not everyone who ever has. The window is worked out at read time, so a seat frees itself with no job to run. It was a lifetime count until 2026-11, which filled up with one-time visitors and could never go down, while the fee it sits beside is monthly.

If a tenant is at their limit, a **brand-new** customer (one with no existing `TenantCustomer` record for this tenant) is blocked - but only here, before any payment is started (`GET /api/tenant/[slug]/can-purchase`). Anyone who has **ever** bought from that tenant can keep buying, however long ago that was, which means a tenant can sit above their limit when lapsed customers return. The captive portal's plans page does not decide this: it renders with no idea who is looking, and when it tried, it disabled Buy for the existing customers the limit exempts. This ordering matters: once money has actually moved, `/api/payment/verify` will never turn around and refuse to fulfil it over a limit - the limit is enforced strictly before payment, never after.

### How a sale splits

Every voucher sale goes through **Knomad Pay** (the `knomad-pay` repo): Knomad's own
gateway, which holds the Monnify keys and calls Monnify for every Knomad app. This app
holds only its own key and the secret Knomad Pay signs its events with.

The gateway's own API (endpoints, the envelope, every error code and what to do about it,
idempotency keys, statuses, event types and payloads, the signature) is documented by the
gateway, built from the schemas in `@favourwright/knomad-pay-client`:
`https://pay.knomadhq.com/llms-full.txt` (one markdown file, for agents) or
`https://pay.knomadhq.com/docs`; locally, `../knomad-pay/docs/guides/`. This doc covers only
how this app uses it. Where they disagree about the gateway itself, the gateway's docs win.

- **The split** is sent with each charge: the tenant's share as a **flat amount** to their
  payee (`knomadPaySplit`, `lib/knomad-pay.ts`), worked out by `saleShares`
  (`lib/processing-fees.ts`): the platform keeps its commission on the price (the
  tenant's `platformFeePercent`, read at checkout, so a plan change applies from the next
  sale), the processing fee passed on to the buyer, and the payment fee a tenant who
  bears it is charged; the tenant gets the rest. Monnify moves the money; this app records what was split
  (`payeeReference`, `platformShareKobo`, `tenantShareKobo` on the `Payment`).
  `npm run test:knomad-pay`.
- **Who bears the payment fee**: `PlatformConfig.feeBearer` (`"platform"` by default),
  which a plan can override (`BillingPlan.feeBearer`, the "Tenant bears the payment fee"
  switch). **Monnify's real fee is always taken from the platform's side** (`feeBearer:
  platform` on every split). A tenant who bears the fee is charged **the payment fee
  rate** instead, fixed at checkout (`tenantPaymentFee`): `paymentFeeForPrice` on the
  price, the same formula and figures as the fee passed on to the buyer, stored on the
  pending purchase and the `Payment` (`tenantFeeKobo`). So what a tenant is shown is
  exactly what their split withheld, final the moment they sell: no "pending", and no
  later correction. When the buyer already pays the fee on top, the tenant is charged
  nothing (it would be the same fee twice). Plan cards state the rate
  (`paymentFeeCardLine`). Until 2026-12-06, Monnify took its fee from a bearing tenant's
  share; a pending purchase from before then (`tenantFeeKobo` null) is checked by that
  rule, and those sales' `tenantFeeKobo` is Monnify's figure, read back as below.
- **Monnify's real fee on each sale** is the platform's cost, recorded after the fact,
  never worked out: Monnify reports it some minutes after the payment, Knomad Pay puts it
  on the charge (`feeKobo`), and `payment-reconcile` reads it back onto the `Payment`
  (`providerFeeKobo`; `lib/sale-fees.ts`, `npm run sale-fees:backfill` for history).
- **The rate is set from Monnify's real fees and watched**: `npm run sale-fees:report --
  --target production` fits it (fees by sale amount, and how far the current rate is),
  and the platform digest lists it under "needs attention" when the last 30 days' rate is
  more than 10% from what Monnify charged (`feeRateDrift`). The rate is a price the
  tenant agreed to, so a drift never makes a tenant's figures wrong; it means the platform
  is absorbing, or keeping, the difference, and the rate wants updating.
  `npm run test:sale-fees`.
- **The processing fee passed on to the buyer**: `PlatformConfig.processingFeePassthrough`
  (`/superadmin/config`), off by default. On, the buyer pays the payment fee rate on top
  of the price (`estimateProcessingFee`); any gap to Monnify's real fee is the platform's.
  Its figures are **the** payment fee rate, used for a bearing tenant too, whether or not
  passthrough is on.
- **Fulfilment checks the split** with the same `saleShares`, from what the buyer agreed
  to on the pending record, so the expectation and the instruction cannot drift. A
  mismatch emails the superadmins (`platform.split_mismatch`) and **never blocks the
  payment**: one that already happened is never undone over a downstream inconsistency.
- **No payee, no sale.** A tenant's payee (a Monnify sub-account at Knomad Pay) is made
  from their bank details at signup, or by `payment-reconcile`, or by
  `npm run knomad-pay:payees -- --target production` (a dry run unless `--apply`). Until it exists, checkout
  refuses their sales: without a split the tenant's share would land in Knomad's account,
  and Knomad does not hold its tenants' money.
- **A stale payee** (`PAYEE_STALE` from Knomad Pay): the sub-account behind it is gone,
  as after the Monnify account behind the gateway changed. Nothing was charged. Checkout
  sends the payee again from the tenant's bank details (`repairTenantPayee`,
  `lib/knomad-pay-payees.ts`; the gateway keeps only the last four digits), with the bank
  it was made with, then starts one new checkout.
- **Changing the payout account** (Settings, "Payout account"): the new account is named
  by its bank, its payee is made, and only then does the tenant switch to it; a tenant who
  is selling keeps their working payee until the new one exists. The owner is emailed
  (`owner.payout_account_changed`) whenever it changes (`lib/payout-account.ts`,
  `npm run test:payout-account`).
- **Banks**: signup and the payout account pick from Knomad Pay's (Monnify's) bank list
  and store its code. Tenants from before Knomad Pay picked from Paystack's list, so
  theirs are matched by name (`bankCandidates`, strict, with the name enquiry deciding).
  One that cannot be matched re-picks their bank in Settings.

### Where the two flows meet: the superadmin billing page

`/superadmin/billing` is the one screen that shows both flows per tenant - the monthly
fee they pay (flow 2) next to the platform's share of their voucher sales (flow 1). It
deliberately lists **every** tenant, not just those on a flat fee: a tenant on a free or
usage-only plan still earns the platform money on every voucher. A tenant whose sales
were not split (from before they had a payee) is labelled **Unattributed** rather than
shown a commission that cannot be derived.

## Flow 2: Tenant pays the platform

Everything a tenant pays the platform (a plan's monthly fee, an addon, the first month
at signup) is a **one-off payment for one period**, taken through Knomad Pay with no
split (the money is Knomad's own), on Monnify's checkout as a full page, coming back to
the tenant's `/payment-return/billing/<reference>`, which applies it and returns to settings or the addons
page. Nothing renews by itself: there is no
subscription to cancel, no card on file, no retry Paystack might be making. Decided in
knomad-pay's plan as D4, option (b); the Paystack plans, customers and subscriptions
this replaced are gone.

One record per payment, `billingCharges/{reference}` (`lib/billing-charges.ts`), written
**before** the checkout is opened and saying what the money is for: plan or addon, which
tenant, the price, the processing fee passed on. Whoever reports the payment (the
dialog's `POST /api/admin/billing/charges/[reference]`, Knomad Pay's `charge.succeeded`
event at `/api/webhooks/knomad-pay`, or the `payment-reconcile` cron) only names the
reference: `confirmBillingCharge` asks the gateway, checks the amount and payer against
the record, and applies it **once**, in a transaction that flips the record to
`applied`. Three reporters racing still buy one period.

What a payment buys is in `lib/billing-periods.ts` (`npm run test:billing-periods`):

- **A plan period** extends `nextBillingDate` (the tenant's "paid until") by 30 days,
  from the latest of: when it was paid, the end of the time already paid, and the end
  of a waiver of the whole fee. So paying during a free trial buys the month after it,
  and renewing early loses no days.
- **An addon period** extends the entitlement's `currentPeriodEnd` the same way, by its
  interval (30 or 365 days). A one-time addon is bought once.
- **It can be paid** when the fee is owed, during a free period that has an end (once),
  and in the **last week** of the paid time (`RENEW_WINDOW_MS`). Further ahead is
  refused, so a stray second click does not buy months nobody meant to.
- **The price** is the plan's fee, less a live partial discount (see Promo codes), plus
  the processing fee when `PlatformConfig.processingFeePassthrough` is on.

### Choosing a plan during onboarding

Onboarding's "Choose a plan" step fetches the live, active `BillingPlan` list from `GET /api/onboarding/plans` (a public, trimmed-down view) - it is never a hardcoded list in the UI, so adding a 4th plan via the superadmin CRUD needs zero onboarding code changes.

### If the first month has something to pay

The first month is paid **before** the `Tenant` document exists:

1. `POST /api/onboarding/payment` works out the price from the plan and the promo code
   (checked, not yet redeemed) with `signupPrice` (`lib/signup-price.ts`), checks the
   slug is free so a taken one is found before anyone pays, and starts a `signup`
   billing charge. The confirm step leaves for Monnify's checkout, which comes back to
   `/onboarding/paid/<reference>`, and the signup finishes by itself.
2. Once paid, the browser sends the reference to `POST /api/onboarding/create-tenant`,
   which works the price out again the same way, checks the payment is this user's,
   for this plan at this price and not used yet (`prepareSignupClaim`), **then** redeems
   the code, and creates the tenant **in the same batch** that marks the payment used
   (conditional on the record being as read, so two signups racing with one payment
   cannot both succeed). The tenant starts paid for 30 days.

The reference is kept in the tab's session storage, so a reload after paying offers "I've
paid: finish setting up" rather than a second payment. A paid signup still unclaimed
after a day is reported by `payment-reconcile` for someone to finish or refund.

Every tenant takes payments through Knomad Pay. A new one's bank comes from
Knomad Pay's (Monnify's) bank list and is checked with a name enquiry
(`/api/onboarding/banks`, `/api/onboarding/verify-account`), and its payee (the
sub-account its share of each voucher sale is split to) is made from those details right
after the tenant is created (`ensureTenantPayee`). That step never fails a signup: a payee
not made then is made by `payment-reconcile`, and until it exists the tenant's sales are
refused (`/api/purchase/initiate`), because without one the tenant's share would land in
Knomad's own account.

### If the plan is free, or the first month is waived

The tenant document is created immediately, with no payment step at all.

### Test card

Monnify's sandbox test card, on gateway staging's checkout (local development points at
it: `.env.development.local`).

## Comping a tenant: plan, waiver, and which one you want

Two separate mechanisms, and picking the wrong one produces a comp that does
not comp anything.

**A plan change** is what a company-owned account wants. Moving a tenant onto
a plan with `monthlyFee: 0` and `platformFeePercent: 0` is permanent and needs
no end date. Done from `/superadmin/tenants` -> Manage Billing.

**A fee waiver** (`tenants/{id}/feeWaivers`, resolved by `lib/fee-waivers.ts`)
discounts the **plan fee only**, for a window, against the tenant's own plan.
The discount is a percentage or a flat sum, and 100% is a full waiver - which
is the common case, and why the collection is still named for it.
`planId` never changes, so when the window closes they are back on what they
chose with nothing to migrate. This is what a promo code or a trial grants.

**Every waiver carries an end date**, enforced by the API and not offered by
the UI. An open-ended comp belongs on a plan, where it shows on the tenant's
own billing and does not depend on a subcollection document nobody looks at.
`isWaiverActive` still reads a missing end date as "no end", so a document
written before that was settled keeps working rather than silently switching
off: tolerant on read, strict on write.

Three things about waivers that are easy to get wrong:

- **A waiver never touches the commission.** That is the plan's
  `platformFeePercent`, read on every sale. An account that should also keep
  100% of its sales needs a plan with `platformFeePercent: 0`.
- **Expiry is read-time, not a job.** Nothing runs when a window closes.
  `isWaiverActive` compares against the clock, so there is no state to get
  stuck and no cron to forget. `npm run test:waivers` covers the boundaries.

Waivers are revoked, never deleted, so the history still answers "was this
tenant comped last March".

## Promo codes

A coupon (`coupons/{CODE}`, `lib/coupons.ts`) discounts a **new** tenant's
plan fee. `discountType` is `percent` (1-100) or `amount` (kobo), and
`durationDays` says how long before full price starts. Managed at
`/superadmin/coupons`; entered on the last onboarding step.

### What a partial discount actually discounts

**Every period that starts while it lasts.** Each month is paid on its own
(`quotePlanPeriod`, `lib/billing-periods.ts`), so:

- **100% off** - nothing is charged, and the tenant is `waived` until the
  window closes. They can pay early for the month after it, without losing a
  free day.
- **Partial** - each month that starts while the discount is live costs the
  reduced amount, the first at signup; "20% off for 90 days" is three cheaper
  months. Full price once it has ended.

`applyFeeDiscount` is the only place the arithmetic lives: it floors at the
fee, so a flat discount larger than the plan fee is a full waiver rather than
a refund, and it rounds percentages rather than truncating so an odd kobo
amount does not nkechi the same side on every charge. `npm run test:coupons`.

A discount only reads sensibly when `durationDays` is about a billing period.
"20% off for 30 days" is "first month 20% off"; "20% off for 3 days" charges
a discounted month now and asks for a full one in three days. Nothing stops
it, and the dialog says so.

**A coupon and a plan trial do not stack.** A redeemed code governs outright
and the trial applies only when none was entered. Deliberately not "whichever
is better": once a discount can be partial there is no single axis to compare
on, and a rule nobody can predict is worse than one that is simply stated.
What the tenant is about to pay is on the confirm screen before they pay it.

The code is the document id, so redemption is a get-by-id with no index, two
codes cannot differ only by case, and uniqueness is free.

What holds this together:

- **The browser never decides anything.** `/api/onboarding/validate-coupon`
  is advisory, exists so the form can say something useful, and is
  authenticated so it is not a free oracle for guessing codes. Every
  rejection returns the same message for the same reason. `create-tenant`
  re-validates and redeems the code itself, and the waiver's duration comes
  back from that transaction rather than from the request body.
- **Redemption is a transaction**, because `maxRedemptions` is otherwise a
  check-then-act that two simultaneous signups both pass.
- **It redeems before the work it authorises.** A signup that fails later
  burns one slot on a promo code. Redeeming afterwards risks the opposite: a
  tenant already created with their fee waived and no coupon left to record
  why. The cheaper mistake was chosen deliberately.
- **The tenant document and its waiver are written in one batch.** A tenant
  created with a waived fee and no waiver document would be free forever
  with nothing explaining it.
- **A coupon cannot grant a permanent waiver.** `durationDays` is required
  and capped. A comp that never ends is a decision about one account and
  belongs on a plan a superadmin assigns by hand, not on a string somebody
  can paste into a form.
- **`durationDays` and the discount are not editable** after creation,
  because the waiver documents already record what each redeemer was
  actually given. Make a new code instead.
- **The charge is computed twice, server-side both times.**
  `/api/onboarding/validate-coupon` returns the exact sum for the button,
  including the passed-on fee computed against the *discounted* amount; then
  `create-tenant` recomputes it from the redeemed coupon before accepting
  the payment. The browser never works out its own price. Subtracting a fee
  calculated on the full price would agree only while passthrough is off.

A redeemed code is never deleted, only switched off: it is the only record of
why someone's fee is waived.

`npm run test:coupons` covers the validity edges.

When the window closes the tenant lands in `payment-due` and is prompted to
pay from their own settings page - see below.

## What a tenant owes, and the two directions out of it

`getPlanFeeState` (`lib/fee-waivers.ts`) resolves one of four states; the decision
itself is `decidePlanFeeStatus` in `lib/billing-periods.ts`, kept pure so
`npm run test:billing-periods` can exercise the ordering:

| State | Meaning |
|---|---|
| `no-fee` | The plan has no monthly fee. Never asked for money. |
| `waived` | A live waiver of the **whole** fee. Shown struck through with its end date. |
| `paid` | `nextBillingDate` is still ahead. Offers "Renew" in its last week. |
| `payment-due` | Never paid, a paid month run out, or a waiver that has closed. Starts a grace window; see below. |

A free plan and a whole-fee waiver both outrank a paid period, so a comped tenant is
never chased. A **partial** discount is not `waived`: it lowers what each period costs
while it lasts, and the tenant pays (less) like anyone else.

`PlanFeeState.quote` says what paying now would cost and cover, or null when nothing
can be paid now; the settings page shows the button only when there is one.

Nothing is stored. A waiver closing or a paid month running out writes nothing anywhere
- the clock moves and the answer changes - so no job has to run on time for a tenant to
be billed correctly.

### Paying

The settings page's Billing plan card offers "Continue your plan" (owed), "Pay early"
(in a free period), "Pay now" (locked) or "Renew" (last week of a paid month). All four
are the same thing: `POST /api/admin/billing/payment` starts a `plan` billing charge for
`state.quote`, and the dialog shows the checkout, then reports the reference. A receipt
(`owner.subscription_renewed`, a key kept from the subscription days so its Mailtrap
template carries on) is sent by whichever call applied it.

### The grace window, and what stops when it closes

`payment-due` used to gate nothing at all - a tenant behind on their plan fee
kept selling vouchers indefinitely, and the `plan-fee-due` email was the
entire mechanism. A tenant who took a free trial and then ignored the email
had the whole product for nothing, permanently.

It now starts a clock. `PlanFeeState` carries three more fields, all derived
at read time like the rest of this file:

| Field | Meaning |
|---|---|
| `dueSince` | When the debt started: the latest of the last waiver's end, the last `nextBillingDate`, and the account's creation - whichever has already passed. |
| `locksAt` | `dueSince` plus `PlatformConfig.planFeeGraceDays` (default 3). |
| `locked` | Whether that moment has arrived. |

**Nothing is stored, and no job enforces this.** A tenant locks because the
clock moved past `locksAt`, and unlocks on the next request after they pay,
with nothing to unwind. `resolvePaymentDueSince` takes the *latest* candidate
on purpose: taking the earliest would give a tenant whose trial ended in March
and who then paid for April no grace at all when April lapsed.

`npm run test:waivers` walks the boundary, including the inclusive edge
(exactly `locksAt` is locked) and the rule that only `payment-due` can lock.

**Three emails, all from the `plan-fee-due` cron**, which is the only thing
that tells an owner any of this: `owner.plan_fee_ending` a few days before a
waiver closes or a paid month runs out, `owner.plan_fee_due` when it has
(carrying the exact date sales pause), and `owner.plan_fee_locked` when that
date arrives. Paid months are found by a scan over tenants'
`nextBillingDate`, each stamped with the date it was sent for so a payment
re-arms it; the lock notice by a scan over tenants, because a tenant whose paid
month ran out never had a waiver - see `docs/cron-jobs.md`. If that job
is not registered, a tenant goes from trading to not selling with no email at
any point.

**What a lock does** is in `lib/billing-lock.ts`, and the short version is:
new voucher sales stop at the portal, and every owner write is refused with a
402. Vouchers already sold are untouched - they are hotspot users on the
tenant's own router and keep working whether this app is reachable or not.
Reading anything still works, because the sales figures are the argument for
paying. Billing itself is exempt, or the lock would have no exit.

**It is not `Tenant.status = "suspended"`.** That flag makes
`requireTenantOwner` call `notFound()`, which would lock the owner out of the
page where they could pay, and it blacks out the tenant's public pages, which
punishes their customers rather than them. Suspension stays the manual
platform-level action it always was.

The window is a platform setting rather than a per-plan one
(`PlatformConfig.planFeeGraceDays`, edited at `/superadmin/config`): it is the
same promise to every tenant, and a grace period that varied by tier is a
difference nobody can explain on a support call. Zero is legitimate and means
the lock lands the same day. **Shortening it applies immediately to every
tenant already past due**, so it can pause accounts the moment it is saved.


### Changing plan, as the owner

`PATCH /api/admin/billing/plan` is the third way out of an unpaid fee, and is
deliberately **not** behind the billing lock. A tenant who cannot afford their
tier has to be able to reach a cheaper one, or the only remaining option is to
abandon the account - which collects nothing and loses the customer.

It is not the onboarding flow, and reusing that was considered and rejected:
`create-tenant` grants a fresh waiver whenever the chosen plan has
`trialDays`, so a tenant bounced back through it would collect a new free
month on every lapse. What *is* reused is `Step2ChoosePlan`, so a plan card reads the
same whether you are choosing it at signup or switching to it two years in.

**When the move happens is decided by `planChangeTiming` (`lib/plan-change.ts`)**, and
GET shows each plan's answer so the dialog quotes exactly what PATCH does:

| Move | Takes effect | Money |
| --- | --- | --- |
| Upgrade between paid plans, with paid time ahead | When the top-up is paid | The difference between the fees for the paid time left; billing date unchanged |
| Upgrade while owing, during a full waiver with nothing paid, or from a free plan | At once | Nothing now; the next payment is at the new fee |
| Downgrade, or a move to PAYE or a free plan, with paid time ahead | When the paid time runs out | None: they keep what they paid for |
| Anything with no paid time ahead, or at the same fee | At once | As before |

The top-up is a billing charge of kind `plan_change` (`lib/billing-charges.ts`). The plan
changes in the transaction that applies it, never before, so an upgrade can no longer be
had free until the next payment and undone before it. Paid time under a waiver of the
whole fee is free on any plan and is not topped up. Below `UPGRADE_TOP_UP_FLOOR_KOBO`
(N100), or with under a day left, the upgrade is free and immediate. A top-up paid after
the tenant moved plan some other way is held for review (`billing_plan_changed`): it was
worked out from a plan they are no longer on.

Paying the current plan's next period while a cheaper move is booked moves the booking
to the end of the newly paid time: they keep the plan they paid for, then move. A
top-up records the paid-through date it was priced for (`quotedPaidThrough`) and is held
as `billing_plan_changed` if a renewal has moved it since.

A cheaper move is booked on the tenant (`scheduledPlanChange`) and the owner is emailed
(`owner.plan_change_scheduled`); the settings card shows it with a button to keep the
current plan (DELETE on this route). **It is applied by `getPlanFeeState`**, before the
fee or the lock is worked out, and by a sweep at the start of the `plan-fee-due` cron
(`lib/plan-change-apply.ts`). A daily job alone would not do: billing state is derived
when read, and on the old plan a tenant whose paid month ran out at 08:00 would owe the
fee they chose to stop paying, and could be locked over it before the next run. The
transaction re-reads the booking, so racing readers apply it once and one of them emails
(`owner.plan_changed`).

**`PlatformConfig.fairPlanChanges`** (`/superadmin/config`, on by default) is an escape
hatch for the deploy that introduced this: off, every new request moves at once with
nothing prorated, as before. Moves already booked, and top-ups already paid, are applied
either way. Remove it once this has run cleanly.

Every path that changes plan writes the same fields (`writePlanChange`): the owner's,
the superadmin's (always immediate: the manual override), the top-up and the booked
move.

Paid time stands either way (`paidThroughAfterPlanChange`). One exception: moving from a
free plan to a paid one with no paid time ahead sets `nextBillingDate` to now, so the
fee is owed from the change and the grace window runs from it. Left alone, the debt would be dated from the account's
creation and lock them on the spot. Only from a free plan: a tenant already owing who
switches between paid plans keeps their debt's date, or changing plan would restart the
grace window. `npm run test:plan-change`.

**The commission is the tenant's `platformFeePercent`**, which a Knomad Pay sale reads on
every charge, so the plan change is the whole change; there is no provider-side split to
move.

**Downgrading below current usage is allowed, with an acknowledgement.** The
tenant who needs a cheaper plan is usually the one already over its limits -
that is generally why they were on the larger tier. Refusing would put them
back to "pay or leave", so `lib/plan-change.ts` names what freezes instead and
the dialog requires a tick. Nothing is deleted: limits are enforced at
*creation*, so the third router keeps serving customers and they simply cannot
register a fourth (`assertWithinPlanLimit`, on the router and location
create routes and on `/api/admin/routers/provision`, so an owner is refused
before a WireGuard peer is allocated). `maxCustomers` is the sharper one, because it is checked
before a sale - existing customers keep buying, new ones cannot until fewer
than the limit have bought in the last 30 days. The
server re-measures usage at `PATCH` time rather than trusting the counts the
dialog was rendered from. `npm run test:plan-change` covers it, including the
`null`-means-unlimited case that would otherwise report every unlimited plan
as a breach of everything.

### Overflow billing

A tenant on a plan with a customer limit who is full keeps selling instead of turning
new customers away, and only the sales of the customers beyond the limit carry a
commission, until active customers drop back under it or the tenant upgrades. Customers
within the limit are untouched. The commission is taken in the sale's split, never
invoiced afterwards, so it cannot become unpaid debt.

**The switch.** `PlatformConfig.overflowBilling`, at `/superadmin/config`:

| Value | What happens |
| --- | --- |
| `off` | Nothing about seats is read or written |
| `shadow` ("Recording") | Every sale is decided and recorded; nothing is charged; full tenants still refuse brand-new customers |
| `live` ("Charging") | A tenant past their `startsAt` who did not choose the hard cap sells to customers beyond the limit at their own overflow rate; everyone else is recorded only |
| `suspended` | Those tenants keep selling beyond the limit, at their plan rate; nobody is turned back into a hard cap |

Per tenant, `tenantOverflowState` (`lib/overflow.ts`) is the one answer, and only its
`live` charges: never before the date the tenant was told, never at a hard cap, never
with no rate.

**Terms.** What a tenant is held to is `Tenant.overflow`: the rate and limit as they were
when they were told (a plan edit does not reach them), their choice at the limit
(`overflow` or `hard_cap`), and `startsAt`. Every change appends to `billingTermsLog`
(`lib/overflow-terms.ts`), never deleted. A tenant gets terms in one of two ways:

- **At their limit, automatically** (`startOverflowWithNotice`, `lib/overflow-notice.ts`,
  called by `checkPurchaseEligibility`): the first time a tenant with no terms is full
  while the switch is `live`, on a plan with an overflow fee, they get their plan's rate
  and limit as of now, "keep selling" (D2), in force at once, logged as `auto`. The new
  customer is let in as the first sale beyond the limit, and `owner.overflow_notice`
  tells the owner it has started and how to keep the hard cap. Once only: the
  transaction re-reads the terms, so two buyers at once start it once. Any failure
  refuses the customer as before, so a failed start never charges. Nothing is sent by
  hand; `/superadmin/overflow` is a read-only view: the agreement, where each tenant
  stands against their limit now ("Charging" only when both live and past it), any
  month's tally from the last twelve (`?month=`), and the terms history from
  `billingTermsLog`.
- **Signing up** while overflow is offered (`live` or `suspended`) on a plan that has an
  overflow fee: the plan card says so (`overflowCardLine`, on the pricing page, at signup
  and in the change-plan dialog), the confirm step says it again, and create-tenant writes
  the terms, in force from then, with a `signup` log entry, in the batch that creates the
  tenant.

Moving plan takes on the new plan's rate and limit, keeping the choice and start date,
logged as `plan_change` (`writePlanChange`); the change-plan dialog states them. With
terms, Settings shows a "Customer limit" card, shaped like Renewals, with one switch,
"Keep selling past the limit", saved behind a button (`OverflowChoice`,
`PATCH /api/admin/billing/overflow`, open while billing-locked so declining a charge is
always possible). Before terms, nothing about
overflow is shown.

**How a sale is decided.**

- **Seats.** A tenant's first `maxCustomers` customers in the 30-day window hold a seat
  (`TenantCustomer.seatHeld`), which frees itself when its holder lapses.
  `decideOverflow` (`lib/customer-seats.ts`) runs in `/api/purchase/initiate` after the
  hook and the payee check and before the split: a buyer with a live seat is within the
  limit at no extra read; one without takes a free seat, held in `seatHolds/{uid}` for the
  checkout window; with none free the sale is beyond the limit. A free plan never
  overflows (D6). The rules are `lib/overflow.ts`.
- **Eligibility** does not refuse a brand-new customer for a tenant who sells beyond the
  limit; for everyone else the customer limit refuses as above.
- **The split.** A live tenant's sale beyond the limit is split at the overflow rate
  (`chargedCommission`), which replaces the plan rate rather than adding to it, recorded
  as `commissionBasis: "overflow"` on the pending purchase, the payment and the public
  API, and on the ledger as `commission / overflow`. The rate and limit are the tenant's
  terms; while a move to PAYE is booked, the lower of the two rates (D7).
- **The hold, not the customer document.** Writing the customer document before payment
  would exempt the buyer from the limit, so fulfilment's bookkeeping writes `seatHeld` in
  the same transaction as `lastPurchaseAt` (`applyCustomerBookkeeping`). A sale beyond
  the limit writes `false`, so a lapsed seat is not counted again. A charge that never
  starts gives its hold back.
- **The lock only near the limit.** Within `SEAT_LOCK_MARGIN` (20), the count and the hold
  run under the per-tenant lock (`createWithinCapacity`, resource `customerSeats`);
  further away the hold is written straight off, because a lock document takes about one
  write a second and would queue a busy tenant's buyers.
- **Never refuses, never overcharges.** Any failure is logged and recorded as `failed`,
  at the plan rate, with the seat left alone.

**One count.** For a tenant selling beyond the limit, the usage panel, the banner, the
limit emails and the downgrade warning count seats against their limit and say what
happens instead of "turned away": `CUSTOMER_OVERFLOW` (`lib/plan-limit-catalog.ts`),
`owner.overflow_approaching` and `owner.overflow_reached`, and no three-day reminder.
Reading their state costs a tenant document only while the switch is `live` or
`suspended`. At a hard cap, the limit-reached email, its reminder and the banner say that
generated codes still reach new customers, worded by what the tenant has
(`lib/generation-option.ts`).

**Tallies and the statement.** Fulfilment's bookkeeping transaction, which runs once per
sale, adds each sale beyond the limit to `overflowMonths/{YYYY-MM}` (charged or recorded,
"fresh" codes, and the rates charged); refusals are counted there too. The month is fixed
when fulfilment begins (`Ledger.overflowMonth`) and copied onto the payment, so the tally
and `overflow:reconcile` agree for a sale that straddles Lagos midnight; the statement
names the rates the month recorded, not today's terms. The notice, the monthly statement
(`owner.overflow_statement`, from the daily `plan-fee-due` cron for last month, claimed by
`statementSentAt`), the settings card and `/superadmin/overflow` read the tally, never a
month of payments. `npm run overflow:reconcile -- --target production` checks payments, ledger and tally agree.
Transactions mark overflow sales "Beyond limit".

**Rates.** A plan's `overflowFeePercent` (null: a hard cap) is refused below the highest
active PAYE rate, and on a free plan, checked across every plan on each save
(`assertOverflowRates`), so raising PAYE's rate cannot leave another plan under it.

**Refunds** of an overflow sale are the ordinary negative ledger entry; the seat is not
given back.

**Decisions** (labels used in code comments):

- **D1** Overflow is measured on customers (accounts), not sales. One account buying
  "fresh" codes for others is one seat, so those are tallied (`freshSales`); if that is
  abused, count every N of them as an extra seat.
- **D2** Existing tenants are on from the moment the notice is sent: it informs, and
  overflow starts with it (decided 2026-11-29, replacing a 30-day notice period). The
  opt-out, "Stop taking new customers" in Settings, applies at any time. The terms of
  service have to allow a fee change on notice.
- **D3** Each plan has its own overflow rate, never below PAYE's.
- **D4** A lapsed customer returning while the tenant is full is overflow.
- **D5** Overflow applies during trials and fee waivers: the commission ignores waivers.
- **D6** A free plan keeps its hard cap.
- **D7** While a move to PAYE is booked, an overflow sale is at the lower of the two rates.
  Only PAYE (`isPayePlan`: no fee, a commission, not the free plan), and never below the
  tenant's own plan rate: a booked move to the free plan once dropped it to 0%.

**Not code, and open:** whether VAT applies to platform commission, and whether the
monthly statement must be a formal invoice. Ask an accountant.

**Rolling it out** is a sequence of switches after one deploy: `docs/deploy-runbook.md`,
"Overflow billing rollout".

`npm run test:overflow-classify`; on PGlite `npm run test:overflow-live` and
`npm run test:plan-change-apply`; on staging `npm run test:seat-race -- --target staging`.

### No cancelling

There is nothing to cancel: nothing renews by itself. A tenant who no longer wants the
plan stops paying (and lapses through the grace window) or moves to a free plan.

## Test mode vs. live mode

Local development and staging use gateway staging, on Monnify's sandbox; production uses
gateway production with live keys. They are separate apps on separate gateways, and a
reference from one means nothing to the other, so nothing needs migrating between them.
The dev guard (`lib/dev-environment-guard.ts`) refuses to start development with live
payment credentials.
