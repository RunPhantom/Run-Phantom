import { playScenarios } from "./helpers/scenarios";

playScenarios("eval-cli-control", {
  codes: "the command returns 0, 1 and 2 for a pass, a block and no decision, and sends nothing before consent",
  gate: "runs per case, must-pass tags and every report format show one verdict from all passes",
  baseline: "a baseline agent, an earlier experiment and a missing baseline are compared or refused",
  olderChecks: "a baseline that older checks graded is refused before the agent runs",
  repository: "the baseline file gives the same decisions on a new machine, and one that does not fit sends nothing",
  sync: "a file that drops a case names it, and changes nothing until someone accepts that",
  races: "another revision or Ctrl+C at the worst moment changes neither what is graded nor who is called",
  stopped: "late steps and Ctrl+C end without a decision",
});
