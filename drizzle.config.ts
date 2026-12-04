import { defineConfig } from "drizzle-kit";

// Used only to generate SQL migrations from lib/db-schema.ts:
//   npm run db:generate
// Applied with `npm run db:migrate`. Everything lives in the `app` schema,
// which Supabase's Data API does not expose.
export default defineConfig({
  dialect: "postgresql",
  schema: "./lib/db-schema.ts",
  out: "./drizzle",
  schemaFilter: ["app"],
  casing: "snake_case",
  dbCredentials: { url: process.env.DATABASE_URL ?? "" },
});
