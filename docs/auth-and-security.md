# Authentication & Security

Assumes you've read `docs/glossary.md` and `docs/architecture.md`.

This doc covers how login actually works end to end, and - deliberately - the real incidents that shaped the current design. The *why* here is almost entirely "we found a real bug in production and this is the fix," so the history is the explanation.

## How a login actually works

Better Auth (`lib/auth.ts`), email and password only, on our own tables in Postgres (`auth_user`, `auth_session`, `auth_account`, `auth_verification`). It replaced Firebase Auth in phase 7 of `docs/plans/supabase-migration.md`. Every call goes through `auth().api` from server code: **Better Auth's HTTP handler is not mounted**, so none of its endpoints are reachable from outside. The browser talks only to our own routes under `/api/auth`, which keep the rate limits, the one-request signup and our own emails.

1. **Signing up** is one request, `POST /api/auth/signup`. It makes the login, the `users` profile row (always `"customer"`) and the session cookie together. If the profile cannot be written the login is deleted again, so an account is either whole or absent (see "Logins with no profile" below).
2. **Signing in** is `POST /api/auth/sign-in`: checks the password, sets the session cookie, and answers with role, tenant and tenant slug for the redirect. It is also the only place `"superadmin"` is granted (see "Who is the superadmin"), and where an imported Firebase hash is replaced (see "Moving off Firebase").
3. **Every request** resolves the caller with `getSessionUser()` (`lib/session.ts`): the session from the cookie, then role and tenant from the `users` row. Two primary-key reads, cached per request. `getServerUser()` (`lib/server-auth.ts`) serves server components; the `verify*` helpers in `lib/auth-helpers.ts` serve API routes. Both read the same thing.
4. **The browser** learns who is signed in from `GET /api/auth/me`, once per page load (`providers/auth-provider.tsx`), into a Zustand store (`stores/auth-store.ts`) that only decides what to render. It holds no credential. Same-origin `fetch` sends the cookie by itself, so no request attaches anything.
5. **Signing out** is `DELETE /api/auth/session`: the session row is deleted and the cookie cleared.

One credential, one cookie:

| | Session cookie (`ogawifi.session_token`) |
|---|---|
| Lifetime | 7 days, rolled forward at most once a day while used |
| Scope | `Domain=ogawifi.online`: the apex, `superadmin.` and every `{slug}.` (host-only on localhost or an IP) |
| Flags | httpOnly, `SameSite=Lax`, Secure on https |
| Checked | Signature, then the `auth_session` row on every request, so a deleted session is gone at once |

The `verify*` helpers still take the `Authorization` header as an argument, which they no longer read. It was the Firebase ID token the browser attached to every call; keeping the parameter meant the hundred-odd routes did not all change in the same commit. **Do not add a header-based path back**: the cookie is the only credential.

**Role and tenant are read fresh on every request**, from `users`. With Firebase they rode in the token as custom claims, which made every role change need a token refresh and a re-minted cookie (`refreshSession()` had to be called after onboarding, or a new owner was locked out of their own dashboard). Postgres answers in a few milliseconds, so the snapshot and the whole class of bugs that came with it are gone. `refreshSession()` still exists, and now only updates the browser's store.

**A database outage is not a logout.** `getSessionUser()` lets a failed query throw, and `/api/auth/me` answers 500, never `data: null`. Treating an unreachable database as "signed out" sends a valid session back to `/auth` in a loop - which happened, under Firebase, and is far worse than a visible error.

## Why there is server-side auth at all

For a long time, this app had **no server-side authentication whatsoever**. Every `page.tsx` under `/admin` and `/superadmin` was a server component that fetched and rendered real data (payments, bank details, router credentials) based on nothing but the tenant existing - not who was asking. `proxy.ts` (the middleware) does no auth checking either; by original design, it explicitly defers all validation to "the layout below" - and the layouts were `"use client"` components, which can't run before the server component has already fetched and sent the data.

The actual exposure: anyone who could reach the URL received a tenant's real payment history, bank account details, and router IPs in the server-rendered response, before a single line of client-side authorization logic ever ran. A client-side "flash" of the UI was the *visible* symptom that led to finding this - but fixing the flash alone would have done nothing, since the data was already in the HTML.

The gates that fixed it:

