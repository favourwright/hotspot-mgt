"use client";

import Link from "next/link";
import {
  Activity,
  Building2,
  ChartColumn,
  ChevronRight,
  KeyRound,
  MailWarning,
  ShieldCheck,
  UserPlus,
  UserRoundX,
  Users,
  type LucideIcon,
} from "lucide-react";

import type { HealthAccount, UserSegment, UsersOverview as Overview } from "@/lib/platform-users";
import { percentChange, shortDate, weekdayDate } from "@/lib/stats-period";
import { cn, formatDay, getAvatarUrl } from "@/lib/utils";
import { StatCard } from "@/components/system/stat-card";
import { TrendCard } from "@/components/system/trend-card";
import { ChartLegend, ColumnChart, type ChartSeries } from "@/components/system/charts";
import { MeterBar } from "@/components/system/meter";
import { ReportCard } from "@/components/system/report-parts";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/system/empty-state";
import { Panel } from "@/components/system/surface-card";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";

const SIGNUP_SERIES: ChartSeries[] = [
  { key: "customers", label: "Customers", color: "var(--series-1)" },
  { key: "owners", label: "Business owners", color: "var(--series-2)" },
];

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/**
 * The top of /superadmin/users: the headline numbers, signups over 90 days,
 * how far businesses get after signing up, and accounts that are not
 * whole. Every count that names a slice of accounts opens that slice in the
 * list below, through `onSegment`.
 */
export function UsersOverview({
  overview,
  onSegment,
}: {
  overview: Overview;
  onSegment: (segment: UserSegment) => void;
}) {
  const { summary, funnel, signups } = overview;
  const change = percentChange(summary.new30, summary.previous30);
  const activeShare = summary.total ? Math.round((summary.active7 / summary.total) * 100) : 0;

  return (
    <div className="flex flex-col gap-6">
      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
        <StatCard
          title="Accounts"
          value={summary.total.toLocaleString()}
          icon={Users}
          description={`${plural(summary.owners, "business owner")}, ${plural(summary.customers, "customer")}`}
        />
        <StatCard
          title="New in 30 days"
          value={summary.new30.toLocaleString()}
          icon={UserPlus}
          description={
            change === null
              ? `${summary.new7.toLocaleString()} in the last 7 days`
              : `${change > 0 ? "+" : ""}${change}% on the 30 days before; ${summary.new7.toLocaleString()} this week`
          }
        />
        <StatCard
          title="Active in 7 days"
          value={summary.active7.toLocaleString()}
          icon={Activity}
          description={`${activeShare}% of accounts signed in and used the app`}
          action={{ label: "Show", onClick: () => onSegment("active") }}
        />
        <StatCard
          title="Unverified email"
          value={summary.unverified.toLocaleString()}
          icon={MailWarning}
          description="Signed up, never confirmed their address"
          action={{ label: "Show", onClick: () => onSegment("unverified") }}
        />
      </div>

      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-5">
        <SignupsCard signups={signups} className="lg:col-span-3" />
        <FunnelCard funnel={funnel} onSegment={onSegment} className="lg:col-span-2" />
      </div>

      <HealthCard overview={overview} onSegment={onSegment} />
    </div>
  );
}

function SignupsCard({ signups, className }: { signups: Overview["signups"]; className?: string }) {
  const last = signups.length - 1;
  const owners = signups.reduce((s, d) => s + d.owners, 0);
  const customers = signups.reduce((s, d) => s + d.customers, 0);
  const nothing = owners + customers === 0;

  return (
    <TrendCard
      className={className}
      title="Signups"
      // The totals are the chart's text twin: the readout has every day.
      description={`Last 90 days, by current role: ${plural(customers, "customer")}, ${plural(owners, "business owner")}`}
      legend={<ChartLegend series={SIGNUP_SERIES} shape="block" />}
      empty={
        nothing
          ? { icon: <ChartColumn />, title: "No signups in 90 days", description: "New accounts appear here the day they sign up." }
          : null
      }
      chart={
        <ColumnChart
          series={SIGNUP_SERIES}
          points={signups.map((d, i) => ({
            key: d.dateKey,
            label: weekdayDate(d.dateKey),
            tick: i === last ? "Today" : shortDate(d.dateKey),
            values: { customers: d.customers, owners: d.owners },
            note: i === last ? "So far today" : undefined,
          }))}
          format={(v) => v.toLocaleString()}
          axisFormat={(v) => v.toLocaleString()}
          ariaLabel="New accounts each day for the last 90 days, customers and business owners stacked. The card's description gives the totals."
        />
      }
    />
  );
}

/**
 * How far businesses get: each step is a share of every business created,
 * and the gap after a step (businesses that reached it and stopped) is a
 * link to exactly those owners.
 */
