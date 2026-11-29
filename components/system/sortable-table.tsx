"use client"

import { createContext, useContext, useId, type ReactNode } from "react"
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type Announcements,
  type DragEndEvent,
  type Modifier,
  type UniqueIdentifier,
} from "@dnd-kit/core"
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable"
import { CSS } from "@dnd-kit/utilities"
import { GripVertical } from "lucide-react"
import { TableBody, TableCell, TableHead, TableRow } from "@/components/ui/table"
import { cn } from "@/lib/utils"

/**
 * A table whose rows can be put in order by dragging a grip, or from the
 * keyboard: focus the grip, Space to lift, arrows to move, Space to drop,
 * Escape to cancel.
 *
 *   <Table>
 *     <TableHeader><TableRow><SortableHeadCell /> ...</TableRow></TableHeader>
 *     <SortableTableBody items={plans} getLabel={(p) => p.name} onReorder={save}>
 *       {plans.map((plan) => (
 *         <SortableTableRow key={plan.id} id={plan.id}>
 *           <TableCell>{plan.name}</TableCell>
 *         </SortableTableRow>
 *       ))}
 *     </SortableTableBody>
 *   </Table>
 *
 * The grip is the row's first cell, added by `SortableTableRow`, so a header
 * needs a `SortableHeadCell` in the same place. Rows that must not move (an
 * archived plan below the ordered ones) go after the sortable ones as plain
 * rows with `SortableSpacerCell` first, to keep the columns lined up.
 *
 * `disabled` hides every grip but keeps the column, for a read-only view.
 * Only the grip starts a drag, never the row, so the row's menus, links and
 * text selection behave as in any other table.
 */

/** Rows only move up and down. (@dnd-kit/modifiers' own, without the package.) */
const restrictToVerticalAxis: Modifier = ({ transform }) => ({ ...transform, x: 0 })

const DisabledContext = createContext(false)

export function SortableTableBody<T extends { id: string }>({
  items,
  getLabel,
  onReorder,
  disabled = false,
  className,
  children,
}: {
  /** In their current order. Only `id` is read, plus `getLabel`. */
  items: readonly T[]
  /** What a screen reader calls a row while it moves. */
  getLabel: (item: T) => string
  /** Every sortable id, in the new order. Called only when something moved. */
  onReorder: (ids: string[]) => void
  disabled?: boolean
  className?: string
  children: ReactNode
}) {
  // A stable id keeps dnd-kit's generated aria ids identical on the server
  // and the client; without it every sortable table is a hydration warning.
  const id = useId()
  const sensors = useSensors(
    // A few pixels of travel before a drag begins, so a click on the grip
    // (or a tap that wobbles) is still a click.
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  )
  const ids = items.map((item) => item.id)

  const label = (itemId: UniqueIdentifier) => {
    const item = items.find((candidate) => candidate.id === itemId)
    return item ? getLabel(item) : "Row"
  }
  const position = (itemId: UniqueIdentifier) =>
    `position ${ids.indexOf(String(itemId)) + 1} of ${ids.length}`

  const announcements: Announcements = {
    onDragStart: ({ active }) =>
      `Picked up ${label(active.id)}, at ${position(active.id)}.`,
    onDragOver: ({ active, over }) =>
      over ? `${label(active.id)} moved to ${position(over.id)}.` : undefined,
    onDragEnd: ({ active, over }) =>
      over
        ? `${label(active.id)} dropped at ${position(over.id)}.`
        : `${label(active.id)} dropped.`,
    onDragCancel: ({ active }) =>
      `Moving ${label(active.id)} was cancelled. It is back where it was.`,
  }

  function onDragEnd({ active, over }: DragEndEvent) {
    if (!over || active.id === over.id) return
    onReorder(
      arrayMove(ids, ids.indexOf(String(active.id)), ids.indexOf(String(over.id)))
    )
  }

  return (
    <DndContext
      id={id}
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={[restrictToVerticalAxis]}
      onDragEnd={onDragEnd}
      accessibility={{
        // dnd-kit renders its instructions and live region as <div>s where
        // DndContext sits, which here is inside <table>: invalid markup and a
        // hydration error. Portal them to <body> instead. They render only
        // after mount, so the server never reads `document`.
        container: typeof document === "undefined" ? undefined : document.body,
        announcements,
        screenReaderInstructions: {
          draggable:
            "To move this row, press Space or Enter to pick it up, use the arrow keys to move it, and press Space or Enter again to drop it. Press Escape to cancel.",
        },
      }}
    >
      <SortableContext items={ids} strategy={verticalListSortingStrategy} disabled={disabled}>
        <DisabledContext.Provider value={disabled}>
          <TableBody className={className}>{children}</TableBody>
        </DisabledContext.Provider>
      </SortableContext>
    </DndContext>
  )
}

export function SortableTableRow({
  id,
  label,
  className,
  children,
}: {
  id: string
  /** Names the grip for a screen reader: "Reorder <label>". */
  label: string
  className?: string
  children: ReactNode
}) {
  const disabled = useContext(DisabledContext)
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id, disabled })

  return (
    <TableRow
      ref={setNodeRef}
      data-dragging={isDragging || undefined}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(
        // Lifted off the inset panel while it moves: the card's own surface,
        // rounded at its ends, over its neighbours.
        "data-dragging:relative data-dragging:z-10 data-dragging:bg-card data-dragging:shadow-lg data-dragging:hover:bg-card",
        "data-dragging:[&>td:first-child]:rounded-l-xl data-dragging:[&>td:last-child]:rounded-r-xl",
        className
      )}
    >
      <TableCell className="w-10 py-1.5 pr-0 pl-1">
        {disabled ? null : (
          <button
            type="button"
            ref={setActivatorNodeRef}
            {...attributes}
            {...listeners}
            aria-label={`Reorder ${label}`}
            className={cn(
              "flex size-8 cursor-grab touch-none items-center justify-center rounded-lg text-muted-foreground outline-none",
              "hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 active:cursor-grabbing",
              isDragging && "bg-muted text-foreground"
            )}
          >
            <GripVertical className="size-4.5" strokeWidth={1.75} />
          </button>
        )}
      </TableCell>
      {children}
    </TableRow>
  )
}

/** The header cell above the grips. */
export function SortableHeadCell() {
  return (
    <TableHead className="w-10 pr-0 pl-1">
      <span className="sr-only">Order</span>
    </TableHead>
  )
}

/** The grip column's cell in a row that does not take part in the order. */
export function SortableSpacerCell() {
  return <TableCell className="w-10 pr-0 pl-1" />
}
