import { playScenarios } from "./helpers/scenarios";

playScenarios("command-control", {
  missing: "a case without a trace is never a pass, although the command ended without an error",
  unnamed: "an agent may name its own runs, and a trace that nobody can assign is explained",
  mixed: "a trace that two cases share counts for neither",
  earlier: "a trace of an earlier run, of another input or in two parts never counts for this run",
  late: "a trace that arrives after the command ended is waited for",
  patient: "a wait that somebody asked for is used in full, so a later step still counts",
  after: "a step that arrives after the grading leaves no decision",
  resent: "a step that is sent again with another answer takes the result back",
  kept: "the dataset stays while a command runs, and no claim on a trace is forgotten",
  cleared: "a cleared workspace ends the command without a result",
}, { windows: true });