function FunnelCard({
  funnel,
  onSegment,
  className,
}: {
  funnel: Overview["funnel"];
  onSegment: (segment: UserSegment) => void;
  className?: string;
}) {
  const steps: Array<{ label: string; value: number; stalled?: { count: number; segment: UserSegment; label: string } }> = [
    {
      label: "Business created",
      value: funnel.tenants,
      stalled: { count: funnel.tenants - funnel.withRouter, segment: "no-router", label: "no router yet" },
    },
    {
      label: "Router added",
      value: funnel.withRouter,
      stalled: { count: funnel.withRouter - funnel.withLocation, segment: "no-location", label: "no location yet" },
    },
    {
      label: "Location set up",
      value: funnel.withLocation,
      stalled: { count: funnel.withLocation - funnel.withSale, segment: "no-sale", label: "no sale yet" },
    },
    { label: "First online sale", value: funnel.withSale },
  ];

  return (
    <ReportCard title="Business activation" description="How far each business has got since signing up" className={className}>
      {funnel.tenants === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Building2 />
            </EmptyMedia>
            <EmptyTitle>No businesses yet</EmptyTitle>
            <EmptyDescription>Each step fills in as businesses sign up and set up.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <ol className="flex flex-col gap-4">
          {steps.map((step) => {
            const share = Math.round((step.value / funnel.tenants) * 100);
            return (
              <li key={step.label} className="flex flex-col gap-1.5">
                <div className="flex items-baseline justify-between gap-3 text-sm">
                  <span className="font-medium">{step.label}</span>
                  <span className="tabular-nums text-muted-foreground">
                    <span className="font-medium text-foreground">{step.value.toLocaleString()}</span> {share}%
                  </span>
                </div>
                <MeterBar
                  ratio={step.value / funnel.tenants}
                  aria-label={`${step.label}: ${step.value} of ${funnel.tenants} businesses`}
                  aria-valuenow={step.value}
                  aria-valuemax={funnel.tenants}
                />
                {step.stalled && step.stalled.count > 0 && (
                  <button
                    type="button"
                    onClick={() => onSegment(step.stalled!.segment)}
                    className="self-start text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:text-foreground focus-visible:underline focus-visible:outline-none"
                  >
                    {plural(step.stalled.count, "business", "businesses")} stopped here, {step.stalled.label}
                  </button>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </ReportCard>
  );
}

/**
 * Accounts missing one of their halves. Profile and login are deliberately
 * not linked by a foreign key (lib/db-schema.ts), so nothing else notices.
 *
 * One block per kind of gap that actually has accounts in it, with those
 * accounts listed right there, each opening its own page. With none, one
 * quiet line says so.
 */
function HealthCard({ overview, onSegment }: { overview: Overview; onSegment: (segment: UserSegment) => void }) {
  const { summary, health } = overview;

  const issues: HealthIssue[] = [
    {
      icon: KeyRound,
      title: "Profile with no login",
      count: summary.missingLogin,
      accounts: health.missingLogin,
      severe: true,
      detail: "Cannot sign in at all. Usually a login that never came across from Firebase.",
      showAll: () => onSegment("missing-login"),
    },
    {
      icon: Building2,
      title: "Owner with no business",
      count: summary.ownerNoTenant,
      accounts: health.ownerNoTenant,
      severe: true,
      detail: "Holds the owner role, but the business it pointed at no longer exists.",
      showAll: () => onSegment("owner-no-tenant"),
    },
    {
      icon: UserRoundX,
      title: "Login with no profile",
      count: summary.loginsWithoutProfile,
      accounts: health.loginsWithoutProfile,
      detail: "Fixes itself: their next sign-in makes them a customer.",
    },
  ];
  const open = issues.filter((issue) => issue.count > 0);

  return (
    <ReportCard
      title="Account health"
      description="Every account should have a profile and a login, and every owner a business"
    >
      {open.length === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ShieldCheck />
            </EmptyMedia>
            <EmptyTitle>All clear</EmptyTitle>
            <EmptyDescription>Every account has a profile and a login, and every owner has a business.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className={cn("grid gap-3", open.length > 1 && "lg:grid-cols-2")}>
          {open.map((issue) => (
            <HealthBlock key={issue.title} {...issue} />
          ))}
        </div>
      )}
    </ReportCard>
  );
}

interface HealthIssue {
  icon: LucideIcon;
  title: string;
  count: number;
  /** The newest few; `count` is how many in all. */
  accounts: HealthAccount[];
  detail: string;
  /** Blocks the person (cannot sign in, cannot run their business), not merely untidy. */
  severe?: boolean;
  /** Opens every one in the list below. Absent where the list cannot show them. */
  showAll?: () => void;
}

function HealthBlock({ icon: Icon, title, count, accounts, detail, severe, showAll }: HealthIssue) {
  const more = count - accounts.length;
  return (
    <Panel tone="raised" className="flex flex-col gap-3 p-3">
      <div className="flex items-start gap-3">
        <span
          className={cn(
            "flex size-9 shrink-0 items-center justify-center rounded-lg bg-sunken",
            severe ? "text-destructive" : "text-muted-foreground"
          )}
        >
          <Icon className="size-4" />
        </span>
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="text-sm font-medium">
            {title} <span className="tabular-nums text-muted-foreground">({count.toLocaleString()})</span>
          </span>
          <span className="text-xs text-muted-foreground">{detail}</span>
        </div>
      </div>

      <ul className="flex flex-col">
        {accounts.map((account) => (
          <li key={account.uid}>
            <Link
              href={`/superadmin/users/${encodeURIComponent(account.uid)}`}
              className="group flex items-center gap-3 rounded-lg px-2 py-1.5 text-sm transition-colors hover:bg-sunken focus-visible:bg-sunken focus-visible:outline-none"
            >
              <Avatar className="size-6">
                <AvatarImage src={getAvatarUrl(account.uid)} alt="" />
                <AvatarFallback className="text-[10px]">{account.email.slice(0, 1).toUpperCase()}</AvatarFallback>
              </Avatar>
              <span className="min-w-0 flex-1 truncate">{account.email}</span>
              <span className="shrink-0 text-xs text-muted-foreground">since {formatDay(account.createdAt)}</span>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
            </Link>
          </li>
        ))}
      </ul>

      {more > 0 &&
        (showAll ? (
          <button
            type="button"
            onClick={showAll}
            className="self-start px-2 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:text-foreground focus-visible:underline focus-visible:outline-none"
          >
            Show all {count.toLocaleString()} in the list
          </button>
        ) : (
          <span className="px-2 text-xs text-muted-foreground">and {more.toLocaleString()} more</span>
        ))}
    </Panel>
  );
}
