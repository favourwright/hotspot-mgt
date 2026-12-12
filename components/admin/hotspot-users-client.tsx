"use client"

import { useEffect, useMemo, useState } from "react"
import { useSearchParams } from "next/navigation"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/system/dropdown-menu"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { Badge } from "@/components/ui/badge"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Skeleton } from "@/components/ui/skeleton"
import { SearchInput } from "@/components/system/search-input"
import { ExpiryRangePicker } from "@/components/admin/expiry-range-picker"
import { HotspotUserDialog } from "@/components/admin/hotspot-user-dialog"
import { Button } from "@/components/system/button"
import { PageHeader } from "@/components/system/page-header"
import { ErrorState } from "@/components/system/error-state"
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/components/system/tabs"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/system/empty-state"
import {
  SurfaceCard,
  SurfaceCardContent,
  SurfaceCardDescription,
  SurfaceCardHeader,
  SurfaceCardTitle,
} from "@/components/system/surface-card"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/system/dialog"
import { Button as BaseButton } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { cn } from "@/lib/utils"
import type { ApiError } from "@/lib/api-client"
import { toast } from "@/components/ui/toast"
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Clock,
  Eye,
  RefreshCw,
  TriangleAlert,
  CircleMinus,
  Users,
  Wifi,
  WifiOff,
} from "lucide-react"
import { useHotspotUsers } from "@/hooks/use-hotspot-users"
import {
  useActiveSessions,
  useDisconnectSession,
} from "@/hooks/use-active-sessions"
import { LiveToggle, useLivePreference } from "@/components/admin/live-toggle"
import type { MergedHotspotUser, UserStatus } from "@/lib/hotspot-users"
import type { ActiveSession } from "@/lib/mikrotik"
import { parseMikrotikDuration } from "@/lib/mikrotik-duration"
import { sortRows, type SortColumns, type SortValue } from "@/lib/table-sort"
import { useTableSort, type TableSort } from "@/hooks/use-table-sort"
import { SortHead } from "@/components/system/sort-head"
import { LocationPicker } from "@/components/admin/location-picker"

interface HotspotUsersClientProps {
  locations: { id: string; name: string }[]
  /** The location last chosen on an admin page (lib/admin-location.ts). */
  initialLocationId: string | null
}

const STATUS_FILTERS: { value: string; label: string }[] = [
  { value: "all", label: "All status" },
  { value: "active", label: "Active" },
  { value: "expired", label: "Expired" },
  { value: "disabled", label: "Disabled" },
  { value: "missing-on-router", label: "Not on router" },
  { value: "attention", label: "Needs attention" },
]

const STATUS_LABEL: Record<UserStatus, string> = {
  active: "Active",
  expired: "Expired",
  disabled: "Disabled",
  "missing-on-router": "Not on router",
}

/**
 * Header sorts (lib/table-sort.ts). Expires starts soonest-first, the
 * question this page exists for; the session figures start with the most.
 * Status sorts in the order the labels read worst-last, so one press puts
 * the healthy users on top and a second puts the ones to look at there.
 */
const USER_SORTS = { username: "asc", status: "asc", plan: "asc", expires: "asc" } as const satisfies SortColumns<
  "username" | "status" | "plan" | "expires"
>
type UserSortColumn = keyof typeof USER_SORTS
const STATUS_RANK: Record<UserStatus, number> = { active: 0, disabled: 1, expired: 2, "missing-on-router": 3 }
const USER_SORT_VALUES: Record<UserSortColumn, (u: MergedHotspotUser) => SortValue> = {
  username: (u) => u.username,
  status: (u) => STATUS_RANK[u.status],
  plan: (u) => u.planName,
  expires: (u) => (u.expiresAt ? new Date(u.expiresAt).getTime() : null),
}

const SESSION_SORTS = { user: "asc", uptime: "desc", downloaded: "desc", uploaded: "desc" } as const satisfies SortColumns<
  "user" | "uptime" | "downloaded" | "uploaded"
