/**
 * The addon catalog: a fixed list of keys, with superadmin-editable pricing.
 *
 * Deliberately not full CRUD, unlike lib/billing-plans.ts, and the asymmetry
 * is the point. A billing plan is pure configuration: its price, limits and
 * name are the whole of it, so creating one from the UI produces something
 * that works. An addon is different. It only does anything because a route
 * handler calls `requireAddon(tenantId, "<key>")`, and that is a line of
 * code. An addon created under a key no gate references would be listed,
 * sellable and chargeable while enforcing nothing anywhere.
 *
 * This platform has two flags in exactly that state (`customBranding`,
 * `prioritySupport`): editable in the billing-plan dialog, checked in zero
 * places. A third, `apiAccess`, was replaced by the `api-access` addon. Allowing arbitrary addon
 * creation would be a machine for producing more of them.
 *
 * So lib/addon-catalog.ts owns which addons exist, and this owns everything
 * about them a superadmin should be able to change without a deploy: name,
 * copy, pricing model, price, billing interval, whether it is currently
 * sellable. Adding a genuinely new addon means adding a key there and a gate
 * where it matters, which was always going to be a deploy.
 */

import { db } from "@/lib/db";
import { addons } from "@/lib/db-schema";
import { ADDON_CATALOG, ADDON_KEYS, AddonKey } from "@/lib/addon-catalog";
import { Addon, UpdateAddonInput } from "@/types/schemas";
import { invalidateAddon } from "@/lib/entitlements";

/**
 * Every addon the code knows about, merged with whatever the database says.
 *
 * Driven from ADDON_KEYS rather than from the table, so an addon that
 * has never been configured still appears as an unsellable draft instead of
 * silently vanishing from the superadmin page while its gate stays live in
 * the code, blocking every tenant with no visible explanation.
 */
export async function getAllAddons(options?: {
  sellableOnly?: boolean;
}): Promise<Addon[]> {
  const rows = await db().select().from(addons);
  const stored = new Map(rows.map((r) => [r.key, r]));

  return ADDON_KEYS.map((key) => {
    const data = stored.get(key);
    const entry = ADDON_CATALOG[key];

    return {
      key,
      name: data?.name ?? entry.name,
      description: data?.description ?? entry.description,
      // An unconfigured addon is a subscription nobody can buy, never free.
      // Defaulting to free would hand out whatever it gates for nothing.
      pricingModel: (data?.pricingModel as Addon["pricingModel"] | undefined) ?? "subscription",
      amount: data?.amount ?? 0,
      billingInterval: (data?.billingInterval as Addon["billingInterval"] | undefined) ?? "monthly",
      active: data?.active ?? false,
      sortOrder: data?.sortOrder ?? 0,
      createdAt: data?.createdAt ?? new Date(),
      updatedAt: data?.updatedAt ?? new Date(),
    } satisfies Addon;
  })
    .filter((addon) => (options?.sellableOnly ? addon.active : true))
    .sort((a, b) => a.sortOrder - b.sortOrder || a.key.localeCompare(b.key));
}

export async function getAddonByKey(key: AddonKey): Promise<Addon | null> {
  return (await getAllAddons()).find((addon) => addon.key === key) ?? null;
}

/**
 * Save pricing for one addon, creating its row on first save.
 *
 * An upsert, because the row may not exist yet: the key comes from the code,
 * so the first time a superadmin prices an addon is also the first time it is
 * written. `createdAt` is set by the insert only.
 */
export async function upsertAddon(
  key: AddonKey,
  input: UpdateAddonInput
): Promise<void> {
  const values = {
    name: input.name,
    description: input.description,
    pricingModel: input.pricingModel,
    amount: input.pricingModel === "free" ? 0 : input.amount,
    billingInterval: input.billingInterval,
    active: input.active,
    sortOrder: input.sortOrder,
    updatedAt: new Date(),
  };
  await db()
    .insert(addons)
    .values({ key, ...values })
    .onConflictDoUpdate({ target: addons.key, set: values });

  // Pricing is what every gate reads, so the next check must see the new
  // price rather than the cached one - including the superadmin's own page.
  invalidateAddon(key);
}

