"use client";

import { useState } from "react";

import { apiClient } from "@/lib/api-client";
import { Button } from "@/components/system/button";
import {
  SurfaceCard,
  SurfaceCardContent,
  SurfaceCardDescription,
  SurfaceCardFooter,
  SurfaceCardHeader,
  SurfaceCardTitle,
} from "@/components/system/surface-card";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import type { OverflowMode } from "@/lib/overflow";

interface OverflowChoiceProps {
  /** The tenant's terms (`Tenant.overflow`), never the plan's live values. */
  initialMode: OverflowMode;
  feePercent: number;
  maxCustomers: number;
  /**
   * False for a superadmin viewing someone else's settings. The API refuses
   * the write regardless; this stops offering an action that would be
   * refused, the same as RenewalSettings.
   */
  canEdit: boolean;
}

/**
 * The owner's choice at their customer limit: keep selling, with a share of
 * each sale by a customer beyond the limit going to the platform, or turn new
 * customers away (docs/billing-and-payments.md, "Overflow billing").
 *
 * Shaped after `RenewalSettings`, its own card on the settings page with one
 * switch row, because it is a setting like those and the settings page shows
 * settings that way. Saved behind a button for the same reason Renewals is:
 * it decides what the next sale costs, and a mis-tap that applied itself
 * silently is the wrong kind of cheap. Saving is
 * PATCH /api/admin/billing/overflow, which logs the choice
 * (`billingTermsLog`).
 *
 * Rendered only for a tenant who has terms: before overflow starts for them
 * there is nothing to choose between.
 */
export function OverflowChoice({ initialMode, feePercent, maxCustomers, canEdit }: OverflowChoiceProps) {
  const [keepSelling, setKeepSelling] = useState(initialMode === "overflow");
  const [saved, setSaved] = useState<OverflowMode>(initialMode);
  const [saving, setSaving] = useState(false);

  const dirty = (keepSelling ? "overflow" : "hard_cap") !== saved;

  async function save() {
    setSaving(true);
    const mode: OverflowMode = keepSelling ? "overflow" : "hard_cap";
    try {
      await apiClient.patch("/api/admin/billing/overflow", { mode });
      setSaved(mode);
      toast.add({
        title:
          mode === "overflow"
            ? "You'll keep selling past your limit"
            : "New customers will be turned away at your limit",
        type: "success",
      });
    } catch (error) {
      toast.add({
        title: "Could not save that",
        description:
          error instanceof Error ? error.message : "Your customer limit setting is unchanged. Try again.",
        type: "error",
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <SurfaceCard>
      <SurfaceCardHeader>
        <SurfaceCardTitle>Customer limit</SurfaceCardTitle>
        <SurfaceCardDescription>
          What happens when {maxCustomers} customers have bought from you in the last 30 days and a new one
          wants to.
        </SurfaceCardDescription>
      </SurfaceCardHeader>

      <SurfaceCardContent className="space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <Label htmlFor="overflow-keep-selling" className="text-sm font-medium">
              Keep selling past the limit
            </Label>
            <p className="max-w-xl text-xs text-muted-foreground">
              On, new customers can still buy, and {feePercent}% of each of their sales goes to OgaWiFi, only
              while you are over the limit. Off, they are turned away before they can pay, and nothing extra
              is charged. Customers within your limit are never affected.
            </p>
          </div>
          <Switch
            id="overflow-keep-selling"
            checked={keepSelling}
            disabled={!canEdit || saving}
            onCheckedChange={(checked) => setKeepSelling(Boolean(checked))}
          />
        </div>
      </SurfaceCardContent>

      {canEdit && (
        <SurfaceCardFooter>
          <Button tone="field" scale="sm" onClick={save} disabled={saving || !dirty}>
            {saving ? "Saving..." : "Save"}
          </Button>
        </SurfaceCardFooter>
      )}
    </SurfaceCard>
  );
}
