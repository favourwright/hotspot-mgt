"use client";

import { useCallback, useRef, useState } from "react";
import { ShieldAlert } from "lucide-react";

import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from "@/components/system/alert-dialog";
import { Button } from "@/components/system/button";
import {
  acknowledgePrivateMac,
  hasAcknowledgedPrivateMac,
  isPrivateMacAddress,
} from "@/lib/mac-address";

/**
 * A warning, never a gate: the customer can always continue.
 *
 * The MAC cannot say whether a private address is Fixed (harmless here) or
 * Rotating (the one that gets a phone treated as a new device), so refusing
 * on it would turn away people who had nothing wrong. The copy hands that
 * judgement to the only party who can make it - the customer, who can see
 * their own setting - and the dismissal is keyed on the MAC so a Fixed
 * address is asked once and a Rotating one is asked again each time it
 * changes. See lib/mac-address.ts.
 *
 * Shown on the tap, not on arrival. Both iOS and Android ship private
 * addressing on, so a dialog on page load would stand between most
 * customers and the form on every visit.
 */
export function usePrivateMacConfirm({
  mac,
  enabled,
  continueLabel,
}: {
  mac: string | null;
  /** The tenant's `portalMacNotice` switch. */
  enabled: boolean;
  /** What the button does: "Connect anyway", "Continue to buy". */
  continueLabel: string;
}) {
  const [open, setOpen] = useState(false);
  // A ref rather than state: it is only read in the click handler, and
  // keeping it out of render means a pending action never re-renders the
  // form underneath the dialog.
  const pending = useRef<(() => void) | null>(null);

  /**
   * Runs `proceed` straight away unless this address needs the warning.
   * Returns whether it ran, so a form handler knows to stop its default.
   */
  const confirm = useCallback(
    (proceed: () => void): boolean => {
      if (
        !enabled ||
        !isPrivateMacAddress(mac) ||
        hasAcknowledgedPrivateMac(mac)
      ) {
        proceed();
        return true;
      }
      pending.current = proceed;
      setOpen(true);
      return false;
    },
    [enabled, mac]
  );

  function handleContinue() {
    acknowledgePrivateMac(mac);
    setOpen(false);
    const run = pending.current;
    pending.current = null;
    run?.();
  }

  function handleOpenChange(next: boolean) {
    setOpen(next);
    if (!next) pending.current = null;
  }

  const dialog = (
    <AlertDialog open={open} onOpenChange={handleOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogMedia>
            <ShieldAlert />
          </AlertDialogMedia>
          <AlertDialogTitle>
            Your phone is using a private Wi-Fi address
          </AlertDialogTitle>
          <AlertDialogDescription>
            If it changes, this network will see your phone as a new device,
            and your voucher may stop working on it.
          </AlertDialogDescription>
        </AlertDialogHeader>

        <div className="space-y-3 text-sm">
          <p>
            <span className="font-medium">Set to Fixed?</span> You are fine,
            nothing to do.
          </p>
          <p>
            <span className="font-medium">Set to Rotating or random?</span>{" "}
            Change it for this network first:
          </p>
          <ul className="space-y-1.5 rounded-lg bg-sunken px-4 py-3 text-muted-foreground">
            <li>
              <span className="font-medium text-foreground">iPhone:</span>{" "}
              Settings &gt; Wi-Fi &gt; tap (i) next to this network &gt;
              Private Wi-Fi Address &gt; Fixed or Off
            </li>
            <li>
              <span className="font-medium text-foreground">Android:</span>{" "}
              Settings &gt; Wi-Fi &gt; this network &gt; Privacy &gt; Use
              device MAC
            </li>
          </ul>
          <p className="text-muted-foreground">
            Then reconnect to this Wi-Fi and open this page again.
          </p>
        </div>

        <AlertDialogFooter>
          <Button tone="sunken" onClick={() => handleOpenChange(false)}>
            I&apos;ll change it
          </Button>
          <Button tone="action" onClick={handleContinue}>
            {continueLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );

  return { confirm, dialog };
}