>
type SessionSortColumn = keyof typeof SESSION_SORTS
const counterValue = (value: string | undefined) => {
  const n = Number(value)
  return value && Number.isFinite(n) ? n : null
}
const SESSION_SORT_VALUES: Record<SessionSortColumn, (s: ActiveSession) => SortValue> = {
  user: (s) => s.user,
  uptime: (s) => parseMikrotikDuration(s.uptime),
  // The router counts from its own side: what it sent out is what the
  // user downloaded, as the columns already show.
  downloaded: (s) => counterValue(s["bytes-out"]),
  uploaded: (s) => counterValue(s["bytes-in"]),
}

const STATUS_VARIANT: Record<
  UserStatus,
  "default" | "secondary" | "destructive" | "outline"
> = {
  active: "default",
  expired: "secondary",
  disabled: "outline",
  "missing-on-router": "destructive",
}

/** Tracks whether this tab is in the foreground, for the Live indicator. */
function useTabVisible(): boolean {
  const [visible, setVisible] = useState(true)
  useEffect(() => {
    const onChange = () => setVisible(document.visibilityState === "visible")
    onChange()
    document.addEventListener("visibilitychange", onChange)
    return () => document.removeEventListener("visibilitychange", onChange)
  }, [])
  return visible
}

function formatBytes(value: string | undefined): string {
  const bytes = Number(value ?? 0)
  if (!Number.isFinite(bytes) || bytes <= 0) return "-"
  const units = ["B", "KB", "MB", "GB", "TB"]
  let i = 0
  let n = bytes
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024
    i += 1
  }
  return `${n.toFixed(n < 10 && i > 0 ? 1 : 0)} ${units[i]}`
}

/**
 * MikroTik reports consumed uptime as "0s" (or omits it) before a user has
 * ever connected.
 */
function hasStartedClocking(uptime: string | null): boolean {
  if (!uptime) return false
  return !/^0+s?$/.test(uptime.trim())
}

/**
 * What the Expires column says, which depends on how the plan is enforced.
 *
 * A router-created user has a calendar date in its comment. A
 * platform-sold voucher does not: its plan is a *usage* allowance applied
 * by the MikroTik profile, which only begins counting at first login. For
 * those, a blank cell read as missing data when it actually meant "this
 * hasn't started yet", so say that instead.
 */
function ExpiryCell({ user }: { user: MergedHotspotUser }) {
  if (user.expiresAt) {
    return <>{formatDate(user.expiresAt)}</>
  }

  if (user.platformManaged) {
    if (!hasStartedClocking(user.uptimeUsed)) {
      return (
        <span className="flex flex-col">
          <span>Not started</span>
          <span className="text-xs text-muted-foreground">
            Begins at first login
          </span>
        </span>
      )
    }

    const unlimited = !user.limitUptime || /^0+s?$/.test(user.limitUptime)
    return (
      <span className="flex flex-col">
        <span>{user.uptimeUsed} used</span>
        {!unlimited && (
          <span className="text-xs text-muted-foreground">
            of {user.limitUptime}
          </span>
        )}
      </span>
    )
  }

  return <>-</>
}

/** `2h 5m fast`, `12m slow`. */
function formatClockSkew(seconds: number): string {
  const total = Math.round(Math.abs(seconds) / 60)
  const h = Math.floor(total / 60)
  const m = total % 60
  const amount = [h ? `${h}h` : "", m || !h ? `${m}m` : ""]
    .filter(Boolean)
    .join(" ")
  return `${amount} ${seconds > 0 ? "fast" : "slow"}`
}

function formatDate(iso: string | null): string {
  if (!iso) return "-"
  return new Date(iso).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  })
}

