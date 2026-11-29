"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { AlertCircle } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/system/dialog";
import { Panel } from "@/components/system/surface-card";
import { limitLabel } from "@/lib/plan-limit-catalog";
import { toast } from "@/components/ui/toast";
import { useAuth } from "@/providers/auth-provider";
import { Step2ChoosePlan } from "@/components/onboarding/step-choose-plan";
import type { OnboardingPlan } from "@/components/onboarding/types";
import { formatDay, formatNaira } from "@/lib/utils";
import { leaveForCheckout } from "@/lib/checkout-return";

/**
 * An owner moving themselves between billing tiers.
 *
 * ## Why this is not the onboarding wizard
 *
 * There was an idea to send a lapsed tenant back through `/onboarding` and
 * reuse the whole four-step flow for this. It does not survive contact with
 * what that flow does: `create-tenant` makes a new tenant and grants
 * a fresh waiver whenever the chosen plan has `trialDays` - so a tenant who
 * lapsed and went round again would collect a new free month every time.
 *
 * What is worth reusing is the *card*, and that is what happens here:
 * `Step2ChoosePlan` is the same component onboarding renders, so a plan
 * reads identically whether you are choosing it for the first time or
 * switching to it two years in.
 *
 * ## The acknowledgement
 *
 * A smaller plan has smaller limits, and the tenant who needs a cheaper plan
 * is usually the one already over them. Refusing the downgrade would leave
 * them with "pay or leave", which is how an account is lost rather than
 * downgraded. So it is allowed, and what it pauses is spelled out and has to
 * be ticked.
 *
 * The wording of those consequences comes from the server
 * (`lib/plan-change.ts`) rather than being written here, because the same
 * function decides whether the tick is required. A warning phrased in the
 * browser and a rule enforced on the server drift, and the direction they
 * drift in is "warned about the wrong thing".
 *
 * ## When the move happens
 *
 * Also the server's (`planChangeTiming`, lib/plan-change.ts), sent with each
 * plan as `change`, so the price and date shown are the ones PATCH acts on:
 * at once; after paying the difference for the paid time left (an upgrade);
 * or when the paid time runs out (a cheaper plan).
 */
type PlanChange =
  | { kind: "now" }
  | { kind: "top-up"; amountKobo: number; paidThrough: string }
  | { kind: "scheduled"; effectiveAt: string };

interface PlanOption extends OnboardingPlan {
  breaches: {
    limit: "maxRouters" | "maxLocations" | "maxCustomers";
    current: number;
    allowed: number;
    consequence: string;
  }[];
  /** Null for the plan they are on. */
  change: PlanChange | null;
  overflowFeePercent?: number | null;
}

/** What a plan costs from now on, as one phrase. */
function feePhrase(plan: OnboardingPlan): string {
  if (plan.monthlyFee > 0) return `${formatNaira(plan.monthlyFee)} a month`;
  if (plan.platformFeePercent > 0) return `no monthly fee, with ${plan.platformFeePercent}% of each sale`;
  return "no monthly fee";
}

