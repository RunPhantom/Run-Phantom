import { playScenarios } from "./helpers/scenarios";

playScenarios("command-control", {
  cost: "the cost limit stops the next run",
  costOfPasses: "the cost limit holds across passes",
  costInPass: "what is known stays known when the cost limit ends a pass",
  costSum: "costs are added as decimals",
  prices: "a list price fills in a cost that the trace does not report",
  unpriced: "a model call without a price never passes the limit",
  unproven: "a run without a trace or with an unknown model never passes the limit",
  passes: "every pass counts, and the gate decides",
  baseline: "a regression against an earlier experiment blocks",
  chosen: "chosen cases never decide a release, and a case without an input is never forgotten",
  code: "every run records its code, and a comparison names the changed files",
  edited: "an edit while the command runs leaves no decision",
  proved: "a fix is proved with the same command, consent and checks as the failed run",
  provedLater: "a fix is judged by the checks that failed, and only by runs of that command",
  provedUntil: "steps that arrive later take the proof back",
  unprovable: "a run that proves nothing never proves a fix",
  unprovableRest: "a run without proof, the cost limit or an edit stops the rest",
  judged: "a model judge needs its own permission, and one limit covers every run",
  slow: "a slow reader gets the whole report",
}, { windows: true });