export function HotspotUsersClient({ locations, initialLocationId }: HotspotUsersClientProps) {
  const searchParams = useSearchParams()

  // Filters live in the URL so a reload, a shared link, or coming back from
  // another page lands on the same view. Initialised once from the query
  // string; the effect below writes changes back.
  const [locationId, setLocationId] = useState<string | null>(() => {
    const requested = searchParams.get("location")
    if (requested && locations.some((l) => l.id === requested)) return requested
    return initialLocationId
  })
  const [tab, setTab] = useState(() =>
    searchParams.get("tab") === "active" ? "active" : "users"
  )
  const [searchTerm, setSearchTerm] = useState(() => searchParams.get("q") ?? "")
  const [statusFilter, setStatusFilter] = useState(
    () => searchParams.get("status") ?? "all"
  )
  const [expiresFrom, setExpiresFrom] = useState(
    () => searchParams.get("from") ?? ""
  )
  const [expiresTo, setExpiresTo] = useState(() => searchParams.get("to") ?? "")
  const [detailUsername, setDetailUsername] = useState<string | null>(null)
  const [attentionOpen, setAttentionOpen] = useState(false)
  const [disconnectMode, setDisconnectMode] = useState(false)
  const [sessionToDisconnect, setSessionToDisconnect] =
    useState<ActiveSession | null>(null)
  const [live, setLive] = useLivePreference(true)
  const tabVisible = useTabVisible()

  // Each tab its own sort, both read from `?sort=`: a value meant for the
  // other tab is not one of this tab's columns, so it falls back.
  const userSort = useTableSort<UserSortColumn>(USER_SORTS, null)
  const sessionSort = useTableSort<SessionSortColumn>(SESSION_SORTS, null)

  const users = useHotspotUsers(locationId)
  const sessions = useActiveSessions(locationId, live && tab === "active")
  const disconnect = useDisconnectSession(locationId)

  // Native history.replaceState rather than router.replace: the latter is a
  // navigation, so every keystroke would re-run this route's server
  // component (auth + the locations query) for a change the client already
  // rendered. Next integrates these calls with useSearchParams.
  useEffect(() => {
    const params = new URLSearchParams()
    if (tab !== "users") params.set("tab", tab)
    if (locationId) params.set("location", locationId)
    if (searchTerm) params.set("q", searchTerm)
    if (statusFilter !== "all") params.set("status", statusFilter)
    if (expiresFrom) params.set("from", expiresFrom)
    if (expiresTo) params.set("to", expiresTo)
    const sortParam = tab === "users" ? userSort.param : sessionSort.param
    if (sortParam) params.set("sort", sortParam)

    const query = params.toString()
    window.history.replaceState(
      null,
      "",
      query ? `${window.location.pathname}?${query}` : window.location.pathname
    )
  }, [tab, locationId, searchTerm, statusFilter, expiresFrom, expiresTo, userSort.param, sessionSort.param])

  const data = users.data
  const sessionData = sessions.data

  const filteredUsers = useMemo(() => {
    let filtered = data?.users ?? []

    if (statusFilter === "attention") {
      filtered = filtered.filter((u) => u.drift !== null)
    } else if (statusFilter !== "all") {
      filtered = filtered.filter((u) => u.status === statusFilter)
    }

    if (searchTerm) {
      const needle = searchTerm.toLowerCase()
      filtered = filtered.filter(
        (u) =>
          u.username.toLowerCase().includes(needle) ||
          u.customerEmail?.toLowerCase().includes(needle) ||
          u.planName?.toLowerCase().includes(needle) ||
          u.profile?.toLowerCase().includes(needle)
      )
    }

    // The range is on expiry, which is the date this page exists to watch.
    // Rows with no expiry at all -- a platform voucher that hasn't started
    // -- can't satisfy a range, so they drop out while one is set. The
    // table says so rather than letting them vanish unexplained.
    if (expiresFrom || expiresTo) {
      const start = expiresFrom ? new Date(`${expiresFrom}T00:00:00`) : null
      const end = expiresTo ? new Date(`${expiresTo}T23:59:59.999`) : null

      filtered = filtered.filter((u) => {
        if (!u.expiresAt) return false
        const expiry = new Date(u.expiresAt)
        if (start && expiry < start) return false
        if (end && expiry > end) return false
        return true
      })
    }

    return sortRows(filtered, userSort.state, USER_SORT_VALUES)
  }, [data?.users, searchTerm, statusFilter, expiresFrom, expiresTo, userSort.state])

  const sortedSessions = useMemo(
    () => sortRows(sessionData?.sessions ?? [], sessionSort.state, SESSION_SORT_VALUES),
    [sessionData?.sessions, sessionSort.state]
  )

  const hasDateRange = Boolean(expiresFrom || expiresTo)
  const isFiltered =
    statusFilter !== "all" || searchTerm.length > 0 || hasDateRange

  const liveState = !live
    ? ("off" as const)
    : sessions.gaveUp || sessionData?.reachable === false
      ? ("failing" as const)
      : !tabVisible
        ? ("paused-hidden" as const)
        : ("polling" as const)

  // Disconnect mode does not outlive the view it was switched on in, so
  // nobody returns to a table quietly offering a destructive control they
  // don't remember enabling, and a pending confirmation can't survive to
  // ask about a session belonging to a location that is no longer shown.
  // Done from the two handlers that move the view rather than from an
  // effect watching them: an effect that only calls setState is a second
  // render pass to reach a state this already knows at the event.
  const leaveDisconnectMode = () => {
    setDisconnectMode(false)
    setSessionToDisconnect(null)
  }

  const handleDisconnect = async () => {
    const target = sessionToDisconnect
    if (!target) return

    try {
      await disconnect.mutateAsync({ id: target[".id"], user: target.user })
      toast.add({
        title: "Device disconnected",
        description: `${target.user} was dropped from that session. The voucher still works, so they can log back in.`,
        type: "success",
      })
    } catch (error) {
      // 409 is the server saying the session ended on its own between the
      // last poll and this click. That is the state the operator wanted, so
      // it is information rather than a failure.
      const ended = (error as ApiError).status === 409
      toast.add({
        title: ended
          ? "That session had already ended"
          : "Couldn't disconnect this device",
        description: error instanceof Error ? error.message : "Unknown error",
        type: ended ? "info" : "error",
      })
    } finally {
      setSessionToDisconnect(null)
    }
  }

  // Below every hook, deliberately. This used to sit above the
  // history.replaceState effect and the filtering memo, which made the
  // number of hooks this component runs depend on whether the tenant has
  // any locations - the one thing React does not allow. It survived only
  // because `locations` is a server-rendered prop that cannot change
  // within a mount; anything that later made it change would have thrown
  // "rendered more hooks than during the previous render" here.
  if (locations.length === 0) {
    return (
      <div className="flex flex-col gap-6">
        <PageHeader
          title="Users"
          description="Hotspot users across your locations"
        />
        <SurfaceCard>
          <SurfaceCardContent>
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Users />
                </EmptyMedia>
                <EmptyTitle>No locations yet</EmptyTitle>
                <EmptyDescription>
                  Add a location and connect a router to see its hotspot users
                  here.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          </SurfaceCardContent>
        </SurfaceCard>
      </div>
    )
  }

  // Rendered in one of two places: beside the location picker on phones,
  // where the header stacks and the picker leaves the rest of its row empty,
  // and in the tabs row from md up (where PageHeader goes side by side).
  const liveToggle =
    tab === "active" ? (
      <LiveToggle
        live={live}
        onChange={setLive}
        state={liveState}
        lastUpdated={sessionData?.fetchedAt ?? null}
        isFetching={sessions.isFetching}
        onRefresh={sessions.resume}
      />
    ) : null

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Users"
        description="Everyone on your hotspot - sold through the platform or created on the router"
        action={
          <div className="flex items-center justify-between gap-3">
            <LocationPicker
              locations={locations}
              value={locationId}
              onChange={(value) => {
                setLocationId(value)
                leaveDisconnectMode()
              }}
            />
            {liveToggle && <div className="md:hidden">{liveToggle}</div>}
          </div>
        }
      />

      <Tabs
        value={tab}
        onValueChange={(value) => {
          setTab(value as string)
          leaveDisconnectMode()
        }}
      >
        {/* Tabs and the live controls share one row: both act on the same
            table, and the toggle only appears for the tab it actually
            drives, so it never implies control over the Users list.
            
            Below md the live controls move up beside the location picker
            instead (see liveToggle): stacked under the picker they took a
            row of their own for a pill a third of its width. */}
        <div className="flex flex-col-reverse gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
          <TabsList className="sm:w-fit flex-none">
            <TabsTrigger value="users">
              Users
              {data
                ? isFiltered
                  ? ` (${filteredUsers.length} of ${data.counts.total})`
                  : ` (${data.counts.total})`
                : ""}
            </TabsTrigger>
            <TabsTrigger value="active">
              Active now{sessionData ? ` (${sessionData.sessions.length})` : ""}
            </TabsTrigger>
          </TabsList>

          {tab === "users" && (
            <div className="flex flex-wrap items-center gap-2">
              <SearchInput
                groupClassName="w-full sm:w-64"
                placeholder="Search by username, email, plan..."
                value={searchTerm}
                onValueChange={setSearchTerm}
              />
              <ExpiryRangePicker
                from={expiresFrom}
                to={expiresTo}
                onChange={(from, to) => {
                  setExpiresFrom(from)
                  setExpiresTo(to)
                }}
              />

              <DropdownMenu>
                <DropdownMenuTrigger
                  render={<Button tone="raised" scale="sm" />}
                  className="w-40 shrink-0 justify-between"
                >
                  {STATUS_FILTERS.find((o) => o.value === statusFilter)?.label ??
                    "All status"}
                  <ChevronDown />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-40">
                  <DropdownMenuRadioGroup
                    value={statusFilter}
                    onValueChange={(value) => setStatusFilter(value || "all")}
                  >
                    {STATUS_FILTERS.map((option) => (
                      <DropdownMenuRadioItem
                        key={option.value}
                        value={option.value}
                      >
                        {option.label}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          )}

          {liveToggle && <div className="max-md:hidden">{liveToggle}</div>}
        </div>

        <TabsContent value="users" className="mt-4">
          {users.isLoading ? (
            <TableSkeleton />
          ) : users.isError ? (
            <SurfaceCard>
              <SurfaceCardContent>
                <ErrorState
                  icon={<TriangleAlert />}
                  title="Couldn't load users"
                  description="Something went wrong fetching this location's hotspot users."
                  action={
                    <Button tone="action" onClick={() => users.refetch()}>
                      <RefreshCw />
                      Try again
                    </Button>
                  }
                />
              </SurfaceCardContent>
            </SurfaceCard>
          ) : data ? (
            <div className="flex flex-col gap-4">
              {!data.routerReachable && (
                <Alert>
                  <WifiOff className="size-4" />
                  <AlertDescription>
                    Couldn&apos;t reach {data.routerName} ({data.routerError}).
                    Showing what the platform sold - users created directly on
                    the router aren&apos;t included, and statuses may be out of
                    date.
                  </AlertDescription>
                </Alert>
              )}

              {data.routerClock?.wrong && (
                <Alert>
                  <Clock className="size-4" />
                  <AlertDescription>
                    {data.routerName}&apos;s clock is{" "}
                    {formatClockSkew(data.routerClock.skewSeconds)}, so plans on
                    it end at the wrong time. In Winbox, open System &gt; Clock
                    and System &gt; NTP Client to set the right time. Expiry
                    mismatches on this router aren&apos;t counted below until
                    it&apos;s fixed.
                  </AlertDescription>
                </Alert>
              )}

              {data.counts.needsAttention > 0 && (
                <SurfaceCard>
                  <SurfaceCardContent className="flex flex-col gap-3">
                    <div className="flex items-center gap-3">
                      <Button
                        tone="raised"
                        scale="icon-sm"
                        onClick={() => setAttentionOpen((o) => !o)}
                        aria-expanded={attentionOpen}
                        aria-label={
                          attentionOpen
                            ? "Hide users needing attention"
                            : "Show users needing attention"
                        }
                      >
                        <ChevronDown
                          className={cn(
                            "transition-transform",
                            attentionOpen && "rotate-180"
                          )}
                        />
                      </Button>
                      <div className="flex min-w-0 flex-1 flex-col sm:flex-row sm:items-baseline sm:gap-2">
                        <span className="font-medium">
                          {data.counts.needsAttention}{" "}
                          {data.counts.needsAttention === 1
                            ? "user needs"
                            : "users need"}{" "}
                          attention
                        </span>
                        <span className="text-sm text-muted-foreground">
                          The platform and the router disagree about them.
                        </span>
                      </div>
                      <Button
                        tone="accent"
                        scale="sm"
                        onClick={() => setStatusFilter("attention")}
                      >
                        Filter table
                        <ChevronRight />
                      </Button>
                    </div>
                    {attentionOpen && (
                      <ul className="flex flex-col divide-y border-t">
                        {data.users
                          .filter((u) => u.drift !== null)
                          .map((u) => (
                            <li
                              key={u.username}
                              className="flex items-center justify-between gap-3 py-2.5"
                            >
                              <span className="min-w-0">
                                <span className="font-medium">{u.username}</span>
                                <span className="flex items-center gap-1 text-xs text-muted-foreground">
                                  <AlertTriangle className="size-3 shrink-0" />
                                  {u.drift}
                                </span>
                              </span>
                              <Button
                                tone="raised"
                                scale="sm"
                                onClick={() => setDetailUsername(u.username)}
                              >
                                <Eye />
                                Open
                              </Button>
                            </li>
                          ))}
                      </ul>
                    )}
                  </SurfaceCardContent>
                </SurfaceCard>
              )}

              <SurfaceCard>
                <SurfaceCardHeader>
                  <SurfaceCardTitle>Hotspot users</SurfaceCardTitle>
                  <SurfaceCardDescription>
                    {data.counts.total}{" "}
                    {data.counts.total === 1 ? "user" : "users"} on{" "}
                    {data.routerName}
                  </SurfaceCardDescription>
                </SurfaceCardHeader>
                {/* `inset={false}`: a table runs to the card's edges -- the
                    sunken panel is for blocks, not rows. */}
                <SurfaceCardContent inset={false}>
                  {data.users.length === 0 ? (
                    <Empty>
                      <EmptyHeader>
                        <EmptyMedia variant="icon">
                          <Users />
                        </EmptyMedia>
                        <EmptyTitle>No hotspot users yet</EmptyTitle>
                        <EmptyDescription>
                          Users appear here once vouchers are sold or created on
                          the router.
                        </EmptyDescription>
                      </EmptyHeader>
                    </Empty>
                  ) : (
                    <>
                      {hasDateRange && (
                        <p className="px-4 pb-2 text-xs text-muted-foreground">
                          Users with no expiry date are hidden while a date
                          range is set.
                        </p>
                      )}
                      <UsersTable
                        users={filteredUsers}
                        sort={userSort}
                        isFiltered={isFiltered}
                        onInspect={setDetailUsername}
                      />
                    </>
                  )}
                </SurfaceCardContent>
              </SurfaceCard>
            </div>
          ) : null}
        </TabsContent>

        <TabsContent value="active" className="mt-4">
          {sessions.isLoading ? (
            <TableSkeleton />
          ) : sessions.isError ? (
            // The route answers 200 even when the router is unreachable, so
            // reaching here means the request itself failed -- our API, the
            // network, the session. Distinct from `!reachable` below, and
            // previously it rendered nothing at all.
            <SurfaceCard>
              <SurfaceCardContent>
                <ErrorState
                  icon={<TriangleAlert />}
                  title="Couldn't load active sessions"
                  description="Something went wrong reaching the platform. Check your connection and try again."
                  action={
                    <Button tone="action" onClick={() => sessions.refetch()}>
                      <RefreshCw />
                      Try again
                    </Button>
                  }
                />
              </SurfaceCardContent>
            </SurfaceCard>
          ) : sessionData && !sessionData.reachable ? (
            <SurfaceCard>
              <SurfaceCardContent>
                <ErrorState
                  icon={<WifiOff />}
                  title={`Can't reach ${sessionData.routerName}`}
                  description={
                    <>
                      {sessionData.error}
                      {sessions.gaveUp
                        ? " We've stopped retrying for now."
                        : " Still retrying..."}
                    </>
                  }
                  action={
                    sessions.gaveUp ? (
                      <Button tone="action" onClick={sessions.resume}>
                        <RefreshCw />
                        Try again
                      </Button>
                    ) : undefined
                  }
                />
              </SurfaceCardContent>
            </SurfaceCard>
          ) : sessionData ? (
            <SurfaceCard
              action={
                // Only offered when there is something to disconnect, and
                // the same label-wraps-switch shape the Live control uses,
                // so the two read as one family of card controls.
                sessionData.sessions.length > 0 ? (
                  <label className="flex flex-col items-end gap-2 text-sm">
                    <span className="text-muted-foreground">
                      Disconnect mode
                    </span>
                    <Switch
                      checked={disconnectMode}
                      onCheckedChange={setDisconnectMode}
                      aria-label="Disconnect mode"
                    />
                  </label>
                ) : undefined
              }
            >
              <SurfaceCardHeader>
                <SurfaceCardTitle>Active now</SurfaceCardTitle>
                {/* Placed by hand: the action slot turns this header into a
                    two-column grid, and an auto-placed description lands in
                    the action's column, beside the title instead of under
                    it. */}
                <SurfaceCardDescription className="col-start-1 row-start-2">
                  {sessionData.sessions.length}{" "}
                  {sessionData.sessions.length === 1 ? "device" : "devices"}{" "}
                  connected to {sessionData.routerName}
                </SurfaceCardDescription>
              </SurfaceCardHeader>
              <SurfaceCardContent inset={false}>
                {sessionData.sessions.length === 0 ? (
                  <Empty>
                    <EmptyHeader>
                      <EmptyMedia variant="icon">
                        <Wifi />
                      </EmptyMedia>
                      <EmptyTitle>Nobody connected right now</EmptyTitle>
                      <EmptyDescription>
                        Active sessions appear here as people log in.
                      </EmptyDescription>
                    </EmptyHeader>
                  </Empty>
                ) : (
                  <SessionsTable
                    sessions={sortedSessions}
                    sort={sessionSort}
                    disconnectMode={disconnectMode}
                    onDisconnect={setSessionToDisconnect}
                  />
                )}
              </SurfaceCardContent>
            </SurfaceCard>
          ) : null}
        </TabsContent>
      </Tabs>

      <HotspotUserDialog
        locationId={locationId}
        username={detailUsername}
        open={detailUsername !== null}
        onOpenChange={(next) => {
          if (!next) setDetailUsername(null)
        }}
      />

      {/* A plain dialog rather than an alert dialog: this confirmation is
          reversible - the voucher still works and they can log straight
          back in - so clicking the scrim to back out should just work. */}
      <Dialog
        open={sessionToDisconnect !== null}
        onOpenChange={(next) => {
          // Ignored while the request is in flight, so the scrim and Escape
          // cannot close the dialog out from under a pending disconnect.
          if (!next && !disconnect.isPending) setSessionToDisconnect(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Disconnect {sessionToDisconnect?.user} from this session?
            </DialogTitle>
            <DialogDescription>
              The device at {sessionToDisconnect?.address} drops off the
              hotspot straight away.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose
              render={
                <BaseButton variant="outline" disabled={disconnect.isPending} />
              }
            >
              Cancel
            </DialogClose>
            <BaseButton
              variant="destructive"
              onClick={handleDisconnect}
              disabled={disconnect.isPending}
            >
              {disconnect.isPending ? "Disconnecting..." : "Disconnect device"}
            </BaseButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

function UsersTable({
  users,
  sort,
  isFiltered,
  onInspect,
}: {
  users: MergedHotspotUser[]
  sort: TableSort<UserSortColumn>
  isFiltered: boolean
  onInspect: (username: string) => void
}) {
  // The caller handles "this location has no users at all"; reaching here
  // with nothing means the search or status filter excluded them, which is
  // a different thing to say.
  if (users.length === 0 && isFiltered) {
    return (
      <div className="p-8 text-center text-sm text-muted-foreground">
        No users match this search or filter.
      </div>
    )
  }

  return (
    <Table>
      <TableHeader>
        <TableRow>
          <SortHead label="Username" direction={sort.direction("username")} onSort={() => sort.press("username")} />
          <TableHead>Source</TableHead>
          <SortHead label="Status" direction={sort.direction("status")} onSort={() => sort.press("status")} />
          <SortHead label="Plan" direction={sort.direction("plan")} onSort={() => sort.press("plan")} />
          <TableHead>Profile</TableHead>
          <SortHead label="Expires" direction={sort.direction("expires")} onSort={() => sort.press("expires")} />
          <TableHead>Customer</TableHead>
          <TableHead className="w-12">
            <span className="sr-only">View details</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {users.map((user) => (
          <TableRow key={user.username}>
            <TableCell className="font-medium">
              {user.username}
              {user.drift && (
                <span className="mt-1 flex items-center gap-1 text-xs text-muted-foreground">
                  <AlertTriangle className="size-3 shrink-0" />
                  {user.drift}
                </span>
              )}
              {!user.drift && !user.note && user.routerState === "unknown" && (
                <span className="mt-1 block text-xs text-muted-foreground">
                  Router not checked
                </span>
              )}
              {!user.drift && user.note && (
                <span className="mt-1 block text-xs text-muted-foreground">
                  {user.note}
                </span>
              )}
            </TableCell>
            <TableCell>
              <Badge
                variant={user.source === "platform" ? "secondary" : "outline"}
              >
                {user.source === "platform" ? "Platform" : "Router"}
              </Badge>
            </TableCell>
            <TableCell>
              <Badge variant={STATUS_VARIANT[user.status]}>
                {STATUS_LABEL[user.status]}
              </Badge>
            </TableCell>
            <TableCell>{user.planName ?? "-"}</TableCell>
            <TableCell>{user.profile ?? "-"}</TableCell>
            <TableCell>
              <ExpiryCell user={user} />
            </TableCell>
            <TableCell className="text-muted-foreground">
              {user.customerEmail ?? "-"}
            </TableCell>
            <TableCell className="text-right">
              <Button
                tone="ghost"
                scale="sm"
                onClick={() => onInspect(user.username)}
                aria-label={`View details for ${user.username}`}
              >
                <Eye />
              </Button>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

/**
 * The disconnect column is always rendered and animates between zero and
 * full width, because a column that is mounted and unmounted cannot be
 * transitioned - the row just reflows in one frame. The padding lives on
 * this inner div rather than the cell so the collapsed state is truly 0px
 * wide, and `overflow-hidden` clips the button while it slides.
 */
const DISCONNECT_COLUMN =
  "w-0 overflow-hidden transition-[width,opacity] duration-200 ease-out motion-reduce:transition-none"

function SessionsTable({
  sessions,
  sort,
  disconnectMode,
  onDisconnect,
}: {
  sessions: ActiveSession[]
  sort: TableSort<SessionSortColumn>
  disconnectMode: boolean
  onDisconnect: (session: ActiveSession) => void
}) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead className="p-0">
            <div className={cn(DISCONNECT_COLUMN, disconnectMode && "w-12")}>
              <span className="sr-only">Disconnect</span>
            </div>
          </TableHead>
          <SortHead label="User" direction={sort.direction("user")} onSort={() => sort.press("user")} />
          <TableHead>IP address</TableHead>
          <TableHead>MAC</TableHead>
          <SortHead label="Uptime" direction={sort.direction("uptime")} onSort={() => sort.press("uptime")} />
          <SortHead label="Downloaded" direction={sort.direction("downloaded")} onSort={() => sort.press("downloaded")} />
          <SortHead label="Uploaded" direction={sort.direction("uploaded")} onSort={() => sort.press("uploaded")} />
        </TableRow>
      </TableHeader>
      <TableBody>
        {sessions.map((session) => (
          <TableRow key={session[".id"]}>
            <TableCell className="p-0">
              <div
                className={cn(
                  DISCONNECT_COLUMN,
                  "pl-3",
                  disconnectMode ? "w-12 opacity-100" : "opacity-0"
                )}
              >
                <Button
                  tone="ghost"
                  scale="icon-sm"
                  // Off-mode is a zero-width clip, so without this the
                  // invisible buttons stay in the tab order and clickable.
                  disabled={!disconnectMode}
                  onClick={() => onDisconnect(session)}
                  aria-label={`Disconnect ${session.user} from this session`}
                >
                  <CircleMinus className="text-destructive" />
                </Button>
              </div>
            </TableCell>
            <TableCell className="font-medium">{session.user}</TableCell>
            <TableCell>{session.address}</TableCell>
            <TableCell className="text-muted-foreground">
              {session["mac-address"]}
            </TableCell>
            <TableCell>{session.uptime || "-"}</TableCell>
            <TableCell>{formatBytes(session["bytes-out"])}</TableCell>
            <TableCell>{formatBytes(session["bytes-in"])}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

/**
 * Sits on a card like the loaded table does, so the page doesn't reflow
 * when the data lands.
 */
function TableSkeleton() {
  return (
    <SurfaceCard>
      <SurfaceCardHeader>
        <Skeleton className="h-5 w-32" />
      </SurfaceCardHeader>
      <SurfaceCardContent inset={false} className="flex flex-col gap-2">
        {Array.from({ length: 5 }).map((_, i) => (
          <Skeleton key={i} className="h-12 w-full" />
        ))}
      </SurfaceCardContent>
    </SurfaceCard>
  )
}
