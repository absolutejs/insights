// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  { from: "@absolutejs/insights", name: "createInsights" },
  { from: "@absolutejs/insights/browser", name: "createBrowserTracker" },
  { from: "@absolutejs/insights/health", name: "createInsightsHealthChecks" },
];
function inspect(input, { absent, unknown }) {
  function insights({ api, methods, get, prod, call, warnings }) {
    if (api === "createInsights") methods("db", "select", "insert");
    if (api === "createBrowserTracker") {
      if (get("storage") !== absent && get("storage") !== null)
        methods("storage", "getItem", "removeItem", "setItem");
      if (prod && call.returnLiteral?.("enabled") === true)
        warnings.add(
          "Check tracking consent before queueing and sending events",
        );
    }
    if (api === "createInsightsHealthChecks" && get("insights") !== absent)
      methods("insights", "lastActivityAt");
  }
  insights(input);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "insights diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};
