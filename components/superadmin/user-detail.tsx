import Link from "next/link";
import { AlertCircle, ArrowLeft, ExternalLink, Receipt } from "lucide-react";

import type { PlatformUserDetail } from "@/lib/platform-users";
import { tenantUrl } from "@/lib/tenant-url";
import { formatDate, formatDay, formatNaira, formatTimeAgo, getAvatarUrl } from "@/lib/utils";
import { PageHeader } from "@/components/system/page-header";
import { Button } from "@/components/system/button";
import { FactList, ReportCard } from "@/components/system/report-parts";
import {
  Panel,
  SurfaceCard,
  SurfaceCardContent,
  SurfaceCardDescription,
  SurfaceCardHeader,
  SurfaceCardTitle,
} from "@/components/system/surface-card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/system/empty-state";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";

const ROLE_LABEL = { owner: "Business owner", customer: "Customer", superadmin: "Superadmin" } as const;

/** Better Auth's provider ids, as a person would say them. */
const METHOD_LABEL: Record<string, string> = { credential: "Email and password", google: "Google" };

const CHANNEL_LABEL: Record<string, string> = {
  portal: "captive portal",
  storefront: "storefront",
};

/** "Gex WiFi, captive portal at Lekki", or why there is nothing to say. */
function describeJoinedVia(via: PlatformUserDetail["joinedVia"]): string {
  if (!via) return "Not recorded";
  if (via.channel === "platform" || !via.businessName) return "The main site";
  const how = CHANNEL_LABEL[via.channel] ?? via.channel;
  return `${via.businessName}, ${how}${via.locationName ? ` at ${via.locationName}` : ""}`;
}

const PAYMENT_STATUS: Record<string, { label: string; variant: "default" | "secondary" | "destructive" }> = {
  success: { label: "Successful", variant: "default" },
  pending: { label: "Pending", variant: "secondary" },
  failed: { label: "Failed", variant: "destructive" },
};

/**
 * One account, for answering "this person says..." without a database
 * client: who they are, how they sign in, their business if they own one,
 * and what they have bought. Read-only.
 */
export function UserDetail({ user }: { user: PlatformUserDetail }) {
  const { tenant, purchases } = user;

  return (
    <div className="flex flex-col gap-6">
      <div>
        <Button tone="ghost" scale="sm" nativeButton={false} render={<Link href="/superadmin/users" />} className="-ml-3">
          <ArrowLeft />
          All users
        </Button>
      </div>

      <PageHeader
        title={
          <span className="flex min-w-0 items-center gap-4">
            <Avatar className="size-12">
              <AvatarImage src={getAvatarUrl(user.uid)} alt="" />
              <AvatarFallback>{user.email.slice(0, 1).toUpperCase()}</AvatarFallback>
            </Avatar>
            <span className="min-w-0 truncate">{user.email}</span>
          </span>
        }
        description={
          <span className="flex flex-wrap items-center gap-2">
            {user.name && <span>{user.name}</span>}
            {user.role && <Badge variant={user.role === "owner" ? "default" : "secondary"}>{ROLE_LABEL[user.role]}</Badge>}
            {user.emailVerified === true && <Badge variant="outline">Email verified</Badge>}
            {user.emailVerified === false && <Badge variant="outline">Email unverified</Badge>}
          </span>
        }
      />

      {!user.hasLogin && (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>No login behind this profile</AlertTitle>
          <AlertDescription>
            This account cannot sign in. Its login most likely never came across from Firebase.
          </AlertDescription>
        </Alert>
      )}
      {!user.hasProfile && (
        <Alert>
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>No profile yet</AlertTitle>
          <AlertDescription>
            A login with no profile. The next time this person signs in they get one, as a customer.
          </AlertDescription>
        </Alert>
      )}
      {user.role === "owner" && !tenant && (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>Owner with no business</AlertTitle>
          <AlertDescription>This account holds the owner role, but its business no longer exists.</AlertDescription>
        </Alert>
      )}

      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-3">
        <ReportCard title="Account" description="Identity and sign-in">
          <FactList
            facts={[
              { label: "Joined", value: formatDay(user.createdAt) },
              { label: "Joined via", value: describeJoinedVia(user.joinedVia) },
              {
                label: "First bought at",
                value: user.firstPurchase
                  ? `${user.firstPurchase.businessName ?? "A deleted business"}, ${formatDay(user.firstPurchase.at)}`
                  : "Never bought",
              },
              {
                label: "Last seen",
                value: user.lastSeenAt ? formatTimeAgo(user.lastSeenAt) : "Not on record",
              },
              { label: "Last sign-in", value: user.lastSignInAt ? formatDate(user.lastSignInAt) : "Not on record" },
              { label: "Signed in on", value: `${user.activeSessions} ${user.activeSessions === 1 ? "device" : "devices"} now` },
              {
                label: "Signs in with",
                value: user.signInMethods.length
                  ? user.signInMethods.map((m) => METHOD_LABEL[m] ?? m).join(", ")
                  : "None",
              },
            ]}
          />
          <p className="mt-4 text-xs text-muted-foreground">
            User ID <span className="select-all font-mono text-foreground">{user.uid}</span>
          </p>
        </ReportCard>

        <div className="flex flex-col gap-6 lg:col-span-2">
          {tenant && <BusinessCard tenant={tenant} />}
          <Purchases purchases={purchases} />
        </div>
      </div>
    </div>
  );
}

