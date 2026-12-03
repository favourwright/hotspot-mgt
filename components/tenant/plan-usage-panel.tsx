import Link from "next/link";
import { Ban, TriangleAlert } from "lucide-react";

import { cn, formatDay } from "@/lib/utils";
import { MeterBar, MeterOpenTrack } from "@/components/system/meter";
import { tenantHref } from "@/lib/tenant-url";
import { CUSTOMER_OVERFLOW, PLAN_LIMIT_CATALOG, needsAttention } from "@/lib/plan-limit-catalog";
import type { PlanUsage, PlanUsageLine } from "@/lib/plan-usage";

/**
 * How much of each plan limit the tenant is using, inside the Billing plan
 * card, next to the control that changes the plan.
 *
 * A meter list: a name, a figure and a bar per limit, bars aligned. Active
 * customers leads and is explained, because it is the only limit that stops
 * sales and the only one whose number an owner cannot work out for
 * themselves (a rolling 30 days, not everyone who ever bought). The others
 * are a line each.
 *
 * The bars are the app's own (`MeterBar`). Past the warning an icon and
 * words appear, in the same terms as the limit emails, so an owner arriving
 * from one reads the same thing here. Red is kept for a limit that is
 * turning customers away. Running out of routers or codes is a warning:
 * nothing is lost, the owner just cannot add more.
 *
 * Counts, not percentages: "3 more new customers" is something an owner can
 * act on, "94%" is not.
 */

/**
 * Three states, two bar colours: the bar is the app's own (`MeterBar`, the
 * same hue every data meter uses), and only a limit turning customers away
 * goes red. "Close to" is said by the icon and words under the bar, not by a
 * third hue the rest of the app never uses.
 */
type Tone = "calm" | "warn" | "danger";

