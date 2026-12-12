"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  AlertCircle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  SearchX,
  Users,
} from "lucide-react";

import type {
  PlatformUserRow,
  UserRoleFilter,
  UserSegment,
  UserSort,
  UsersOverview as Overview,
} from "@/lib/platform-users";
import { apiClient } from "@/lib/api-client";
import { cn, formatDay, formatTimeAgo, getAvatarUrl } from "@/lib/utils";
import { UsersOverview } from "@/components/superadmin/users-overview";
import { PageHeader } from "@/components/system/page-header";
import { SearchInput } from "@/components/system/search-input";
import { SortHead } from "@/components/system/sort-head";
import { Button } from "@/components/system/button";
import {
  SurfaceCard,
  SurfaceCardContent,
  SurfaceCardDescription,
  SurfaceCardFooter,
  SurfaceCardHeader,
  SurfaceCardTitle,
} from "@/components/system/surface-card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/system/dropdown-menu";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/system/empty-state";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";

// Kept here rather than imported from lib/platform-users, which pulls in the
// database client; `satisfies` keeps the two lists in step.
const ROLE_LABELS = {
  owner: "Business owners",
  customer: "Customers",
  superadmin: "Superadmins",
} satisfies Record<UserRoleFilter, string>;

const SEGMENT_LABELS = {
  active: "Active in 7 days",
  dormant: "Not seen in 30 days",
  "never-seen": "No visit on record",
  unverified: "Unverified email",
  "no-router": "Stopped before a router",
  "no-location": "Stopped before a location",
  "no-sale": "Stopped before a sale",
  "missing-login": "Profile with no login",
  "owner-no-tenant": "Owner with no business",
} satisfies Record<UserSegment, string>;

/** For the card's description, which says how the list is ordered. */
const SORT_LABELS = {
  newest: "newest first",
  oldest: "oldest first",
  "last-seen": "most recently seen first",
  "least-seen": "least recently seen first",
} satisfies Record<UserSort, string>;

const SEGMENT_GROUPS: Array<{ label: string; segments: UserSegment[] }> = [
  { label: "Activity", segments: ["active", "dormant", "never-seen", "unverified"] },
  { label: "Business activation", segments: ["no-router", "no-location", "no-sale"] },
  { label: "Account health", segments: ["missing-login", "owner-no-tenant"] },
];

const ROLE_BADGE: Record<PlatformUserRow["role"], { label: string; variant: "default" | "secondary" | "outline" }> = {
  owner: { label: "Owner", variant: "default" },
  customer: { label: "Customer", variant: "secondary" },
  superadmin: { label: "Superadmin", variant: "outline" },
};

function isRole(value: string | null): value is UserRoleFilter {
  return value !== null && value in ROLE_LABELS;
}
function isSort(value: string | null): value is UserSort {
  return value !== null && value in SORT_LABELS;
}
function isSegment(value: string | null): value is UserSegment {
  return value !== null && value in SEGMENT_LABELS;
}

/** A row as it arrives: Dates from the server render, ISO strings from the API. */
type Row = Omit<PlatformUserRow, "createdAt" | "lastSeenAt"> & {
  createdAt: Date | string;
  lastSeenAt: Date | string | null;
};

