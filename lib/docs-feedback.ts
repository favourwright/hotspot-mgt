/**
 * "Was this helpful?" on /developers, counted per section.
 *
 * One row per section with two counters, incremented in place, never a row
 * per click: the answers carry nothing but yes or no, and a public endpoint
 * that wrote a row per press would be a way to fill the database. Only ids
 * of sections that exist are accepted, so nobody can create rows with names
 * of their choosing.
 */

import { desc, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { docsFeedback } from "@/lib/db-schema";
import { docsView } from "@/lib/docs-view";

let known: Map<string, { title: string; group: string; href: string }> | null = null;

/** The docs' own section ids; built once per process from the code. */
export function docsSectionIds(): Map<string, { title: string; group: string; href: string }> {
  known ??= new Map(docsView().sections.map((s) => [s.id, { title: s.title, group: s.group, href: s.href }]));
  return known;
}

export async function recordDocsFeedback(sectionId: string, helpful: boolean): Promise<boolean> {
  const section = docsSectionIds().get(sectionId);
  if (!section) return false;
  const now = new Date();
  await db()
    .insert(docsFeedback)
    .values({
      id: sectionId,
      title: section.title,
      group: section.group,
      yes: helpful ? 1 : 0,
      no: helpful ? 0 : 1,
      lastYesAt: helpful ? now : null,
      lastNoAt: helpful ? null : now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: docsFeedback.id,
      set: {
        title: section.title,
        group: section.group,
        ...(helpful
          ? { yes: sql`${docsFeedback.yes} + 1`, lastYesAt: now }
          : { no: sql`${docsFeedback.no} + 1`, lastNoAt: now }),
        updatedAt: now,
      },
    });
  return true;
}

export interface DocsFeedbackRow {
  id: string;
  title: string;
  group: string;
  yes: number;
  no: number;
  updatedAt: string | null;
}

export async function listDocsFeedback(): Promise<DocsFeedbackRow[]> {
  // Most "no" first, then most answered: the sections that need work.
  const rows = await db()
    .select()
    .from(docsFeedback)
    .orderBy(desc(docsFeedback.no), desc(sql`${docsFeedback.yes} + ${docsFeedback.no}`))
    .limit(500);
  return rows.map((x) => ({
    id: x.id,
    title: x.title,
    group: x.group,
    yes: x.yes,
    no: x.no,
    updatedAt: x.updatedAt.toISOString(),
  }));
}
