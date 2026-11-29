"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "@/components/ui/toast"
import type { ApiError } from "@/lib/api-client"

export type OrderSaveStatus = "idle" | "saving" | "saved"

/** How long "Order saved" and its Undo stay up after the last change. */
const SAVED_VISIBLE_MS = 8000

const SKIPPED = Symbol("skipped")

/**
 * Saving the order a person dragged a list into, the same way on every page
 * that has one.
 *
 * The new order shows at once (`apply`) and is saved behind it (`save`).
 * Saves go one at a time, in the order they were made: two quick drags must
 * not race, or the server could end on the first one. A refused save puts the
 * list back as it was and says why; a 409 means the list itself changed
 * underneath (a plan added in another tab), so `onStale` gets to reload it.
 *
 * `undo` puts back the order from before the last change, once.
 */
export function useOrderSave({
  apply,
  save,
  onStale,
}: {
  apply: (ids: string[]) => void
  save: (ids: string[]) => Promise<unknown>
  onStale?: () => void
}) {
  const [status, setStatus] = useState<OrderSaveStatus>("idle")
  const queue = useRef<Promise<unknown>>(Promise.resolve())
  const pending = useRef(0)
  const undoTo = useRef<string[] | null>(null)
  // Bumped when a save fails. A save queued behind it was built on the
  // order that just got put back, so it is dropped rather than sent.
  const generation = useRef(0)
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => () => clearTimeout(hideTimer.current), [])

  const commit = useCallback(
    (next: string[], previous: string[], { undoable }: { undoable: boolean }) => {
      apply(next)
      clearTimeout(hideTimer.current)
      setStatus("saving")
      pending.current += 1
      const madeIn = generation.current

      queue.current = queue.current
        .then(() => (madeIn === generation.current ? save(next) : SKIPPED))
        .then(
          (result) => {
            pending.current -= 1
            if (result === SKIPPED || pending.current > 0) return
            undoTo.current = undoable ? previous : null
            setStatus(undoable ? "saved" : "idle")
            if (undoable) {
              hideTimer.current = setTimeout(() => {
                setStatus("idle")
                undoTo.current = null
              }, SAVED_VISIBLE_MS)
            }
          },
          (error: ApiError) => {
            pending.current -= 1
            generation.current += 1
            apply(previous)
            undoTo.current = null
            setStatus("idle")
            if (error?.status === 409) onStale?.()
            toast.add({
              title: "Couldn't save the new order",
              description: error?.message || "Something went wrong. Try again.",
              type: "error",
            })
          }
        )
    },
    [apply, save, onStale]
  )

  const reorder = useCallback(
    (next: string[], previous: string[]) => commit(next, previous, { undoable: true }),
    [commit]
  )

  const undo = useCallback(
    (current: string[]) => {
      const target = undoTo.current
      if (!target) return
      undoTo.current = null
      commit(target, current, { undoable: false })
    },
    [commit]
  )

  return { status, reorder, undo }
}