export function UsersClient({
  overview,
  initialUsers,
  initialCursor,
  initialCount,
  pageSize,
  businesses,
}: {
  overview: Overview;
  initialUsers: Row[];
  initialCursor: string | null;
  initialCount: number;
  pageSize: number;
  /** For the "joined via" filter. */
  businesses: Array<{ id: string; name: string }>;
}) {
  const searchParams = useSearchParams();

  // In the URL, so a reload or a shared link opens the same view.
  const [search, setSearch] = useState(() => searchParams.get("q") ?? "");
  const [role, setRole] = useState<UserRoleFilter | null>(() => {
    const v = searchParams.get("role");
    return isRole(v) ? v : null;
  });
  const [segment, setSegment] = useState<UserSegment | null>(() => {
    const v = searchParams.get("segment");
    return isSegment(v) ? v : null;
  });
  const [sort, setSort] = useState<UserSort>(() => {
    const v = searchParams.get("sort");
    return isSort(v) ? v : "newest";
  });
  const [via, setVia] = useState<string | null>(() => {
    const v = searchParams.get("via");
    return v && businesses.some((b) => b.id === v) ? v : null;
  });

  const [rows, setRows] = useState(initialUsers);
  const [count, setCount] = useState<number | null>(initialCount);
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [pageIndex, setPageIndex] = useState(0);
  const [nextCursor, setNextCursor] = useState(initialCursor);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // The query waits for a pause in typing: a request per keystroke is a
  // query per keystroke, and the earlier answers are thrown away anyway.
  const [query, setQuery] = useState(search.trim());
  useEffect(() => {
    const timer = setTimeout(() => setQuery(search.trim()), 300);
    return () => clearTimeout(timer);
  }, [search]);

  // Page one was rendered unfiltered on the server; refetch only when the
  // URL arrived with a filter.
  const primed = useRef(!search && !role && !segment && !via && sort === "newest");
  // Drops a slow response that a newer filter has already replaced.
  const requestId = useRef(0);

  useEffect(() => {
    const params = new URLSearchParams();
    if (search) params.set("q", search);
    if (role) params.set("role", role);
    if (segment) params.set("segment", segment);
    if (via) params.set("via", via);
    if (sort !== "newest") params.set("sort", sort);
    const query = params.toString();
    // Not router.replace: that is a navigation and would re-run the server
    // component on every keystroke.
    window.history.replaceState(null, "", query ? `${window.location.pathname}?${query}` : window.location.pathname);
  }, [search, role, segment, via, sort]);

  const load = useCallback(
    async (cursor: string | null) => {
      const id = ++requestId.current;
      setLoading(true);
      setError(null);
      try {
        // The interceptor already unwraps axios's response to the route's
        // `{ success, data }` body, so the page is in `.data`.
        const { data } = (await apiClient.get("/api/superadmin/users", {
          params: {
            role: role ?? undefined,
            segment: segment ?? undefined,
            via: via ?? undefined,
            sort: sort === "newest" ? undefined : sort,
            q: query || undefined,
            cursor: cursor ?? undefined,
          },
        })) as unknown as { data: { users: Row[]; nextCursor: string | null; count: number | null } };
        if (id !== requestId.current) return;
        setRows(data.users);
        setNextCursor(data.nextCursor);
        if (data.count !== null) setCount(data.count);
      } catch {
        if (id === requestId.current) setError("Couldn't load accounts. Try again.");
      } finally {
        if (id === requestId.current) setLoading(false);
      }
    },
    [role, segment, via, sort, query],
  );

  // Any filter change starts over: a cursor belongs to one ordered query.
  useEffect(() => {
    if (primed.current) {
      primed.current = false;
      return;
    }
    setCursors([null]);
    setPageIndex(0);
    setCount(null);
    load(null);
  }, [load]);

  const goNext = () => {
    if (!nextCursor) return;
    setCursors((prev) => [...prev.slice(0, pageIndex + 1), nextCursor]);
    setPageIndex((i) => i + 1);
    load(nextCursor);
  };
  const goPrevious = () => {
    if (pageIndex === 0) return;
    setPageIndex((i) => i - 1);
    load(cursors[pageIndex - 1] ?? null);
  };

  const showSegment = (next: UserSegment) => {
    setSegment(next);
    setRole(null);
    setVia(null);
    setSearch("");
    setQuery("");
    listRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const filtered = Boolean(query || role || segment || via);
  const firstRow = rows.length === 0 ? 0 : pageIndex * pageSize + 1;
  const lastRow = firstRow === 0 ? 0 : firstRow + rows.length - 1;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Users" description="Every account on the platform: who they are, how far they got, when they were last here" />

      <UsersOverview overview={overview} onSegment={showSegment} />

      {/* The list's own filter row, bare on the canvas like every list
          page's, but above the list rather than in the page header: the
          overview above is the whole platform and does not follow it. */}
      <div ref={listRef} className="flex scroll-mt-24 flex-col gap-4">
        <div className="flex flex-wrap items-center gap-2 sm:justify-end">
          <SearchInput
            groupClassName="w-full sm:w-64"
            placeholder="Start of an email, or a user id"
            value={search}
            onValueChange={setSearch}
          />
          <FilterMenu
            label={role ? ROLE_LABELS[role] : "All roles"}
            value={role ?? "all"}
            onChange={(v) => setRole(isRole(v) ? v : null)}
            groups={[{ options: [["all", "All roles"], ...Object.entries(ROLE_LABELS)] }]}
          />
          <FilterMenu
            label={via ? `Via ${businesses.find((b) => b.id === via)?.name ?? "a business"}` : "Joined anywhere"}
            value={via ?? "all"}
            onChange={(v) => setVia(v === "all" ? null : v)}
            triggerClassName="w-48"
            contentClassName="max-h-80 w-60 overflow-y-auto"
            groups={[
              { options: [["all", "Joined anywhere"]] },
              { label: "Signed up at", options: businesses.map((b) => [b.id, b.name] as [string, string]) },
            ]}
          />
          <FilterMenu
            label={segment ? SEGMENT_LABELS[segment] : "Everyone"}
            value={segment ?? "all"}
            onChange={(v) => setSegment(isSegment(v) ? v : null)}
            triggerClassName="w-52"
            contentClassName="w-60"
            groups={[
              { options: [["all", "Everyone"]] },
              ...SEGMENT_GROUPS.map((g) => ({
                label: g.label,
                options: g.segments.map((s) => [s, SEGMENT_LABELS[s]] as [string, string]),
              })),
            ]}
          />
        </div>

        <SurfaceCard>
          <SurfaceCardHeader>
            <SurfaceCardTitle>All accounts</SurfaceCardTitle>
            <SurfaceCardDescription>
              {count === null
                ? "Counting..."
                : `${count.toLocaleString()} ${filtered ? "matching" : "accounts"}, ${SORT_LABELS[sort]}`}
            </SurfaceCardDescription>
          </SurfaceCardHeader>

          {error && (
            <div className="px-5 pb-(--card-spacing)">
              <Alert variant="destructive">
                <AlertCircle className="h-4 w-4" />
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            </div>
          )}

          {/* A table runs to the card's edges; an empty state sits in the
              inset panel, as on the overview, which its raised tile is
              drawn against. */}
          <SurfaceCardContent inset={!loading && rows.length === 0}>
            {loading ? (
              <div className="flex flex-col gap-2 p-2">
                {Array.from({ length: Math.max(rows.length, 5) }).map((_, i) => (
                  <Skeleton key={i} className="h-14 w-full" />
                ))}
              </div>
            ) : rows.length === 0 ? (
              filtered ? (
                <Empty>
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <SearchX />
                    </EmptyMedia>
                    <EmptyTitle>No accounts match</EmptyTitle>
                    <EmptyDescription>
                      Search matches the start of an email address, or a whole user id.
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : (
                <Empty>
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <Users />
                    </EmptyMedia>
                    <EmptyTitle>No accounts yet</EmptyTitle>
                    <EmptyDescription>Accounts appear here as people sign up.</EmptyDescription>
                  </EmptyHeader>
                </Empty>
              )
            ) : (
              <UsersTable rows={rows} sort={sort} onSort={setSort} />
            )}
          </SurfaceCardContent>

          {rows.length > 0 && (
            <SurfaceCardFooter variant="toolbar">
              <span className="text-sm text-muted-foreground tabular-nums">
                {firstRow}-{lastRow}
                {count !== null ? ` of ${count.toLocaleString()}` : ""}
              </span>
              <div className="flex items-center gap-1 rounded-full bg-sunken p-1">
                <Button
                  tone="raised"
                  scale="sm"
                  onClick={goPrevious}
                  disabled={pageIndex === 0 || loading}
                  aria-label="Previous page"
                >
                  <ChevronLeft />
                  <span className="max-sm:sr-only">Previous</span>
                </Button>
                <Button tone="raised" scale="sm" onClick={goNext} disabled={!nextCursor || loading} aria-label="Next page">
                  <span className="max-sm:sr-only">Next</span>
                  <ChevronRight />
                </Button>
              </div>
            </SurfaceCardFooter>
          )}
        </SurfaceCard>
      </div>
    </div>
  );
}

function FilterMenu({
  label,
  value,
  onChange,
  groups,
  triggerClassName = "w-40",
  contentClassName = "w-40",
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  groups: Array<{ label?: string; options: Array<[string, string]> }>;
  triggerClassName?: string;
  contentClassName?: string;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button tone="raised" scale="sm" />} className={`${triggerClassName} shrink-0 justify-between`}>
        <span className="truncate">{label}</span>
        <ChevronDown />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className={contentClassName}>
        <DropdownMenuRadioGroup value={value} onValueChange={(v) => onChange(v || "all")}>
          {groups.map((group, i) => (
            <DropdownMenuGroup key={group.label ?? i}>
              {i > 0 && <DropdownMenuSeparator />}
              {group.label && <DropdownMenuLabel>{group.label}</DropdownMenuLabel>}
              {group.options.map(([optionValue, optionLabel]) => (
                <DropdownMenuRadioItem key={optionValue} value={optionValue}>
                  {optionLabel}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuGroup>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Joined and Last seen sort from their headers. A first press orders a
 * column newest or most recent first, the useful way round; a second
 * reverses it.
 */
function UsersTable({ rows, sort, onSort }: { rows: Row[]; sort: UserSort; onSort: (sort: UserSort) => void }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Account</TableHead>
          <TableHead>Role</TableHead>
          <TableHead>Email</TableHead>
          <SortHead
            label="Joined"
            direction={sort === "newest" ? "desc" : sort === "oldest" ? "asc" : null}
            onSort={() => onSort(sort === "newest" ? "oldest" : "newest")}
          />
          <SortHead
            label="Last seen"
            direction={sort === "last-seen" ? "desc" : sort === "least-seen" ? "asc" : null}
            onSort={() => onSort(sort === "last-seen" ? "least-seen" : "last-seen")}
          />
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => {
          const href = `/superadmin/users/${encodeURIComponent(row.uid)}`;
          const sub = subline(row);
          return (
            <TableRow key={row.uid} className="relative">
              <TableCell>
                {/* The link covers the row through its ::after, so the
                    whole row opens the account while the cell text stays
                    a real link for keyboard and screen readers. */}
                <Link href={href} className="flex items-center gap-3 after:absolute after:inset-0 focus-visible:outline-none">
                  <Avatar className="size-8">
                    <AvatarImage src={getAvatarUrl(row.uid)} alt="" />
                    <AvatarFallback>{row.email.slice(0, 1).toUpperCase()}</AvatarFallback>
                  </Avatar>
                  <span className="flex min-w-0 flex-col">
                    <span className="max-w-[18rem] truncate font-medium">{row.email}</span>
                    {/* The business, for the few accounts that own one: a
                        column of its own was a column of dashes. */}
                    {sub && (
                      <span className={cn("max-w-[18rem] truncate text-xs", sub.missing ? "text-destructive" : "text-muted-foreground")}>
                        {sub.text}
                      </span>
                    )}
                  </span>
                </Link>
              </TableCell>
              <TableCell>
                <Badge variant={ROLE_BADGE[row.role].variant}>{ROLE_BADGE[row.role].label}</Badge>
              </TableCell>
              <TableCell>
                {/* All three are badges, so they share a shape and padding;
                    only "Verified", the usual case, goes without a border. */}
                {row.emailVerified === null ? (
                  <Badge variant="destructive">No login</Badge>
                ) : row.emailVerified ? (
                  <Badge variant="ghost" className="text-muted-foreground">Verified</Badge>
                ) : (
                  <Badge variant="outline">Unverified</Badge>
                )}
              </TableCell>
              <TableCell className="whitespace-nowrap text-muted-foreground">{formatDay(row.createdAt)}</TableCell>
              <TableCell className="whitespace-nowrap text-muted-foreground" title={row.lastSeenAt ? formatDay(row.lastSeenAt) : undefined}>
                {row.lastSeenAt ? formatTimeAgo(row.lastSeenAt) : "-"}
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

/**
 * The line under the email: an owner's business; otherwise where the
 * account signed up, when that was recorded, else the name they gave.
 */
function subline(row: Row): { text: string; missing?: boolean } | null {
  if (row.role === "owner") {
    return row.tenantName ? { text: row.tenantName } : { text: "Business missing", missing: true };
  }
  if (row.joinedViaName) return { text: `Joined via ${row.joinedViaName}` };
  return row.name ? { text: row.name } : null;
}
