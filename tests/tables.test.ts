/**
 * The exported tables are drizzle pg tables of the drizzle-orm release the
 * package is built against: `bun run typecheck` checks these assignments, so
 * a table type built on an older drizzle (one whose table config lacks a
 * field the current PgTable requires) fails the gate here.
 */
import { describe, expect, test } from "bun:test";
import { getTableName } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import {
  insightActors,
  insightDailyActives,
  insightEvents,
  insightsDrizzleSchema,
} from "../src/index";

describe("exported tables", () => {
  test("are assignable to PgTable", () => {
    const tables: PgTable[] = [
      insightActors,
      insightDailyActives,
      insightEvents,
      ...Object.values(insightsDrizzleSchema),
    ];

    expect(tables.map((table) => getTableName(table))).toEqual([
      "insight_actors",
      "insight_daily_actives",
      "insight_events",
      "insight_actors",
      "insight_daily_actives",
      "insight_events",
    ]);
  });
});
