import { requireTenantOwner } from "@/lib/tenant-context";
import { tenantUrl } from "@/lib/tenant-url";
import { describeFeeDiscount, formatDay, formatNaira } from "@/lib/utils";
import {
  SurfaceCard,
  SurfaceCardContent,
  SurfaceCardHeader,
  SurfaceCardTitle,
} from "@/components/system/surface-card";
import { PageHeader } from "@/components/system/page-header";
import { MaskedValue } from "@/components/system/masked-value";
import { Badge } from "@/components/ui/badge";
import { PortalLinkField } from "@/components/tenant/portal-link-field";
import { resolveSellingLocation } from "@/lib/selling-location";
import { NotificationSettings } from "@/components/tenant/notification-settings";
import { PortalSettings } from "@/components/tenant/portal-settings";
import { BrandingSettings } from "@/components/tenant/branding-settings";
import { planIncludesBranding } from "@/lib/portal-branding";
import { AccountEmailCard } from "@/components/auth/account-email-card";
import { getNotificationSettings } from "@/lib/notification-prefs";
import { getPlanFeeState } from "@/lib/fee-waivers";
import { getServerUser } from "@/lib/server-auth";
import { PlanPayment } from "@/components/tenant/plan-payment";
import { PayoutAccountCard } from "@/components/tenant/payout-account-card";
import { PlanChangeDialog } from "@/components/tenant/plan-change-dialog";
import { ScheduledPlanChangeNotice } from "@/components/tenant/scheduled-plan-change";
import { OverflowChoice } from "@/components/tenant/overflow-choice";
import { getTenantDocById } from "@/lib/tenant-cache";
import { parseOverflowTerms } from "@/lib/overflow";
import { getOverflowMonthSummary } from "@/lib/overflow-statement";
import { PlanUsagePanel } from "@/components/tenant/plan-usage-panel";
import { getPlanUsage } from "@/lib/plan-usage";

/** A label over its value - the unit every panel on this page is built from. */
function Field({
  label,
  children,
  mono,
}: {
  label: string;
  children: React.ReactNode;
  mono?: boolean;
}) {
  return (
    <div>
      <p className="text-xs text-muted-foreground">{label}</p>
      <div className={mono ? "font-mono font-medium" : "font-medium"}>
        {children}
      </div>
    </div>
  );
}

