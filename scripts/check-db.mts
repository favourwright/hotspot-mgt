/**
 * Checks the Postgres schema against two things that would otherwise drift.
 *
 *   npm run db:check
 *
 * 1. Every Zod schema in types/schemas.ts that describes a stored row has a
 *    column for each of its fields in lib/db-schema.ts. Offline, no database.
 * 2. With `--target staging|production`: every table in `app` has
 *    row-level security on, and the Data API's roles (`anon`,
 *    `authenticated`) hold no privilege on anything in it
 *    (drizzle/0001_lock_down.sql says why).
 */
import { getTableColumns, type Table } from "drizzle-orm";
import type { ZodObject, ZodRawShape } from "zod";
import { targetFromArgs, pointAtTarget } from "./db-target.mjs";

const withDb = process.argv.includes("--target");
if (withDb) pointAtTarget(targetFromArgs());
const s = await import("../types/schemas");
const t = await import("../lib/db-schema");

const problems: string[] = [];

// The Zod schema, its table, and the fields that are deliberately not columns.
const pairs: [string, ZodObject<ZodRawShape>, Table, string[]][] = [
  ["User", s.UserSchema, t.users, []],
  ["Tenant", s.TenantSchema, t.tenants, []],
  ["Router", s.RouterSchema, t.routers, []],
  ["Location", s.LocationSchema, t.locations, []],
  ["Plan", s.PlanSchema, t.plans, []],
  ["Voucher", s.VoucherSchema, t.vouchers, []],
  ["Payment", s.PaymentSchema, t.payments, []],
  ["TenantCustomer", s.TenantCustomerSchema, t.customers, []],
  ["VoucherCredential", s.VoucherCredentialSchema, t.voucherCredentials, []],
  ["BillingPlan", s.BillingPlanSchema, t.billingPlans, []],
  ["Addon", s.AddonSchema, t.addons, []],
  ["AddonEntitlement", s.AddonEntitlementSchema, t.entitlements, []],
  ["FeeWaiver", s.FeeWaiverSchema, t.feeWaivers, []],
  ["Coupon", s.CouponSchema, t.coupons, []],
  ["PlatformConfig", s.PlatformConfigSchema, t.platformConfig, []],
  ["EmailSettings", s.EmailSettingsSchema, t.emailConfig, []],
];

for (const [name, zod, table, skip] of pairs) {
  const columns = new Set(Object.keys(getTableColumns(table)));
  for (const field of Object.keys(zod.shape)) {
    if (!columns.has(field) && !skip.includes(field)) problems.push(`${name}.${field} has no column`);
  }
}
console.log(`Zod to columns: ${pairs.length} schemas checked.`);

if (withDb) {
  const { db } = await import("../lib/db");
  const { sql } = await import("drizzle-orm");
  const noRls = await db().execute<{ tablename: string }>(
    sql`select tablename from pg_tables where schemaname = 'app' and not rowsecurity`,
  );
  for (const r of noRls) problems.push(`app.${r.tablename} has row-level security off`);
  const grants = await db().execute<{ grantee: string; table_name: string; privilege_type: string }>(
    sql`select grantee, table_name, privilege_type from information_schema.role_table_grants
        where table_schema = 'app' and grantee in ('anon', 'authenticated', 'PUBLIC')`,
  );
  for (const g of grants) problems.push(`${g.grantee} has ${g.privilege_type} on app.${g.table_name}`);
  const schemaGrants = await db().execute<{ role: string }>(
    sql`select r.rolname as role from pg_roles r
        where r.rolname in ('anon', 'authenticated') and has_schema_privilege(r.rolname, 'app', 'USAGE')`,
  );
  for (const g of schemaGrants) problems.push(`${g.role} can use schema app`);
  console.log(`Database: ${new URL(process.env.DATABASE_URL!).hostname.split(".")[0]}... checked.`);
} else {
  console.log("Database: skipped; pass --target staging or --target production to check it.");
}

if (problems.length) {
  console.error(`\n${problems.length} problem(s):\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log("OK");
process.exit(0);
