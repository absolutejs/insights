import { afterEach, expect, test } from "bun:test";
import {
  clearInsightsHealthLog,
  insightsHealthEvents,
  recordInsightsFailure,
} from "../src/healthLog";

afterEach(() => clearInsightsHealthLog());

test("an unparseable response is classified invalid", () => {
  recordInsightsFailure(
    "store",
    "api",
    new Error("invalid JSON response from server"),
  );
  expect(insightsHealthEvents("store").at(-1)?.kind).toBe("invalid");
});