export default async function TenantSettingsPage({
  params,
}: {
  params: Promise<{ tenantSlug: string }>;
}) {
  const { tenantSlug } = await params;

  const tenant = await requireTenantOwner(tenantSlug);

  // Read here rather than in the client component so the switches render in
  // their real positions on first paint - a toggle that flicks from on to off
  // after a fetch reads as the page undoing the owner's last change.
  const notifications = await getNotificationSettings(tenant.id);

  // Whether the plan fee is owed, waived or already being collected. Derived
  // from the clock and the tenant's waivers, so it is right the moment a
  // waiver runs out with nothing having to run.
  const planFee = await getPlanFeeState(tenant.id);

  // The overflow terms this tenant was given (lib/overflow-terms.ts). Read
  // from the raw document: `Tenant` is parsed and drops fields it does not
  // list. Null until the notice has gone out, and then the choice shows.
  const overflowTerms = parseOverflowTerms((await getTenantDocById(tenant.id))?.overflow);

  // This month's sales beyond the limit against the next plan up, for a
  // tenant charged overflow this month (lib/overflow-statement.ts says the
  // same once the month is over).
  const overflowMonth = overflowTerms ? await getOverflowMonthSummary(tenant.id, tenant.planId) : null;

  // Decides whether the branding controls are live or point at changing
  // plan. The route refuses a save without it regardless.
  const brandingIncluded = await planIncludesBranding(tenant.planId);

  // Counted live, the way the limits are enforced (lib/plan-usage.ts). Shown
  // to a superadmin too: what a tenant is using is how a support question
  // about being "full" gets answered.
  const usage = await getPlanUsage(tenant.id, tenant.planId);

  // A superadmin viewing this page sees the state and no buttons. The API
  // behind them is owner-only regardless; this just stops offering an action
  // that would be refused.
  const viewer = await getServerUser();
  const isOwner = viewer?.role === "owner" && viewer.tenantId === tenant.id;

  // Same shape as the onboarding completion screen, so the link an owner
  // copies here is byte-identical to the one they were first given.
  const portalUrl = tenantUrl(tenant.slug);

  // The locations a link can open on: the selling ones, the same list the
  // storefront's own picker offers. Past one, the field offers a link each.
  const selling = await resolveSellingLocation({
    tenantId: tenant.id,
    mode: "storefront",
    requestedKey: null,
  });
  const linkLocations =
    selling.kind === "known" || selling.kind === "choose"
      ? selling.choices.map((c) => ({ key: c.key, name: c.name }))
      : [];

  // Pricing shown here is the tenant's own snapshotted fields (locked in at
  // signup), not a live lookup against the current plan definition - editing
  // a plan later must never retroactively change an existing tenant's price.

  return (
    <div className="space-y-6">
      <PageHeader
        title="Settings"
        description="Your business and billing information"
      />

      <SurfaceCard>
        <SurfaceCardHeader>
          <SurfaceCardTitle>Business info</SurfaceCardTitle>
        </SurfaceCardHeader>
        <SurfaceCardContent className="space-y-4 text-sm">
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Business name">{tenant.businessName}</Field>
            <Field label="Status">
              <Badge
                variant={tenant.status === "active" ? "default" : "destructive"}
              >
                {tenant.status}
              </Badge>
            </Field>
          </div>
          {/* Full width: a complete URL doesn't fit a third of the row. */}
          <PortalLinkField url={portalUrl} locations={linkLocations} />
        </SurfaceCardContent>
      </SurfaceCard>

      <SurfaceCard
        // A node rather than an action spec: this slot manages its own
        // dialog, and a spec would stretch a click target over the whole
        // card and swallow everything in it.
        action={
          planFee ? (
            // Two actions, because there are two ways out of an unpaid fee
            // and offering only the first makes "pay" the sole option for a
            // tenant whose problem is that they cannot. Changing plan is
            // deliberately available in every state, not just the overdue
            // one - somebody outgrowing their tier should not have to lapse
            // first to find the control.
            <div className="flex flex-wrap gap-2">
              {isOwner && (
                <PlanChangeDialog
                  currentPlanId={tenant.planId}
                  currentPlanName={planFee.planName || tenant.planName}
                />
              )}
              <PlanPayment
                status={planFee.status}
                monthlyFee={planFee.monthlyFee}
                planName={planFee.planName || tenant.planName}
                quote={
                  planFee.quote && {
                    amountKobo: planFee.quote.amountKobo,
                    discountKobo: planFee.quote.discountKobo,
                    from: planFee.quote.from.toISOString(),
                    to: planFee.quote.to.toISOString(),
                  }
                }
                locked={planFee.locked}
                canManage={isOwner}
              />
            </div>
          ) : null
        }
      >
        <SurfaceCardHeader>
          <SurfaceCardTitle>Billing plan</SurfaceCardTitle>
        </SurfaceCardHeader>
        <SurfaceCardContent className="grid gap-4 text-sm sm:grid-cols-3">
          <Field label="Plan">
            {tenant.planName || (
              <span className="text-muted-foreground">Not set</span>
            )}
          </Field>
          <Field label="Monthly fee">
            {tenant.monthlyFee === 0 ? (
              "Free"
            ) : planFee?.status === "waived" ? (
              <>
                <span className="text-muted-foreground line-through">
                  {formatNaira(tenant.monthlyFee)}
                </span>{" "}
                <Badge variant="secondary">
                  {describeFeeDiscount(
                    planFee.monthlyFee,
                    planFee.discountKobo
                  ).label}
                  {planFee.waiverEndsAt
                    ? ` until ${formatDay(planFee.waiverEndsAt)}`
                    : ""}
                </Badge>
              </>
            ) : planFee?.status === "paid" && planFee.paidThrough ? (
              <>
                {formatNaira(tenant.monthlyFee)}{" "}
                <Badge variant="secondary">
                  Paid until {formatDay(planFee.paidThrough)}
                </Badge>
              </>
            ) : planFee?.status === "payment-due" ? (
              <>
                {formatNaira(tenant.monthlyFee)}{" "}
                <Badge variant={planFee.locked ? "destructive" : "secondary"}>
                  {planFee.locked
                    ? "Unpaid: new sales paused"
                    : planFee.locksAt
                      ? `Due: pay by ${formatDay(planFee.locksAt)}`
                      : "Due"}
                </Badge>
              </>
            ) : (
              formatNaira(tenant.monthlyFee)
            )}
          </Field>
          <Field label="Platform fee">{tenant.platformFeePercent}%</Field>
          {overflowMonth && (
            <p className="text-xs text-muted-foreground sm:col-span-3">
              This month, {overflowMonth.sales} {overflowMonth.sales === 1 ? "sale" : "sales"} came from
              customers beyond your limit, {formatNaira(overflowMonth.commissionKobo)} to OgaWiFi.{" "}
              {overflowMonth.upgradeNote}
            </p>
          )}
          {planFee?.scheduledChange && (
            <ScheduledPlanChangeNotice
              currentPlanName={planFee.planName || tenant.planName}
              newPlanName={planFee.scheduledChange.planName}
              effectiveAt={planFee.scheduledChange.effectiveAt.toISOString()}
              canManage={isOwner}
            />
          )}
        </SurfaceCardContent>
        {usage.lines.length > 0 && (
          <SurfaceCardContent>
            <PlanUsagePanel usage={usage} tenantSlug={tenantSlug} />
          </SurfaceCardContent>
        )}
      </SurfaceCard>

      {/* Its own card, shaped like Renewals: a setting, not a fact about the
          plan. Only once overflow has started for this tenant, with the
          rate and limit they were given, never the plan's live values. */}
      {overflowTerms && overflowTerms.feePercent !== null && overflowTerms.maxCustomers !== null && (
        <OverflowChoice
          initialMode={overflowTerms.mode}
          feePercent={overflowTerms.feePercent}
          maxCustomers={overflowTerms.maxCustomers}
          canEdit={isOwner}
        />
      )}

      <PayoutAccountCard
        bankName={tenant.bankName ?? null}
        accountLast4={tenant.accountNumber ? tenant.accountNumber.slice(-4) : null}
        accountName={tenant.accountName ?? null}
        payeeReady={Boolean(tenant.knomadPayeeReference)}
        canManage={isOwner}
      />

      {/*
        Keyed to the tenant's owner, not to whoever is looking. A superadmin
        viewing this page sees the tenant's address, read only - without the
        uid they saw their own, with working buttons, on someone else's
        settings page.
      */}
      <AccountEmailCard
        accountUid={tenant.ownerUid}
        accountEmail={tenant.ownerEmail}
        description="Sales summaries and alerts about failed sales or an offline router are sent here, and it is how you sign in."
      />

      <NotificationSettings initial={notifications} ownerUid={tenant.ownerUid} />

      {/*
        Read straight off the tenant document rather than through an endpoint
        of its own, which is also how the captive portal gets them: both
        pages already load this record, so these fields cost nothing to
        show anywhere.
      */}
      <PortalSettings
        initial={{
          portalMacNotice: tenant.portalMacNotice,
          portalAutoLogin: tenant.portalAutoLogin,
          supportPhone: tenant.supportPhone,
          supportPhoneIsWhatsapp: tenant.supportPhoneIsWhatsapp,
        }}
        canEdit={isOwner}
      />

      <BrandingSettings
        initial={{
          logo: tenant.branding.logo,
          accentColor: tenant.branding.accentColor,
        }}
        included={brandingIncluded}
        canEdit={isOwner}
        businessName={tenant.businessName}
      />

      <SurfaceCard>
        <SurfaceCardHeader>
          <SurfaceCardTitle>Bank account</SurfaceCardTitle>
        </SurfaceCardHeader>
        <SurfaceCardContent className="grid gap-4 text-sm sm:grid-cols-3">
          <Field label="Bank">{tenant.bankName}</Field>
          <Field label="Account number" mono>
            {tenant.accountNumber ? (
              <MaskedValue value={tenant.accountNumber} />
            ) : (
              <span className="text-muted-foreground">Not set</span>
            )}
          </Field>
          <Field label="Account name">{tenant.accountName}</Field>
        </SurfaceCardContent>
      </SurfaceCard>
    </div>
  );
}
