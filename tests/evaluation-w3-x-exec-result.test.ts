import { playScenarios } from "./helpers/scenarios";

playScenarios("command-control", {
  cost: "the cost limit stops the next run, also in a later pass",
  prices: "a list price fills in a cost that the trace does not report",
  unpriced: "a model call without a price never passes the limit",
  unproven: "a run without a trace or with an unknown model never passes the limit",
  passes: "every pass counts, and the gate decides",
  baseline: "a regression against an earlier experiment blocks",
  chosen: "chosen cases never decide a release, and a case without an input is never forgotten",
  code: "every run records its code, a comparison names the changed files, and an edit in between leaves no decision",
  judged: "a model judge needs its own permission, and one limit covers every run",
  slow: "a slow reader gets the whole report",
}, { windows: true });
