"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { CalendarClock } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { toast } from "@/components/ui/toast";
import { useAuth } from "@/providers/auth-provider";
import { formatDay } from "@/lib/utils";

/**
 * A booked move to a cheaper plan, on the Billing plan card: what happens and
 * when, and a way to keep the current plan instead (DELETE
 * /api/admin/billing/plan). The move itself is applied by the server when the
 * paid time runs out (lib/plan-change-apply.ts).
 *
 * `canManage` false is a superadmin looking at somebody else's settings: the
 * notice, no button.
 */
export function ScheduledPlanChangeNotice({
  currentPlanName,
  newPlanName,
  effectiveAt,
  canManage,
}: {
  currentPlanName: string;
  newPlanName: string;
  effectiveAt: string;
  canManage: boolean;
}) {
  const router = useRouter();
  const { user } = useAuth();
  const [busy, setBusy] = useState(false);
  const day = formatDay(new Date(effectiveAt));

  const keepCurrent = async () => {
    setBusy(true);
    try {
      const token = await user?.getIdToken();
      const response = await fetch("/api/admin/billing/plan", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      const json = await response.json();
      if (!json.success) throw new Error(json.error || "Couldn't cancel the change");
      toast.add({ title: `You're staying on ${currentPlanName}`, type: "success" });
      router.refresh();
    } catch (err) {
      toast.add({
        title: err instanceof Error ? err.message : "Couldn't cancel the change",
        type: "error",
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Alert className="sm:col-span-3">
      <CalendarClock className="h-4 w-4" />
      <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
        <span>
          Moving to {newPlanName} on {day}. You keep {currentPlanName} until then,
          because you&apos;ve paid for it.
        </span>
        {canManage && (
          <Button variant="outline" size="sm" onClick={keepCurrent} disabled={busy}>
            {busy ? "Cancelling..." : `Keep ${currentPlanName}`}
          </Button>
        )}
      </AlertDescription>
    </Alert>
  );
}