- `lib/tenant-context.ts`'s `requireTenantOwner(slug)` - the single gate every `/{tenantSlug}/admin/*` page calls *before* fetching any tenant data: resolves the tenant, verifies the session, confirms the caller owns this specific tenant (or is a superadmin, who gets view-only access - see below), and redirects/404s otherwise.
- `lib/server-auth.ts`'s `requireSuperAdmin()` - the equivalent gate for every `/superadmin/*` page.

### The client-side "flash" itself - a separate, smaller bug

`app/[tenantSlug]/admin/layout.tsx` and `app/(onboarding)/layout.tsx` checked `if (loading) return null` before rendering their children, but never checked the actual authorization outcome - so for one render cycle, protected UI would paint before a `useEffect`-driven redirect could kick the user back out. The fix: render nothing until every redirect condition has been positively ruled out, not just until loading has finished.

## Crossing subdomains

One domain-wide cookie, read by the server everywhere, and a browser store filled from the server: there is nothing per-origin left to disagree.

Under Firebase this was the hardest part of the app. The SDK kept its own client-side auth state per origin (IndexedDB), so `{slug}.ogawifi.online` looked signed out while the cookie said otherwise, and signing out on one subdomain left the apex signed in. Fixing that took a token exchange (`/api/auth/bootstrap`), a readable hint cookie (`session_present`), a reconciliation table (`lib/session-reconcile.ts`) and a sign-in-in-flight counter, and still produced a redirect loop between `/auth` and `/superadmin` twice. All of it is deleted. The rule it settled on - **the server's session is the only truth, and the browser asks rather than believes** - is now simply how it works, and `SignedInGate` cannot loop because the store it reads comes from the same cookie the server's guards read.

A sign-in on one subdomain is a sign-in everywhere, and a sign-out anywhere is a sign-out everywhere, because there is one cookie.

## Moving off Firebase

Accounts came across with their Firebase uid and password hash (`npm run auth:import`, from `firebase auth:export`), so nobody reset a password and every `users` row, voucher and payment still points at the right account.