function toneFor(line: PlanUsageLine): Tone {
  if (!needsAttention(line.state)) return "calm";
  const stopsSales = PLAN_LIMIT_CATALOG[line.key].stops === "sales";
  return stopsSales && line.state !== "approaching" ? "danger" : "warn";
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function Bar({ line, tone }: { line: PlanUsageLine; tone: Tone }) {
  if (line.allowed === null) return <MeterOpenTrack />;
  if (line.allowed === 0) return null;
  return (
    <MeterBar
      role="meter"
      ratio={line.used / line.allowed}
      critical={tone === "danger"}
      aria-valuenow={line.used}
      aria-valuemax={line.allowed}
      aria-label={`${PLAN_LIMIT_CATALOG[line.key].usageLabel ?? PLAN_LIMIT_CATALOG[line.key].label}: ${line.used} of ${line.allowed}`}
    />
  );
}

function Figure({ line }: { line: PlanUsageLine }) {
  if (line.allowed === null) {
    return (
      <span className="text-sm tabular-nums">
        <span className="font-medium">{line.used}</span>
        <span className="text-muted-foreground"> · Unlimited</span>
      </span>
    );
  }
  return (
    <span className="text-sm tabular-nums">
      <span className="font-medium">{line.used}</span>
      <span className="text-muted-foreground"> of {line.allowed}</span>
    </span>
  );
}

function StatusLine({ tone, children }: { tone: Tone; children: React.ReactNode }) {
  if (tone === "calm") return <p className="text-xs text-muted-foreground">{children}</p>;
  const Icon = tone === "danger" ? Ban : TriangleAlert;
  // Words in text inks, as the data meters do: red only for the danger
  // state, and a warning in the foreground with its icon in the bar's hue.
  return (
    <p
      className={cn(
        "flex items-start gap-1.5 text-xs font-medium",
        tone === "danger" ? "text-destructive" : "text-foreground"
      )}
    >
      <Icon
        className="mt-px size-3.5 shrink-0"
        style={tone === "warn" ? { color: "var(--chart-4)" } : undefined}
        aria-hidden
      />
      <span>{children}</span>
    </p>
  );
}

function customerStatus(line: PlanUsageLine): string {
  const { allowed, used, state } = line;
  if (allowed === null) return "Your plan has no customer limit.";
  const left = Math.max(allowed - used, 0);
  // Selling beyond the limit: "turned away" would be false (lib/plan-limit-catalog.ts).
  if (line.overflow) {
    const { feePercent, charging } = line.overflow;
    if (state === "at" || state === "over") return `At your limit. ${CUSTOMER_OVERFLOW.atLimit(feePercent, charging)}`;
    if (state === "approaching") return `Close to your limit. ${CUSTOMER_OVERFLOW.approaching(left, feePercent, charging)}`;
    return `${plural(left, "seat", "seats")} left within your limit.`;
  }
  const room = `${plural(left, "more new customer", "more new customers")} before new ones are turned away.`;
  if (state === "approaching") return `Close to your limit. ${room}`;
  if (state === "at") return "At your limit. New customers are being turned away.";
  if (state === "over")
    return `Over your limit after a plan change. New customers are turned away until you are under ${allowed}.`;
  return room.charAt(0).toUpperCase() + room.slice(1);
}

function CustomersRow({ line, tenantSlug }: { line: PlanUsageLine; tenantSlug: string }) {
  const def = PLAN_LIMIT_CATALOG.maxCustomers;
  const tone = toneFor(line);
  return (
    <div className="space-y-2">
      <div className="flex items-baseline justify-between gap-3">
        <Link
          href={tenantHref(tenantSlug, def.managePath ?? "/admin")}
          className="text-sm font-medium hover:underline"
        >
          {def.usageLabel ?? def.label}
        </Link>
        <Figure line={line} />
      </div>
      <Bar line={line} tone={tone} />
      <StatusLine tone={tone}>{customerStatus(line)}</StatusLine>
      <p className="text-xs text-muted-foreground">
        {def.counts}
        {/* Who can still buy only means something when there is a limit. */}
        {line.allowed !== null && (
          <>
            {" "}Returning customers can always buy.
            {line.nextSeatFreesAt && ` The next customer stops counting on ${formatDay(line.nextSeatFreesAt)}.`}
          </>
        )}
      </p>
    </div>
  );
}

function resourceStatus(line: PlanUsageLine): string {
  const def = PLAN_LIMIT_CATALOG[line.key];
  const { allowed, used, state } = line;

  if (line.key === "maxGeneratedVouchers") {
    const credits = line.credits ?? 0;
    const creditText = credits > 0 ? plural(credits, "credit", "credits") : "no credits";
    const resets = line.cycleEnd ? ` Resets ${formatDay(line.cycleEnd)}.` : "";
    if (state === "unlimited") return "Unlimited on your plan.";
    if (state === "none") return `None included in your plan. You have ${creditText}.`;
    if (state === "at" || state === "over")
      return `Allowance used. You have ${creditText} to generate more.${resets}`;
    return `This billing cycle, plus ${creditText}.${resets}`;
  }

  if (allowed === null) return "Unlimited on your plan.";
  if (state === "at") return "No room for another.";
  if (state === "over") return `Over your plan's limit. ${def.whileOver(allowed)}`;
  return `Room for ${allowed - used} more.`;
}

function ResourceRow({ line, tenantSlug }: { line: PlanUsageLine; tenantSlug: string }) {
  const def = PLAN_LIMIT_CATALOG[line.key];
  const tone = toneFor(line);
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-3">
        <Link
          href={tenantHref(tenantSlug, def.managePath ?? "/admin")}
          className="text-sm text-muted-foreground hover:text-foreground hover:underline"
        >
          {def.label}
        </Link>
        <Figure line={line} />
      </div>
      <Bar line={line} tone={tone} />
      <StatusLine tone={tone}>{resourceStatus(line)}</StatusLine>
      {/* How to get room back, quietly, once there is none: the warning line
          says what is wrong, this says what to do about it. */}
      {line.key !== "maxGeneratedVouchers" && (line.state === "at" || line.state === "over") && (
        <p className="text-xs text-muted-foreground">{def.frees}</p>
      )}
    </div>
  );
}

export function PlanUsagePanel({ usage, tenantSlug }: { usage: PlanUsage; tenantSlug: string }) {
  if (usage.lines.length === 0) return null;
  const customers = usage.lines.find((l) => l.key === "maxCustomers");
  const rest = usage.lines.filter((l) => l.key !== "maxCustomers");

  return (
    <section id="usage" aria-labelledby="usage-heading" className="scroll-mt-24 space-y-5">
      <h3 id="usage-heading" className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
        Usage
      </h3>
      {customers && <CustomersRow line={customers} tenantSlug={tenantSlug} />}
      {rest.length > 0 && (
        <div className="grid gap-5 sm:grid-cols-3">
          {rest.map((line) => (
            <ResourceRow key={line.key} line={line} tenantSlug={tenantSlug} />
          ))}
        </div>
      )}
    </section>
  );
}