export function PlanChangeDialog({
  currentPlanId,
  currentPlanName,
}: {
  currentPlanId: string;
  currentPlanName: string;
}) {
  const router = useRouter();
  const { user } = useAuth();

  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [plans, setPlans] = useState<PlanOption[]>([]);
  const [scheduled, setScheduled] = useState<{ planId: string; planName: string; effectiveAt: string } | null>(null);
  const [hasOverflowTerms, setHasOverflowTerms] = useState(false);
  const [overflowMode, setOverflowMode] = useState<"overflow" | "hard_cap" | null>(null);
  const [selectedId, setSelectedId] = useState(currentPlanId);
  const [accepted, setAccepted] = useState(false);

  /**
   * Fetched when the button is clicked, not from an effect on `open`.
   *
   * Both would work, and the effect version is what this started as - but
   * the fetch is a *consequence of the click*, not a synchronisation with
   * anything, so an effect is the wrong tool and `react-hooks/set-state-in-effect`
   * says so. Doing it here also means the request is already in flight
   * before the dialog has finished animating in.
   *
   * Loaded on open rather than with the page because the usage counts behind
   * the breach calculation are three aggregate reads, and most visits to
   * settings are not about changing plan.
   */
  const openDialog = async () => {
    setOpen(true);
    setLoading(true);
    setError(null);
    try {
      const token = await user?.getIdToken();
      const response = await fetch("/api/admin/billing/plan", {
        headers: { Authorization: `Bearer ${token}` },
      });
      const json = await response.json();
      if (!json.success) throw new Error(json.error || "Couldn't load plans");
      setPlans(json.data.plans);
      setScheduled(json.data.scheduled ?? null);
      setHasOverflowTerms(json.data.hasOverflowTerms === true);
      setOverflowMode(json.data.overflowMode ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't load plans");
    } finally {
      setLoading(false);
    }
  };

  const selected = plans.find((plan) => plan.id === selectedId) ?? null;
  const breaches = selected && selected.id !== currentPlanId ? selected.breaches : [];
  const needsAcknowledgement = breaches.length > 0;
  const unchanged = selectedId === currentPlanId;
  const alreadyBooked = scheduled !== null && selectedId === scheduled.planId;
  const change = selected && !unchanged ? selected.change : null;

  const submit = async () => {
    if (!selected) return;
    setSaving(true);
    setError(null);
    try {
      const token = await user?.getIdToken();
      const response = await fetch("/api/admin/billing/plan", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          planId: selected.id,
          acceptFrozenLimits: accepted,
        }),
      });
      const json = await response.json();
      if (!json.success) throw new Error(json.error || "Couldn't change plan");

      if (json.data.action === "checkout") {
        // The difference for the paid time left. The move happens when the
        // payment is applied, back on /payment-return. `saving` stays on: the
        // page is leaving.
        leaveForCheckout(json.data.checkoutUrl, json.data.reference, { kind: "billing", back: "settings" });
        return;
      }
      if (json.data.action === "scheduled") {
        toast.add({
          title: `Moving to ${selected.name} on ${formatDay(new Date(json.data.effectiveAt as string))}`,
          description: `You keep ${currentPlanName} until then, because you've paid for it. You can change your mind from Settings.`,
          type: "success",
        });
        setSaving(false);
        setOpen(false);
        router.refresh();
        return;
      }

      const paidUntil =
        json.data.paidAhead && json.data.paidThrough ? new Date(json.data.paidThrough as string) : null;
      const fee = formatNaira(selected.monthlyFee);
      toast.add({
        title: `You're on ${selected.name}`,
        description:
          selected.monthlyFee === 0
            ? "There's no monthly fee on this plan."
            : paidUntil
              ? `You've paid until ${formatDay(paidUntil)}. From then, your plan fee is ${fee} a month, paid from Settings.`
              : `Your plan fee is now ${fee} a month. Please pay it from Settings to keep selling.`,
        type: "success",
      });
      setSaving(false);
      setOpen(false);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't change plan");
      setSaving(false);
    }
  };

  return (
    <>
      <Button variant="outline" size="sm" onClick={openDialog}>
        Change plan
      </Button>

      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          // Reset on close, so reopening never shows a tick the owner gave
          // for a plan they then backed out of.
          if (!next) {
            setSelectedId(currentPlanId);
            setAccepted(false);
            setError(null);
          }
        }}
      >
        <DialogContent className="sm:max-w-175">
          <DialogHeader>
            <DialogTitle>Change your plan</DialogTitle>
            <DialogDescription>
              You&apos;re on {currentPlanName}. Your vouchers, customers and
              routers are not deleted by any change here.
              {scheduled
                ? ` You're moving to ${scheduled.planName} on ${formatDay(new Date(scheduled.effectiveAt))}.`
                : ""}
            </DialogDescription>
          </DialogHeader>

          <div className="-mx-6 no-scrollbar max-h-[60vh] space-y-6 overflow-y-auto px-6">
            <Step2ChoosePlan
              state={{ planId: selectedId }}
              updateField={(field, value) => {
                if (field !== "planId") return;
                setSelectedId(String(value));
                // A tick belongs to one plan. Carrying it to the next one
                // would let somebody acknowledge a 2-router cap and land on
                // a 1-router plan without being asked again.
                setAccepted(false);
              }}
              plans={plans}
              plansLoading={loading}
              heading="Pick a plan"
              description="Your current plan is selected"
            />

            {selected && !unchanged && hasOverflowTerms && selected.limits.maxCustomers !== null && (
              // Moving plan takes on its overflow terms (lib/plan-change-apply.ts).
              <p className="text-xs text-muted-foreground">
                {selected.overflowFeePercent === null || selected.overflowFeePercent === undefined || selected.billingModel === "free"
                  ? `On ${selected.name}, new customers are turned away once you reach ${selected.limits.maxCustomers}.`
                  : overflowMode === "hard_cap"
                    ? `On ${selected.name}, new customers are turned away once you reach ${selected.limits.maxCustomers}, as you chose. You can switch to keep selling, at ${selected.overflowFeePercent}% of those sales, from Settings.`
                    : `On ${selected.name}, customers beyond your ${selected.limits.maxCustomers} can still buy, with ${selected.overflowFeePercent}% of their sales to OgaWiFi, unless you choose to stop taking new customers.`}
              </p>
            )}

            {selected && change?.kind === "top-up" && (
              <Panel className="space-y-1 text-sm">
                <p>
                  You&apos;ve paid for {currentPlanName} until{" "}
                  {formatDay(new Date(change.paidThrough))}. Moving now costs{" "}
                  <span className="font-medium">{formatNaira(change.amountKobo)}</span>, the
                  difference between the two plans for the days left.
                </p>
                <p className="text-xs text-muted-foreground">
                  Your billing date stays the same. From{" "}
                  {formatDay(new Date(change.paidThrough))}, {selected.name} is{" "}
                  {feePhrase(selected)}.
                </p>
              </Panel>
            )}

            {selected && change?.kind === "scheduled" && (
              <Panel className="space-y-1 text-sm">
                <p>
                  You&apos;ve paid for {currentPlanName} until{" "}
                  {formatDay(new Date(change.effectiveAt))}, so you keep it until
                  then and move to {selected.name} on that day.
                </p>
                <p className="text-xs text-muted-foreground">
                  From then, {selected.name} is {feePhrase(selected)}. Nothing is
                  refunded or charged for the time you&apos;ve paid for, and you can
                  change your mind before then.
                </p>
              </Panel>
            )}

            {needsAcknowledgement && (
              <div className="space-y-3">
                <Alert variant="destructive">
                  <AlertCircle className="h-4 w-4" />
                  <AlertDescription>
                    {selected?.name} is smaller than what you&apos;re running
                    now. Nothing is deleted, but some things stop being
                    possible.
                  </AlertDescription>
                </Alert>

                <Panel className="space-y-3 text-sm">
                  {breaches.map((breach) => (
                    <div key={breach.limit} className="space-y-1">
                      <div className="flex justify-between gap-3">
                        <span className="text-muted-foreground">
                          {limitLabel(breach.limit, { qualified: true })}
                        </span>
                        <span className="font-medium">
                          {breach.current} now, {breach.allowed} allowed
                        </span>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {breach.consequence}
                      </p>
                    </div>
                  ))}
                </Panel>

                <Label className="flex items-start gap-2 text-sm font-normal">
                  <Checkbox
                    checked={accepted}
                    onCheckedChange={(checked) => setAccepted(checked === true)}
                    className="mt-0.5"
                  />
                  <span>
                    I understand this pauses the things listed above until
                    I&apos;m back under the limits.
                  </span>
                </Label>
              </div>
            )}

            {error && (
              <Alert variant="destructive">
                <AlertCircle className="h-4 w-4" />
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
          </div>

          <DialogFooter className="flex flex-row">
            <Button
              variant="outline"
              onClick={() => setOpen(false)}
              disabled={saving}
              className="flex-1"
            >
              Never mind
            </Button>
            <Button
              onClick={submit}
              disabled={
                saving ||
                loading ||
                unchanged ||
                alreadyBooked ||
                (needsAcknowledgement && !accepted)
              }
              className="flex-1"
            >
              {saving
                ? change?.kind === "top-up"
                  ? "Opening payment..."
                  : "Changing..."
                : unchanged
                  ? "Pick a different plan"
                  : alreadyBooked
                    ? "Already booked"
                    : change?.kind === "top-up"
                      ? `Pay ${formatNaira(change.amountKobo)} and move`
                      : change?.kind === "scheduled"
                        ? `Move on ${formatDay(new Date(change.effectiveAt))}`
                        : `Move to ${selected?.name ?? "this plan"}`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
