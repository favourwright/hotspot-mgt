/**
 * The order a list of things is shown in, when a person chose that order by
 * dragging rather than it falling out of a date or a price.
 *
 * Each sortable document carries a `sortOrder` integer: its position within
 * its own list, 0 first. "Its own list" matters - a tenant plan's position is
 * among the plans of its location, not among every plan the tenant has,
 * because a customer only ever sees one location's plans at a time.
 *
 * The positions are written all at once by `writeDisplayOrder` in
 * `lib/display-order-server.ts`, so a list that has been reordered once holds
 * 0..n-1 with no gaps or ties. A list never reordered may hold none at all
 * (tenant plans created before ordering existed) or ties (billing plans all
 * left at the old form default of 0); `fallback` decides between those.
 *
 * Sorted in memory everywhere, never with a Firestore `orderBy("sortOrder")`:
 * that would silently drop every document that has no `sortOrder` yet, which
 * is every existing tenant plan, and would need a composite index wherever it
 * met a `where`.
 *
 * Client-safe: no server imports here.
 */

export interface DisplayOrdered {
  id: string
  sortOrder?: number | null
}

/**
 * Explicit positions first, in order; anything without one after them, in
 * `fallback`'s order; the id last, so the result never depends on the order
 * Firestore happened to return.
 */
export function compareDisplayOrder<T extends DisplayOrdered>(
  fallback?: (a: T, b: T) => number
): (a: T, b: T) => number {
  return (a, b) => {
    const aHas = typeof a.sortOrder === "number"
    const bHas = typeof b.sortOrder === "number"
    if (aHas && bHas && a.sortOrder !== b.sortOrder) {
      return (a.sortOrder as number) - (b.sortOrder as number)
    }
    if (aHas !== bHas) return aHas ? -1 : 1
    return (fallback?.(a, b) ?? 0) || a.id.localeCompare(b.id)
  }
}

/** A sorted copy; the input is left alone. */
export function sortByDisplayOrder<T extends DisplayOrdered>(
  items: readonly T[],
  fallback?: (a: T, b: T) => number
): T[] {
  return [...items].sort(compareDisplayOrder(fallback))
}

/**
 * The same items with `sortOrder` set from their place in `ids`, for showing
 * a new order before the server has confirmed it. Items not in `ids` are
 * returned unchanged.
 */
export function applyDisplayOrder<T extends DisplayOrdered>(
  items: readonly T[],
  ids: readonly string[]
): T[] {
  const position = new Map(ids.map((id, index) => [id, index]))
  return items.map((item) =>
    position.has(item.id) ? { ...item, sortOrder: position.get(item.id) } : item
  )
}

/**
 * How a tenant's plans are ordered: the owner's order, and for plans they
 * have not placed yet, cheapest first, which is what a price list does when
 * nobody has said otherwise.
 */
export function comparePlans<
  T extends DisplayOrdered & { price: number; createdAt: Date | string },
>(a: T, b: T): number {
  return compareDisplayOrder<T>(
    (x, y) =>
      x.price - y.price ||
      new Date(x.createdAt).getTime() - new Date(y.createdAt).getTime()
  )(a, b)
}

export function sortPlans<
  T extends DisplayOrdered & { price: number; createdAt: Date | string },
>(plans: readonly T[]): T[] {
  return [...plans].sort(comparePlans)
}
