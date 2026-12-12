"use client";

import Link from "next/link";
import {
  Activity,
  Building2,
  ChartColumn,
  ChevronRight,
  MailWarning,
  ShieldCheck,
  UserPlus,
  Users,
} from "lucide-react";

import type { HealthAccount, UserSegment, UsersOverview as Overview } from "@/lib/platform-users";
import { percentChange, shortDate, weekdayDate } from "@/lib/stats-period";
import { formatDay, getAvatarUrl } from "@/lib/utils";
import { StatCard } from "@/components/system/stat-card";
import { TrendCard } from "@/components/system/trend-card";
import { ChartLegend, ColumnChart, type ChartSeries } from "@/components/system/charts";
import { MixBar, ReportCard } from "@/components/system/report-parts";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/system/empty-state";
import {
  SurfaceCard,
  SurfaceCardContent,
  SurfaceCardDescription,
  SurfaceCardHeader,
  SurfaceCardTitle,
} from "@/components/system/surface-card";
import { Button } from "@/components/system/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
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

      {/* Stretched to one height, as on Config: the grid's default stretch,
          and each card's panel filling what its row gives it. */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-5">
        <SignupsCard signups={signups} className="lg:col-span-3" />
        <FunnelCard funnel={funnel} onSegment={onSegment} className="lg:col-span-2" />
      </div>

      <HealthCard overview={overview} />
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
      fill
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
  // Furthest stage first, so the bar reads from "made it" to "stuck at the
  // start". The series colours in their fixed order, with the ink each
  // takes, as Reports' Income mix uses them.
  const stages: Array<{
    key: string;
    label: string;
    value: number;
    color: string;
    ink: "light" | "dark";
    segment?: UserSegment;
  }> = [
    { key: "selling", label: "Selling", value: funnel.selling, color: "var(--series-1)", ink: "light" },
    { key: "no-sale", label: "Set up, no sale yet", value: funnel.noSale, color: "var(--series-2)", ink: "light", segment: "no-sale" },
    { key: "no-location", label: "Router, no location", value: funnel.noLocation, color: "var(--series-3)", ink: "dark", segment: "no-location" },
    { key: "no-router", label: "No router yet", value: funnel.noRouter, color: "var(--series-4)", ink: "dark", segment: "no-router" },
  ];

  return (
    <ReportCard
      title="Business activation"
      description={`Where each of the ${funnel.tenants.toLocaleString()} businesses has got to`}
      className={className}
      fill
    >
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
        <MixBar
          format={(v) => v.toLocaleString()}
          parts={stages.map((st) => {
            const segment = st.segment;
            return {
              key: st.key,
              label: st.label,
              value: st.value,
              color: st.color,
              ink: st.ink,
              ...(segment && st.value > 0
                ? {
                    onSelect: () => onSegment(segment),
                    selectLabel: `Show the ${plural(st.value, "business", "businesses")}: ${st.label.toLowerCase()}`,
                  }
                : {}),
            };
          })}
        />
      )}
    </ReportCard>
  );
}

/**
 * Accounts missing one of their halves, as a table card like Recent
 * tenants. Profile and login are deliberately not linked by a foreign key
 * (lib/db-schema.ts), so nothing else notices.
 *
 * The newest HEALTH_SAMPLE of each kind, newest first. Profile-based kinds
 * past that are one segment filter away in the list below; logins without a
 * profile are only ever here, since the list reads profiles.
 */
function HealthCard({ overview }: { overview: Overview }) {
  const { summary, health } = overview;

  const rows: Array<HealthAccount & { problem: HealthProblem }> = [
    ...health.missingLogin.map((a) => ({ ...a, problem: PROBLEMS.missingLogin })),
    ...health.ownerNoTenant.map((a) => ({ ...a, problem: PROBLEMS.ownerNoTenant })),
    ...health.loginsWithoutProfile.map((a) => ({ ...a, problem: PROBLEMS.loginsWithoutProfile })),
  ].sort((x, y) => new Date(y.createdAt).getTime() - new Date(x.createdAt).getTime());

  const total = summary.missingLogin + summary.ownerNoTenant + summary.loginsWithoutProfile;

  return (
    <SurfaceCard>
      <SurfaceCardHeader>
        <SurfaceCardTitle>Account health</SurfaceCardTitle>
        <SurfaceCardDescription>
          {total === 0
            ? "Accounts missing their profile, their login or their business"
            : rows.length < total
              ? `The newest ${rows.length} of ${total.toLocaleString()} accounts missing their profile, login or business`
              : `${plural(total, "account")} missing their profile, login or business`}
        </SurfaceCardDescription>
      </SurfaceCardHeader>
      <SurfaceCardContent>
        {rows.length === 0 ? (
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
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Account</TableHead>
                <TableHead>Problem</TableHead>
                <TableHead>What it means</TableHead>
                <TableHead>Since</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={`${row.problem.label}-${row.uid}`}>
                  <TableCell>
                    <span className="flex items-center gap-3">
                      <Avatar className="size-8">
                        <AvatarImage src={getAvatarUrl(row.uid)} alt="" />
                        <AvatarFallback>{row.email.slice(0, 1).toUpperCase()}</AvatarFallback>
                      </Avatar>
                      <span className="max-w-[18rem] truncate font-medium">{row.email}</span>
                    </span>
                  </TableCell>
                  <TableCell>
                    <Badge variant={row.problem.severe ? "destructive" : "secondary"}>{row.problem.label}</Badge>
                  </TableCell>
                  <TableCell className="text-sm text-muted-foreground">{row.problem.meaning}</TableCell>
                  <TableCell className="whitespace-nowrap text-muted-foreground">{formatDay(row.createdAt)}</TableCell>
                  <TableCell className="text-right">
                    <Button
                      tone="ghost"
                      scale="icon-sm"
                      nativeButton={false}
                      render={<Link href={`/superadmin/users/${encodeURIComponent(row.uid)}`} />}
                      aria-label={`Open ${row.email}`}
                    >
                      <ChevronRight />
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </SurfaceCardContent>
    </SurfaceCard>
  );
}

interface HealthProblem {
  label: string;
  meaning: string;
  /** Blocks the person (cannot sign in, cannot run their business), not merely untidy. */
  severe: boolean;
}

const PROBLEMS = {
  missingLogin: { label: "No login", meaning: "Cannot sign in at all", severe: true },
  ownerNoTenant: { label: "No business", meaning: "Owner whose business no longer exists", severe: true },
  loginsWithoutProfile: { label: "No profile", meaning: "Becomes a customer at next sign-in", severe: false },
} satisfies Record<string, HealthProblem>;
