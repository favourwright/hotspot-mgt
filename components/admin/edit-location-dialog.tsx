"use client";

import { FormEvent, useState } from "react";
import { useUpdateLocation } from "@/hooks/use-locations";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/system/dialog";
import { useErrorState } from "@/components/system/use-error-state";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { toast } from "@/components/ui/toast";
import { Location, Router } from "@/types/schemas";

interface EditLocationDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSuccess: () => void;
  location: Location | null;
  /** The router backing this location, shown read-only. */
  router?: Router | null;
}

/**
 * Only the name is editable. The router is fixed because a router backs
 * exactly one location and the portal is installed on it; the link key is
 * fixed because it is printed on walls. Both are shown so the owner can see
 * why they are not inputs. See `docs/locations-and-routers.md`.
 *
 * The table remounts this dialog on every open (locations-table.tsx), so the
 * form starts from the location and nothing resets it in an effect.
 */
export function EditLocationDialog({
  open,
  onOpenChange,
  onSuccess,
  location,
  router,
}: EditLocationDialogProps) {
  const [name, setName] = useState(location?.name ?? "");
  const [error, setError] = useErrorState("Couldn't update location");

  const updateLocation = useUpdateLocation();
  const isPending = updateLocation.isPending;

  const trimmed = name.trim();
  const unchanged = trimmed === (location?.name ?? "");

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!location) return;
    if (trimmed.length < 2) {
      setError("Name must be at least 2 characters");
      return;
    }

    try {
      await updateLocation.mutateAsync({
        id: location.id,
        data: { name: trimmed },
      });

      toast.add({
        title: "Location updated",
        description: "Location name saved.",
        type: "success",
      });

      onSuccess();
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update location");
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Edit location</DialogTitle>
          <DialogDescription>
            Rename this location. The new name replaces the old one on its
            plans, vouchers and transactions. Customer links and QR codes keep
            working.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="edit-location-name">Location name</Label>
            <Input
              id="edit-location-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={isPending}
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="edit-location-router">Router</Label>
            <Input
              id="edit-location-router"
              value={router?.name ?? "Router not found"}
              disabled
            />
            <p className="text-xs text-muted-foreground">
              A router backs one location and can&apos;t be changed after
              creation. To use a different router, add a new location.
            </p>
          </div>

          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={isPending}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={isPending || unchanged || !trimmed}>
              {isPending ? "Saving..." : "Save Changes"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
