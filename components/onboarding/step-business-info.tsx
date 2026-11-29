"use client";

import { useState, useEffect } from "react";
import { CircleCheck, Loader2, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/components/ui/input-group";
import { cn } from "@/lib/utils";
import { tenantUrl } from "@/lib/tenant-url";
import type { OnboardingFormData } from "@/stores/onboarding-store";

type SlugStatus = "idle" | "checking" | "available" | "taken" | "invalid";

const SLUG_PATTERN = /^[a-z0-9-]+$/;

/**
 * What a slug's shape alone says, before asking the server: too short to
 * check is "idle", bad characters are "invalid", and null means it is worth
 * asking about.
 */
function slugShapeStatus(slug: string): SlugStatus | null {
  if (slug.length < 3) return "idle";
  if (!SLUG_PATTERN.test(slug)) return "invalid";
  return null;
}

/** Whether a slug is free; null when the server could not be asked. */
async function lookupSlug(slug: string): Promise<boolean | null> {
  try {
    const response = await fetch(`/api/auth/check-slug?slug=${encodeURIComponent(slug)}`);
    const result = await response.json();
    return Boolean(result.success && result.data.available);
  } catch {
    return null;
  }
}

export function Step1BusinessInfo({
  state,
  updateField,
}: {
  state: OnboardingFormData;
  updateField: (field: string, value: unknown) => void;
}) {
  // Arriving back on this step with a slug already typed re-checks it (the
  // effect below), so it starts out as whatever that check is about to say.
  const [slugStatus, setSlugStatus] = useState<SlugStatus>(() =>
    slugShapeStatus(state.slug) ?? "checking"
  );
  const [slugCheckTimeout, setSlugCheckTimeout] = useState<NodeJS.Timeout | null>(null);

  const generateSlug = (name: string) => {
    return name
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .substring(0, 30);
  };

  /** Records what the server said about a slug; null is "couldn't ask". */
  const applySlugAnswer = (available: boolean | null) => {
    setSlugStatus(available === null ? "idle" : available ? "available" : "taken");
    updateField("slugAvailable", available === true);
  };

  const checkSlugAvailability = async (slug: string) => {
    if (slug.length < 3 || !SLUG_PATTERN.test(slug)) {
      setSlugStatus("invalid");
      updateField("slugAvailable", false);
      return;
    }
    setSlugStatus("checking");
    applySlugAnswer(await lookupSlug(slug));
  };

  // Re-checks availability when somebody arrives back on this step, and
  // deliberately **not** when the slug changes.
  //
  // `state.slug` and `checkSlugAvailability` are omitted on purpose, not by
  // oversight: typing is already handled by the debounced path in
  // handleSlugChange below, and adding them here would fire an unauthorised
  // API call - and the Firestore read behind it - on every keystroke,
  // alongside the debounce rather than instead of it.
  //
  // This step is only mounted while it is the current one, so "arriving" is
  // mounting. Only the answer is set here; the "checking" state was the
  // initial one, and an answer for a step already left is dropped.
  useEffect(() => {
    if (slugShapeStatus(state.slug) !== null) return;
    let cancelled = false;
    lookupSlug(state.slug).then((available) => {
      if (!cancelled) applySlugAnswer(available);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSlugChange = (value: string) => {
    updateField("slug", value);
    updateField("slugAvailable", null);
    setSlugStatus("idle");

    if (slugCheckTimeout) {
      clearTimeout(slugCheckTimeout);
    }

    const timeout = setTimeout(() => {
      checkSlugAvailability(value);
    }, 500);

    setSlugCheckTimeout(timeout);
  };

  const suggestedSlug = generateSlug(state.businessName);

  return (
    <div className="space-y-4">
      <div>
        <Label htmlFor="businessName">Business Name</Label>
        <Input
          id="businessName"
          value={state.businessName}
          onChange={(e) => updateField("businessName", e.target.value)}
          placeholder="e.g. Mama Nkechi's WiFi Spot"
        />
      </div>

      <div>
        <Label htmlFor="slug">Portal Slug</Label>
        {/* The availability check lives in the field's trailing addon, so
            the answer appears where the typing is rather than as a line
            that pushes the rest of the step down each time it changes. */}
        <InputGroup>
          <InputGroupInput
            id="slug"
            value={state.slug}
            onChange={(e) => handleSlugChange(e.target.value)}
            placeholder="e.g. mama-nkechis-spot"
            aria-describedby="slug-status"
          />
          <InputGroupAddon align="inline-end">
            <span
              id="slug-status"
              role="status"
              aria-live="polite"
              className={cn(
                "flex items-center gap-1.5 text-sm",
                (slugStatus === "taken" || slugStatus === "invalid") &&
                  "text-destructive"
              )}
            >
              {slugStatus === "checking" && (
                <Loader2 className="size-4 animate-spin" />
              )}
              {slugStatus === "available" && (
                <CircleCheck className="size-4 text-black" />
              )}
              {slugStatus === "taken" && (
                <X className="size-4" />
              )}
              {slugStatus === "invalid" && (
                <>
                  <X className="size-4" />
                  <span className="sr-only">
                    Only lowercase letters, numbers and hyphens
                  </span>
                </>
              )}
            </span>
          </InputGroupAddon>
        </InputGroup>
        <p className="mt-1 text-sm text-muted-foreground">
          {slugStatus === "invalid"
            ? "Only lowercase letters, numbers and hyphens."
            : `Your portal: ${tenantUrl(state.slug || "your-slug")}`}
        </p>
        {suggestedSlug && !state.slug && (
          <Button
            variant="link"
            size="sm"
            className="h-auto px-0 text-foreground"
            onClick={() => handleSlugChange(suggestedSlug)}
          >
            Suggested: {suggestedSlug}
          </Button>
        )}
      </div>
    </div>
  );
}
