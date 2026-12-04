import { parseRow } from "@/lib/db-rows";
import { readPlanRow } from "@/lib/fleet-rows";
import { PlanSchema, type Plan } from "@/types/schemas";
import { notFound, publicApi } from "@/lib/public-api";
import { publicPlan } from "@/lib/public-api-serializers";
import { PublicPlanSchema } from "@/lib/api-schemas";

export const GET = publicApi(
  { scope: "plans:read", summary: "Get a plan", response: PublicPlanSchema },
  async ({ tenantId }, { id }: { id: string }) => {
    const row = await readPlanRow(tenantId, id);
    const plan = row ? (parseRow(PlanSchema, "plans", row) as Plan) : null;
    if (!plan) notFound("plan");
    return { data: publicPlan(plan), reads: 1 };
  }
);