- **Old passwords work once.** An imported account's `auth_account.password` is `firebase$<hash>$<salt>`. `lib/auth.ts` verifies that with Firebase's modified scrypt (`lib/firebase-scrypt.ts`, pinned against Firebase's published example by `npm run test:firebase-scrypt`) using the project's hash parameters (`FIREBASE_HASH_*`), and the sign-in route replaces it with Better Auth's own. A wrong parameter would mean nobody imported can sign in, so it is checked against real exported hashes on staging before cutover.
- **Old sessions last out their 5 days.** A browser still carrying the Firebase `session` cookie is accepted (`lib/session.ts`, `firebase-admin`'s `verifySessionCookie` - Auth, not Firestore) until it expires, so nobody is signed out by the switch. Sign-in and sign-out clear it.
- **Old emailed links do not.** A reset or verification link Firebase made before the switch carries a code our server does not know, and the page says it has expired, which it nearly has anyway (an hour for a reset). Asking again gives one of ours.
- After 30 days with no Firebase session left and no rollback, `firebase-admin`, `FIREBASE_*` and the project go (phase 7 step 7).

## Which tenant a request acts on

For an owner these are the same question, which is why the original `verifyOwnerWithTenant()` took the tenant from the caller's own account. For a superadmin they are not: a superadmin has `tenantId: null` by design, so that helper rejected them outright - meaning **every `/api/admin/*` route refused superadmins**, even though `requireTenantOwner()` explicitly lets them view those pages.

This was invisible for a long time because admin pages seed from server-rendered data and only *refetch* client-side, so the failure left the initial render on screen. It surfaced the moment a page was built that fetches entirely from the client.

The mechanism now:

- `lib/api-client.ts` attaches an **`x-tenant-slug`** header to every request, read from the browser's URL (`/{slug}/admin/...`).
- `verifyTenantAccessBySlug()` (`lib/auth-helpers.ts`) resolves and authorizes it: an owner is always scoped to their own tenant and a slug naming anyone else's is a 403; a superadmin must name one and may name any.

The header is a **hint, not a grant** - it is attacker-controllable and authorization is entirely server-side.

**Reads use it; writes deliberately do not.** All 17 mutating handlers stay on `verifyOwnerWithTenant()`, so a superadmin viewing a tenant remains read-only at the API layer, matching what the UI already enforces.

## Roles and what "superadmin can view, not edit" actually means

`verifyOwner()` (in `lib/auth-helpers.ts`) accepts both `"owner"` and `"superadmin"` tokens - this is the origin of every "a superadmin can see any tenant's admin area, but can't perform owner-only actions" behavior across the app. In practice this means: a superadmin visiting `/{tenantSlug}/admin/routers` sees the real data and the page renders, but every create/edit/delete button is conditionally hidden for that role in the UI - the server-side gate alone only decides *can this request be fetched*, not *can this specific action be performed*; each mutating component separately checks role before offering the action at all.

## A superadmin registering for the first time - a timing bug, now impossible

Under Firebase, the browser's auth listener fired the moment Firebase created the login, before `/api/auth/register` had written the profile, so a first-time superadmin could read "no role" and keep it for the session. Signup now makes login and profile in one server request before the browser knows anything, and the browser asks `/api/auth/me` rather than reading a profile itself, so there is no listener to lose the race. The lesson kept from it: the superadmin check runs on **every** sign-in, not only the first, so an account misassigned by a stale `SUPERADMIN_EMAIL` corrects itself at its next sign-in.

## Logins with no profile, behind a busy hotspot - 2026-11-29

Signup used to be two requests from the browser: `createUserWithEmailAndPassword` to Firebase, then `/api/auth/register` to make the profile. On 2026-11-29, between 13:03 and 13:46 UTC, five accounts at gex got the first and never the second: nginx shows no `register` request at all after each login was made, on a Starlink link dropping many connections (`499`s throughout). Without a document, `verifyAuthToken` answered every API call `401 User not found`, and the storefront showed that as "Unable to check availability", so one buyer tapped Buy six times in thirteen seconds; another made three accounts under three addresses before one worked. Nothing repaired it until the buyer happened to sign in again, because the login form also calls `register`.

Two fixes, either of which closes it:

- **Signup is one server request** (`app/api/auth/signup/route.ts`). The browser never holds a login without a profile. A retry whose first try did land gets `EMAIL_EXISTS`, and the form signs in with the password just typed instead (`components/auth/register-form.tsx`), so a lost answer costs nothing.
- **The server repairs a missing profile on first use** (`getSessionUser`, and sign-in), which also covers accounts made before the change. It only ever makes a customer, which is what signup would have made.

`npm run test:signup` (PGlite) pins both: a profile that cannot be written takes the login back out, and a retry starts clean. A 401 on the availability check now says to sign in again rather than "availability".

## The one place rules were the primary mechanism, and were wrong

`/tenants/{tenantId}` used to be `allow read: if true` with `allow update: if
isSuperAdminOrOwner(tenantId)` and no field restrictions. An owner is
authenticated in their own admin UI, so a single `updateDoc` from the browser
console could set `platformFeePercent: 0`, clear `monthlyFee`, flip
`subscriptionStatus` to `"active"`, or swap `planId` for a richer tier. The
public read also handed `accountNumber`, `accountName`, `bankName` and the
Paystack customer/subscription/subaccount codes to anyone who could guess a
tenant id.

Both are now closed (`read: if isSuperAdminOrOwner`, `update: if false`). The
app makes **no client-side writes anywhere** - every write already went through
the Admin SDK - so this removed a capability nothing used.

This is also why addon entitlements live in a closed subcollection rather than
as a field on the tenant: a flag the tenant can write is not a paywall.
→ `docs/addons.md`

## Email verification, and why it blocks nothing

**A customer registers from behind the captive portal's paywall, where their
inbox is unreachable.** The walled garden allows our domain, Monnify,
fonts/googleapis, firebaseapp and dicebear - no webmail, and adding webmail
would be free unmetered browsing for anyone in range. So at the moment a
customer signs up to buy, they cannot read an email of any kind. That single
fact decides the whole design:

- **Nothing is gated on verification.** A customer buys, connects and gets
  their voucher unverified. An owner completes onboarding and runs a portal
  unverified. A gate here would not improve data quality, it would end
  purchases.
- **It is not a security control, it is a data-quality one.** Nobody fakes
  their email to buy their own voucher. What actually happens is `gmial.com`,
  and the cost is the voucher email - the customer's only lasting copy of
  their credentials - going nowhere.
- **The notice is the entire mechanism**, and it only renders for a signed-in
  account, which is the first moment there is anything to act on.

It is mounted in exactly two places, one per audience: `TenantNav` for
customers and the tenant admin layout for owners. Not in pages - dropping it
into individual pages is how it first ended up on two of them, absent from the
rest, and once rendered outside the app shell entirely. `AppShell` lays its
children out as bands, so a fragment in the nav puts it under the nav on every
page with no per-page wiring.

One useful thing falls out of that placement rather than needing a rule: the
portal page does not render `TenantNav`, so a buyer mid-purchase is never
nagged about an inbox they cannot reach from behind the paywall.

The notice carries **one** action. It used to also link to the page where the
address can be changed, which turned a one-line banner into a decision - and
that route is already where the person ends up: the account page is in the
nav, and the notice renders there too, directly above the card that offers
the change.

That also means **OTP was the wrong tool** and was not built. It would have been a custom build with its own rate-limiting
and brute-force surface, to buy an experience advantage - staying in one tab
on a phone - that only pays off in the one place verification cannot happen
at all.

### Verification is useless without a way to change the address

Telling someone their email is unreachable and offering no way to correct it
is a dead end, so the two shipped together. `components/auth/account-email-card.tsx`
is shared by the customer profile page (`/{slug}/profile`, which did not exist
before) and tenant settings.

**The one rule the change flow follows: never require control of the old
mailbox.** Not controlling it is the commonest reason to want the change, so
the confirmation link goes to the **new** address and the old one is only ever
notified. A typo'd signup therefore self-heals: sign in, change the address,
confirm from the new inbox. The old address is told afterwards
(`account.email_changed`), which is the right shape for a safety net - it
cannot block anything.

The case that genuinely cannot self-heal is **typo'd email + lost password +
signed out**: no credential and no mailbox, and the password reset goes to the
dead address. That needs `auth_user.email` changed by hand (then `reconcileEmail`). The live session is
the asset, which is why the profile page must stay reachable without a
re-login.

### A card about an account must know whose account it is

`AccountEmailCard` and `NotificationSettings` both appear on tenant settings,
which a superadmin can open for any tenant. Both originally read the signed-in
user, so a superadmin saw **their own** email address with live buttons, and
notification switches that moved and then snapped back on a 403.

Neither could actually write to the tenant - `verifyOwnerWithTenant` refuses a
superadmin on every write - which is precisely why it was easy to miss. The
damage was in the reading: a superadmin "fixing" a tenant's wrong email would
have changed their own.

Both now take the owner's `uid` and compare it against the signed-in user.
Not the owner, and they render read-only with the tenant's real values. The
same rule that already governs the API ("a superadmin can view, not act") now
governs what the page claims to be about.

### Re-auth is enforced on the server

Changing an email is a full account takeover if a stolen session can do it
unchallenged: move the recovery address, then reset the password to it. So
`POST /api/auth/change-email` takes the current password in the same request
and checks it (`checkPassword`, `lib/email-identity.ts`) before any link is
made; wrong is a 401. Required whether or not the current address is
verified: the threat is the live session, and if anything it is worse
unverified, since the real owner gets no warning they can read.

(Under Firebase this was an `auth_time` window on the ID token, because the
Admin SDK that minted the link did not enforce recent sign-in itself. A
password in the request is simpler and cannot be satisfied by a refresh.)

### Where our copies of the address catch up

The change commits when the user clicks the link, so `applyEmailChange`
writes `auth_user.email` and then `reconcileEmail()` fixes whatever differs:
`users.email`, `tenants.ownerEmail`, and each tenant's customer row. The
login's address is the authority. A unique-violation at that moment (someone
took the address after the link was sent) is reported as in-use, not a 500.

**`Voucher.userEmail` and `Payment.userEmail` deliberately do not follow.**
They record who bought what, at the address they bought it under. Rewriting
them would quietly revise history, the same reasoning that forbids deleting a
voucher to clear reconciliation drift - and a receipt that no longer matches
the one the gateway sent is worse than one addressed to an old inbox.

The old address gets `account.email_changed` (always on), telling it what
happened and to contact support if it was not them. There is no undo link:
an undo link sent to an address the user may no longer control is a second
takeover path, and support can reverse it by hand.

## Emailed links: `/auth/action`

Every account link we send - confirm an address, change it, reset a password -
is our own single-use token (`lib/auth-tokens.ts`), and lands on
`/auth/action?mode=...&oobCode=...&continueUrl=...` on the apex. The page posts
the code to `POST /api/auth/action`, which spends it.

- **Stored hashed.** `auth_verification` keeps the sha256 of the token, never
  the token, so a database read cannot be turned into working links.
- **Spent atomically.** `DELETE ... RETURNING` takes the row; two clicks race
  and exactly one wins. The second sees "expired or already used".
- **Lifetimes by purpose:** reset 1 hour, email change 24 hours, verification
  3 days. Making a token also clears expired ones.
- **A reset can be read without being spent** (`check: true`), so the page
  shows whose password it is about to set before asking for one.
- **A reset ends every session** for that account, in the same transaction as
  the new password.

The query string keeps Firebase's names (`mode`, `oobCode`) so the page did not
change shape; the codes themselves are ours. A Firebase link from before the
move is an unknown code, so it reads as expired.

**It is on the apex and must stay there.** One fixed URL serves every tenant.
Returning to a subdomain afterwards is our own `window.location` redirect, with
the `continueUrl` validated through `lib/safe-redirect.ts` - it arrives in a
query string and ends up in a navigation, which is precisely the gadget that
module exists to close.

### Password reset

`POST /api/auth/password-reset` sends `account.password_reset` through Mailtrap,
and owes three things:

- **The same answer for everyone.** An address with no account gets the reply
  an account holder gets.
- **It cannot be switched off.** The catalog flags it `alwaysOn`; the
  superadmin page shows it locked.
- **A rate limit**, per IP and per address, or anyone could make our Mailtrap
  account mail any address on demand.

There is no fallback sender any more (Firebase used to be one). If we cannot
make the link the route answers 503 and the form says to try again; a failed
send after that is logged. One known leak: an address with an account takes
longer to answer, because something is sent.

## Firestore rules deny the client SDK everything

`firestore.rules` is one `if false`. Every read and write goes through the Admin
SDK, so authorization lives in exactly one place: API routes and server-component
gates. Don't go looking for business logic there.

It took three incidents to get here. A writable `tenants/{id}` let an owner edit
their own fee, a writable `users/{uid}` let a customer become superadmin, and
world-readable `platform`, `billingPlans` and `addons` let anyone with the project
id spend the shared daily read quota without signing in, which on Spark takes every
page down. Each opening also returned whole documents: the auth provider's tenant
read was sending an owner's bank details to the browser to render a business name.

If the browser needs something, write a route with named fields
(`/api/auth/me`, `/api/voucher/mine`, `lib/customer-voucher.ts`). The build fails if
the Firestore SDK returns to a chunk (`scripts/check-client-bundle.mts`). The trade
is that a voucher page polls once a minute while visible instead of holding a
listener, and the bundle lost about 1 MB, which matters most on the captive portal.

Postgres keeps the same rule: the browser has no database connection at all,
and row level security is on for every table with no policies, so the
Supabase API keys reach nothing (`npm run db:check`). `users.role` and
`users.tenantId` are what every request's authorization reads.

## Who is the superadmin

`/api/auth/register` (Firebase era) used to compare `SUPERADMIN_EMAIL` with an
`email` field in the JSON body, so any signed-in account could post the address
and receive the role. `npm run audit:security -- --target production` lists who
holds the role and is the way to check nobody did.

Now the grant happens only in `POST /api/auth/sign-in`, after the password has
been checked, from the login's own address (`lib/superadmin-identity.ts`). Two
levels:

- **Holding the address** is enough to keep a role the profile already records.
- **Being granted the role also takes a verified address.** Signup does not
  prove control of an address, and `SUPERADMIN_EMAIL` has named an address with
  no account before, so anyone could have claimed it first. A new superadmin
  confirms their email and signs in again. An unverified one stays `customer`:
  never a demotion. A changed `SUPERADMIN_EMAIL` does not demote the account
  that holds the role either; that is a manual step.

## Calling a router: a guard of its own

`routerIp` is typed by a tenant, and this server fetches it. `lib/router-address.ts`
allows a literal IPv4 address with an optional port, on a public unicast address or
this product's tunnel subnet. `mikrotikRequest` enforces it, so no call site can
forget, and it sets `redirect: "error"`, because a public address could otherwise
redirect us to loopback after passing the check. `npm run test:router-address`
proves both. It is separate from `lib/safe-fetch.ts` because tunnel addresses are
private by design.

**Known limit:** an owner can aim at another tenant's tunnel address. They would
still need that router's credentials, and all they learn otherwise is reachability.

**Run `npm run audit:security` before loosening or deploying this.** A stored address
it refuses is a venue that stops selling.

## Fetching a URL a tenant gave us

Decision hooks (`docs/decision-hooks.md`) are the first place this server
fetches a URL a tenant typed, on every purchase attempt. Done with plain
`fetch`, that is server-side request forgery on demand: the metadata address,
the WireGuard manager on loopback, another tenant's router over the tunnel.

`lib/safe-fetch.ts` is the only way to do it, and `npm run test:safe-fetch` is
the gate (65 hostile cases, including every IP notation, IPv4-mapped IPv6,
NAT64 and 6to4, and a hostname resolving to a mix of public and private
addresses):

- `https:`, port 443, no credentials, no IP literal in any notation;
- **every** resolved address checked inside undici's connect-time `lookup`,
  so the address checked is the address connected to (no rebinding gap);
- an allowlist, `ipaddr.js` `range() === "unicast"`, not a list of bad
  ranges to keep up to date;
- no redirects, 2xx only, one deadline over the whole exchange, a byte cap.

The save-time resolve in the hook routes is a courtesy for typos. The
connect-time check is the control.

**Never use it for router calls, and never loosen it for them.** A router's
WireGuard address is private by design; `lib/mikrotik.ts` stays separate.

Hook signing secrets have to be recoverable (we sign with them), so they are
encrypted, not hashed: AES-256-GCM under `HOOK_SECRETS_KEY`, which exists only
in the environment. A Firestore export does not reveal them. Changing that key
once hooks exist makes every stored secret unreadable.

## Superadmin has no second factor, by choice

Decided 2026-11-02, under Firebase: its TOTP needed the Identity Platform upgrade, which caps a
Spark project at 3,000 daily active users, and neither that cap nor a paid plan is
wanted. A TOTP system of our own is more than this one account justifies. So the
protection is the account itself: a long unique password, and a strong second factor
on the mailbox, since password reset goes there. `npm run audit:security` lists who
holds the role.

## Router passwords

`lib/router-credentials.ts` is the only code that reads or writes a stored router
login. It has to be recoverable, because we log in with it, so it is encrypted
(AES-256-GCM, `lib/secret-box.ts`) under `ROUTER_SECRETS_KEY`, a key of its own.
`npm run test:router-credentials` fails on a direct `.routerPass` read elsewhere.

**The login never goes to the browser.** `RouterSchema` is the read model pages pass
to client components as props, so it leaves out `routerUser` and `routerPass`: a
field on it ends up in the page source. It once carried both, which put each owner's
plaintext router password in the HTML of their routers and locations pages. That is
also why the edit form starts with an empty username: blank means keep.

**Turning encryption on, in this order.** Each step leaves everything working:

1. Deploy a build containing this code. An older build cannot read an encrypted
   password, so never set the key before that, and **do not roll back past this code
   after step 4 without restoring the plaintext.**
2. `openssl rand -base64 32` into `ROUTER_SECRETS_KEY` in **both** local env files,
   the same value in each: dev and production share one Firebase project, so a
   different dev key writes passwords production cannot open. Keep a copy off the VPS.
3. `npm run env:push -- ROUTER_SECRETS_KEY` (needs the owner's sign-off, like any
   credential), restart. New and changed passwords are now encrypted.
4. `npm run routers:encrypt`, then `npm run routers:encrypt -- --apply`. Each value is
   decrypted and compared before the plaintext goes. `npm run audit:security` should
   then report 0 plaintext passwords.

**Losing or changing the key is an outage:** voucher sales through every encrypted
router stop until each owner retypes the password. `routerPassKeyVersion` leaves room
for rotation, but only version 1 exists. With a bad key, `router-health` records an
error instead of reporting routers offline, so owners are not told of an outage they
are not having. The purchase fails and is retried as after any other read failure.

## API keys

Tenants' systems authenticate to `/api/v1` with `ogw_live_<keyId>_<secret>`
(`lib/api-keys.ts`, `docs/public-api.md`).

- **Both parts base62**, so splitting on `_` cannot cut a secret in half. A
  base64url secret would contain underscores.
- **SHA-256 of the secret only**, compared in constant time. A slow hash would
  protect nothing a 190-bit random secret needs protecting from, and would
  cost every request.
- **Looked up by the key id embedded in the key**, never queried by hash.
  `tenantId` comes from that record and nowhere else.
- **One 401 for every way a key is wrong**, revoked included, so probing
  teaches nothing. Scope is checked only after the key is proven.
- **Revocation is immediate**: the record cache is invalidated in the one
  process that serves requests.
- **The API Access addon is checked on every request** (402 if it lapsed),
  unlike hook execution, which is never gated.
- **Serializers name every field they publish** (`lib/public-api-serializers.ts`);
  nothing is a spread of a stored document. `npm run test:public-api` fails if
  a voucher password, MAC, router detail or subaccount code ever appears.

