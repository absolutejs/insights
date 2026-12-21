/**
 * `@absolutejs/insights/health` — health checks for `@absolutejs/health`.
 *
 *   const insights = createInsights({ db });
 *   const checker = createHealthChecker({
 *     checks: createInsightsHealthChecks({ insights, staleAfterMs: 6 * HOUR }),
 *   });
 *
 * Every insights call is recorded (an event name or actor id the caller got
 * wrong doesn't count). With `insights`, a second check reads when anyone
 * was last active, so tracking that stopped reaching the store is seen even
 * when nothing fails. Messages carry method names and counts, never an
 * actor, label or event.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  insightsCounts,
  insightsHealthEvents,
  type InsightsFailureKind,
  type InsightsHealthEvent,
  type InsightsHealthSeries,
} from "./healthLog";
import type { Insights } from "./insights";

export { clearInsightsHealthLog, type InsightsHealthEvent } from "./healthLog";

export type InsightsHealthCheckName = "insights_store" | "insights_activity";

export type InsightsHealthOptions = {
  /** The insights instance, to check that activity keeps arriving. */
  insights?: Pick<Insights, "lastActivityAt">;
  /** How long with no one active before activity counts as stopped.
   *  Default 24 h. */
  staleAfterMs?: number;
  /** Whether activity should be arriving now. Default: always. */
  expected?: () => boolean | Promise<boolean>;
  /** Suggested status page heading, for checks you make public. */
  group?: string;
  /** The window failures are counted over. Default 15 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3. */
  failAfter?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly InsightsHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<
    Record<InsightsHealthCheckName, Partial<HealthDescription>>
  >;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/insights";
const HOUR = 60 * 60_000;
const MINUTE = 60_000;
const DEFAULT_WINDOW_MS = 15 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_FAIL_AFTER = 3;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;

/* Refused credentials or missing tables stop everything until fixed. */
const LASTING: readonly InsightsHealthEvent["kind"][] = [
  "credentials",
  "schema",
];
const REASONS: Partial<Record<InsightsFailureKind, string>> = {
  invalid: ": it returns values it can't use",
  busy: ": it is rate limiting or out of capacity",
  conflict: ": writes keep colliding",
  credentials: ": it refuses the app's credentials",
  down: ": it can't be reached",
  full: ": it is out of space",
  permission: ": it refuses the app's role",
  readonly: ": it only accepts reads",
  rejected: ": it refuses the request",
  schema: ": its tables are missing or out of date",
  timeout: ": it doesn't answer in time",
};

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly InsightsHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;
const times = (count: number) => plural(count, "time", "times");

const reason = (events: readonly InsightsHealthEvent[]) => {
  const [first] = events;
  return first &&
    first.kind !== "success" &&
    events.every((event) => event.kind === first.kind)
    ? (REASONS[first.kind] ?? "")
    : "";
};