function BusinessCard({ tenant }: { tenant: NonNullable<PlatformUserDetail["tenant"]> }) {
  const figures = [
    { label: "Routers", value: tenant.routers.toLocaleString() },
    { label: "Locations", value: tenant.locations.toLocaleString() },
    { label: "Online sales", value: tenant.sales.toLocaleString() },
    { label: "Sold", value: formatNaira(tenant.salesKobo) },
  ];
  return (
    <ReportCard title={tenant.businessName} description={`Their business, since ${formatDay(tenant.createdAt)}`}>
      <div className="flex flex-col gap-4">
        <Figures figures={figures} />
        <FactList
          facts={[
            { label: "Address", value: `/${tenant.slug}` },
            { label: "Status", value: tenant.status },
            { label: "Plan", value: tenant.planName || "-" },
            { label: "Last sale", value: tenant.lastSaleAt ? formatTimeAgo(tenant.lastSaleAt) : "None yet" },
          ]}
        />
        <div className="flex flex-wrap gap-2">
          <Button
            tone="raised"
            scale="sm"
            nativeButton={false}
            render={<a href={tenantUrl(tenant.slug, "/admin")} target="_blank" rel="noreferrer" />}
          >
            View their dashboard
            <ExternalLink />
          </Button>
          <Button tone="ghost" scale="sm" nativeButton={false} render={<Link href="/superadmin/tenants" />}>
            Tenants
          </Button>
        </div>
      </div>
    </ReportCard>
  );
}

/**
 * What this account has bought: one card per table, as on Transactions.
 * Totals count successful payments; the latest payments show every outcome,
 * since a failed charge is often what the person is writing in about.
 */
function Purchases({ purchases }: { purchases: PlatformUserDetail["purchases"] }) {
  if (purchases.recent.length === 0) {
    return (
      <ReportCard title="Purchases" description="Vouchers bought from any business on the platform">
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Receipt />
            </EmptyMedia>
            <EmptyTitle>No purchases</EmptyTitle>
            <EmptyDescription>This account has not bought a voucher.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </ReportCard>
    );
  }

  return (
    <>
      {purchases.byTenant.length > 0 && (
        <SurfaceCard>
          <SurfaceCardHeader>
            <SurfaceCardTitle>Purchases</SurfaceCardTitle>
            <SurfaceCardDescription>
              {purchases.count.toLocaleString()} successful, {formatNaira(purchases.spentKobo)} in all
            </SurfaceCardDescription>
          </SurfaceCardHeader>
          <SurfaceCardContent inset={false}>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Business</TableHead>
                  <TableHead className="text-right">Vouchers</TableHead>
                  <TableHead className="text-right">Spent</TableHead>
                  <TableHead className="text-right">Last bought</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {purchases.byTenant.map((t) => (
                  <TableRow key={t.tenantId}>
                    <TableCell className="font-medium">{t.businessName ?? t.tenantId}</TableCell>
                    <TableCell className="text-right tabular-nums">{t.count.toLocaleString()}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatNaira(t.spentKobo)}</TableCell>
                    <TableCell className="whitespace-nowrap text-right text-muted-foreground">
                      {formatTimeAgo(t.lastAt)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </SurfaceCardContent>
        </SurfaceCard>
      )}

      <SurfaceCard>
        <SurfaceCardHeader>
          <SurfaceCardTitle>Latest payments</SurfaceCardTitle>
          <SurfaceCardDescription>
            {purchases.recent.length === 1 ? "The only one" : `The ${purchases.recent.length} most recent`}, whatever
            their outcome
          </SurfaceCardDescription>
        </SurfaceCardHeader>
        <SurfaceCardContent inset={false}>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead>Business</TableHead>
                <TableHead>Plan</TableHead>
                <TableHead>Reference</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Amount</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {purchases.recent.map((p) => {
                const status = PAYMENT_STATUS[p.status] ?? { label: p.status, variant: "secondary" as const };
                return (
                  <TableRow key={p.id}>
                    <TableCell className="whitespace-nowrap text-muted-foreground">{formatDate(p.createdAt)}</TableCell>
                    <TableCell>{p.businessName ?? "-"}</TableCell>
                    <TableCell>{p.planName}</TableCell>
                    <TableCell className="text-muted-foreground">
                      <span className="block max-w-[10rem] truncate font-mono text-xs" title={p.reference}>
                        {p.reference}
                      </span>
                    </TableCell>
                    <TableCell>
                      <Badge variant={status.variant}>{status.label}</Badge>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{formatNaira(p.amount)}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </SurfaceCardContent>
      </SurfaceCard>
    </>
  );
}

/** A row of small figures on raised tiles, shared by the business and purchases cards. */
function Figures({ figures }: { figures: Array<{ label: string; value: string }> }) {
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
      {figures.map((f) => (
        <Panel key={f.label} tone="raised" className="flex min-w-0 flex-col gap-1 p-3">
          <span className="text-xs text-muted-foreground">{f.label}</span>
          <span className="truncate text-xl font-semibold tabular-nums">{f.value}</span>
        </Panel>
      ))}
    </div>
  );
}
