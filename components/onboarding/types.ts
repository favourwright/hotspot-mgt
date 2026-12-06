import type { OnboardingFormData } from "@/stores/onboarding-store"
// Trimmed, public-safe shape returned by GET /api/onboarding/plans -
// mirrors the subset of BillingPlan exposed there (no internal timestamps).
export interface OnboardingPlan {
  id: string
  name: string
  description: string
  billingModel: "flat" | "usage" | "hybrid" | "free" | "custom"
  monthlyFee: number
  platformFeePercent: number
  transactionFeeFlat: number
  billingInterval: "monthly" | "yearly"
  trialDays: number
  limits: {
    maxLocations: number | null
    maxRouters: number | null
    maxCustomers: number | null
  }
  features: {
    customBranding: boolean
    prioritySupport: boolean
  }
  includedAddons?: string[]
  featureList: string[]
  badge: string | null
  sortOrder: number
  // Only meaningful when billingModel is "custom" - see BillingPlanSchema.
  contactUrl: string | null
  overflowFeePercent?: number | null
  /** The card's overflow line, set by the server only while overflow is offered (lib/overflow.ts). */
  overflowLine?: string | null
  /** The payment fee per sale, on a plan whose tenants bear it (lib/processing-fees.ts). */
  paymentFeeLine?: string | null
}

/** The wizard's shared store slice, threaded through every step. */
export interface StepProps {
  state: OnboardingFormData
  updateField: (field: string, value: unknown) => void
  setError: (error: string | null) => void
}