export const createInsightsHealthChecks = (
  options: InsightsHealthOptions = {},
): HealthCheckDefinition[] => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);
  const inWindow = `in the last ${Math.round(windowMs / MINUTE)} min`;

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: InsightsHealthCheckName,
    description: Omit<HealthDescription, "impact"> &
      Partial<Pick<HealthDescription, "impact">>,
    check: () => CheckResult | Promise<CheckResult>,
  ) => {
    if (excluded.has(name)) return;
    const audience =
      options.describe?.[name]?.audience ?? description.audience ?? "team";
    checks.push({
      check: async () => graced(await check()),
      describe: {
        impact: "degraded",
        ...(options.group && audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        audience,
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  /* Each part is judged by itself, so one that always fails can't hide behind
   * the others. */
  const judge = (
    series: InsightsHealthSeries,
    words: { failed: string; working: string },
    settings: { quiet?: InsightsFailureKind; share?: number } = {},
  ) => {
    const since = now() - windowMs;
    const tolerated = settings.share ?? 0;
    const events = insightsHealthEvents(series).filter(
      (event) => event.at >= since,
    );
    const byPart = Map.groupBy(events, (event) => event.key);
    const parts = [...byPart].map(([key, own]) => {
      const counts = insightsCounts(series, key, since);
      return {
        counts,
        failures: own.filter((event) => !event.ok),
        key,
        row: failuresInRow(own),
        share: counts.failed / Math.max(1, counts.failed + counts.ok),
      };
    });
    const worst = parts.toSorted((a, b) => b.row.length - a.row.length);
    const observed = {
      failing: parts
        .filter((part) => part.failures.length > 0)
        .map((part) => part.key),
      failures: parts.reduce((sum, part) => sum + part.counts.failed, 0),
      failuresInRow: worst[0]?.row.length ?? 0,
      successes: parts.reduce((sum, part) => sum + part.counts.ok, 0),
      windowMs,
    };
    const stays = worst.find(({ row }) => {
      const last = row.at(-1);
      return last !== undefined && LASTING.includes(last.kind);
    });
    if (stays)
      return verdict(
        "fail",
        `${words.failed}${reason(stays.row.slice(-1))}`,
        observed,
      );
    const [longest] = worst;
    if (longest && longest.row.length >= failAfter)
      return verdict(
        "fail",
        `${words.failed} ${times(longest.row.length)} in a row${reason(longest.row)}`,
        observed,
      );
    const message = (part: (typeof parts)[number]) =>
      `${words.failed} ${times(part.counts.failed)} ${inWindow}${reason(part.failures)}`;
    const broken = parts.find(
      ({ counts, share }) =>
        counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE && share >= BROKEN_SHARE,
    );
    if (broken) return verdict("fail", message(broken), observed);
    // A quiet kind only counts in a row or as a broken share: anyone can
    // send one forged request.
    const some = parts.find(
      ({ failures, share }) =>
        failures.some((event) => event.kind !== settings.quiet) &&
        share >= tolerated,
    );
    if (some) return verdict("warn", message(some), observed);
    return verdict("pass", words.working, observed);
  };

  const part = (
    name: InsightsHealthCheckName,
    series: InsightsHealthSeries,
    description: Omit<HealthDescription, "impact"> &
      Partial<Pick<HealthDescription, "impact">>,
    words: { failed: string; working: string },
    settings?: { quiet?: InsightsFailureKind },
  ) =>
    add(name, { impact: "partial_outage", ...description }, () =>
      judge(series, words, settings),
    );

  part(
    "insights_store",
    "store",
    {
      summary:
        "Insights can't write or read its tables, so activity, events and reports fail. Missing tables fail at once.",
      title: "Insights store",
    },
    {
      failed: "The insights store failed",
      working: "The insights store answers",
    },
  );

  const insights = options.insights;
  if (insights) {
    const staleAfterMs = options.staleAfterMs ?? 24 * HOUR;
    const hours = (ms: number) =>
      ms >= HOUR
        ? `${Math.round(ms / HOUR)} h`
        : `${Math.max(1, Math.round(ms / 60_000))} min`;
    add(
      "insights_activity",
      {
        impact: "degraded",
        summary: `No one has been recorded active for ${hours(staleAfterMs)}: markActive and track stopped being called or reaching the store.`,
        title: "Insights activity",
      },
      async () => {
        let last: number | null;
        let expected: boolean;
        try {
          [last, expected] = await Promise.all([
            insights.lastActivityAt(),
            options.expected?.() ?? true,
          ]);
        } catch {
          return verdict(
            "warn",
            "When anyone was last active couldn't be read",
          );
        }
        const observed = { lastActivityAt: last, staleAfterMs };
        if (last === null)
          return verdict("pass", "No activity recorded yet", observed);
        const quiet = now() - last;
        if (expected && quiet >= staleAfterMs)
          return verdict(
            "fail",
            `No one has been recorded active for ${hours(quiet)}`,
            observed,
          );
        return verdict("pass", "Activity is being recorded", observed);
      },
    );
  }

  return checks;
};
