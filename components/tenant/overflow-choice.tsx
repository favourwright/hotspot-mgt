"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Panel } from "@/components/system/surface-card";
import { toast } from "@/components/ui/toast";
import { useAuth } from "@/providers/auth-provider";
import { formatDay } from "@/lib/utils";
import type { OverflowMode } from "@/lib/overflow";

/**
 * The owner's choice at their customer limit, on the Billing plan card: keep
 * selling, with a share of each sale by a customer beyond the limit going to
 * the platform, or turn new customers away (docs/plans/overflow-billing.md).
 *
 * Rendered only for a tenant who has been given terms, with the rate and
 * limit they were told (`Tenant.overflow`), never the plan's live values.
 * Saving is PATCH /api/admin/billing/overflow, which logs the choice.
 *
 * `canManage` false is a superadmin viewing the page: the state, no buttons.
 */
export function OverflowChoice({
  mode,
  feePercent,
  maxCustomers,
  startsAt,
  canManage,
}: {
  mode: OverflowMode;
  feePercent: number;
  maxCustomers: number;
  /** When charging begins, only while that is still ahead (the server decides). */
  startsAt: string | null;
  canManage: boolean;
}) {
  const router = useRouter();
  const { user } = useAuth();
  const [busy, setBusy] = useState(false);
  const starts = startsAt ? formatDay(new Date(startsAt)) : null;

  const choose = async (next: OverflowMode) => {
    if (next === mode) return;
    setBusy(true);
    try {
      const token = await user?.getIdToken();
      const response = await fetch("/api/admin/billing/overflow", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ mode: next }),
      });
      const json = await response.json();
      if (!json.success) throw new Error(json.error || "Couldn't save your choice");
      toast.add({
        title:
          next === "overflow"
            ? "You'll keep selling past your limit"
            : "New customers will be turned away at your limit",
        type: "success",
      });
      router.refresh();
    } catch (err) {
      toast.add({ title: err instanceof Error ? err.message : "Couldn't save your choice", type: "error" });
    } finally {
      setBusy(false);
    }
  };

  const options: Array<{ value: OverflowMode; title: string; detail: string }> = [
    {
      value: "overflow",
      title: "Keep selling",
      detail: `Customers beyond your ${maxCustomers} can still buy. ${feePercent}% of each of their sales goes to OgaWiFi, only while you are over the limit.`,
    },
    {
      value: "hard_cap",
      title: "Stop taking new customers",
      detail: "New customers are turned away at the limit, as now. Nothing extra is charged.",
    },
  ];

  return (
    <div className="space-y-2 sm:col-span-3">
      <Label>When you reach your customer limit</Label>
      <div className="grid gap-2 sm:grid-cols-2">
        {options.map((option) => {
          const selected = option.value === mode;
          return (
            <Panel key={option.value} className={selected ? "space-y-2 ring-2 ring-primary" : "space-y-2"}>
              <p className="text-sm font-medium">
                {option.title}
                {selected ? " (your choice)" : ""}
              </p>
              <p className="text-xs text-muted-foreground">{option.detail}</p>
              {canManage && !selected && (
                <Button variant="outline" size="sm" disabled={busy} onClick={() => choose(option.value)}>
                  {busy ? "Saving..." : `Choose ${option.title.toLowerCase()}`}
                </Button>
              )}
            </Panel>
          );
        })}
      </div>
      {starts && (
        <p className="text-xs text-muted-foreground">
          Nothing is charged before {starts}. You can change this any time.
        </p>
      )}
    </div>
  );
}
