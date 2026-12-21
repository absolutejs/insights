import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";
import { createInsights, InsightsInputError } from "../src/index";
import {
  clearInsightsHealthLog,
  createInsightsHealthChecks,
  type InsightsHealthCheckName,
  type InsightsHealthOptions,
} from "../src/health";

const SCHEMA = `
  CREATE TABLE insight_events (
    actor_id varchar(128) NOT NULL, at timestamptz NOT NULL DEFAULT now(),
    event_id varchar(64) UNIQUE,
    id bigserial PRIMARY KEY, name varchar(80) NOT NULL, path varchar(512),
    properties jsonb NOT NULL DEFAULT '{}', session_id varchar(64),
    source varchar(16) NOT NULL DEFAULT 'server', surface varchar(40)
  );
  CREATE TABLE insight_actors (
    actor_id varchar(128) PRIMARY KEY, event_count integer NOT NULL DEFAULT 0,
    first_seen_at timestamptz NOT NULL, label varchar(320),
    last_seen_at timestamptz NOT NULL, signed_up_at timestamptz
  );
  CREATE TABLE insight_daily_actives (
    actor_id varchar(128) NOT NULL, day date NOT NULL,
    PRIMARY KEY (day, actor_id)
  );
`;
const HOUR = 60 * 60_000;
const NOW = Date.UTC(2026, 10, 18, 12);

let client: PGlite;
beforeEach(async () => {
  clearInsightsHealthLog();
  client = new PGlite();
  await client.exec(SCHEMA);
});
afterEach(async () => {
  clearInsightsHealthLog();
  await client.close();
});

const run = async (
  name: InsightsHealthCheckName,
  options: InsightsHealthOptions = {},
) => {
  const check = createInsightsHealthChecks({ graceMs: 0, ...options }).find(
    (entry) => entry.name === name,
  );
  if (!check) throw new Error(`no check ${name}`);
  return check.check();
};

describe("insights health", () => {
  test("names its checks; activity only with an insights instance", () => {
    expect(createInsightsHealthChecks().map((check) => check.name)).toEqual([
      "insights_store",
    ]);
    const insights = createInsights({ db: drizzle({ client }) });
    expect(
      createInsightsHealthChecks({ insights }).map((check) => check.name),
    ).toEqual(["insights_store", "insights_activity"]);
  });

  test("records calls; input the caller got wrong doesn't count", async () => {
    const insights = createInsights({
      db: drizzle({ client }),
      now: () => NOW,
    });
    await insights.track({ actorId: "a", name: "deal.created" });
    for (let attempt = 0; attempt < 3; attempt += 1)
      await expect(
        insights.track({ actorId: "a", name: "Not Dotted" }),
      ).rejects.toBeInstanceOf(InsightsInputError);
    expect(await run("insights_store")).toMatchObject({ status: "pass" });
  });

  test("an event id already recorded is skipped, rollups included", async () => {
    const insights = createInsights({
      db: drizzle({ client }),
      now: () => NOW,
    });
    const batch = [
      { actorId: "a", eventId: "e1", name: "deal.created" },
      { actorId: "a", eventId: "e2", name: "deal.created" },
    ];
    expect(await insights.track(batch)).toBe(2);
    expect(await insights.track(batch)).toBe(0);
    const found = await insights.person("a");
    expect(found?.person.eventCount).toBe(2);
    expect(found?.events).toHaveLength(2);
  });

  test("missing tables fail the store at once", async () => {
    await client.exec("DROP TABLE insight_events");
    const insights = createInsights({
      db: drizzle({ client }),
      now: () => NOW,
    });
    await expect(
      insights.track({ actorId: "a", name: "deal.created" }),
    ).rejects.toThrow();
    expect(await run("insights_store")).toMatchObject({
      message: expect.stringContaining("its tables are missing"),
      status: "fail",
    });
  });

  test("a failed markActive is retried the same day", async () => {
    await client.exec("DROP TABLE insight_daily_actives");
    const insights = createInsights({
      db: drizzle({ client }),
      now: () => NOW,
    });
    await expect(insights.markActive("a")).rejects.toThrow();
    await client.exec(
      "CREATE TABLE insight_daily_actives (actor_id varchar(128) NOT NULL, day date NOT NULL, PRIMARY KEY (day, actor_id))",
    );
    expect(await insights.markActive("a")).toBe(true);
    const [today] = await insights.activeSeries({ days: 1 });
    expect(today?.dau).toBe(1);
  });

  test("activity fails once no one has been active for staleAfterMs", async () => {
    let clock = NOW;
    const insights = createInsights({
      db: drizzle({ client }),
      now: () => clock,
    });
    const options = { insights, now: () => clock, staleAfterMs: 6 * HOUR };
    expect(await run("insights_activity", options)).toMatchObject({
      message: "No activity recorded yet",
      status: "pass",
    });
    await insights.markActive("a");
    expect(await insights.lastActivityAt()).toBe(NOW);
    expect(await run("insights_activity", options)).toMatchObject({
      status: "pass",
    });
    clock = NOW + 8 * HOUR;
    expect(await run("insights_activity", options)).toMatchObject({
      message: "No one has been recorded active for 8 h",
      status: "fail",
    });
    expect(
      await run("insights_activity", { ...options, expected: () => false }),
    ).toMatchObject({ status: "pass" });
  });
});
