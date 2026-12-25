import { playScenarios } from "./helpers/scenarios";

playScenarios("eval-play-control", {
  refusals: "wrong arguments, broken files and missing consent end with 2, and nothing is sent or saved",
  plays: "a file and a saved name are played, a changed file needs consent, and a failure names its turn and page",
  repeats: "several conversations are played several times, and every report shows one verdict without messages",
  unknown: "a missing trace and a late step are never a pass, and an older file still works",
  stopped: "Ctrl+C, a stop in the app and a busy daemon give no result",
});
