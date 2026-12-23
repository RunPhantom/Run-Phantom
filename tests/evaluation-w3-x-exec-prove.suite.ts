import { playScenarios } from "./helpers/scenarios";

playScenarios("command-control", {
  proved: "a proof asks for the same consent as the failed run and starts nothing without it",
  provedFix: "a fix is proved with the same command and checks as the failed run",
  provedAlone: "a proof decides no release, also in a dataset of one case",
  provedLater: "a fix is judged by the checks that failed, and only by runs of that command",
  provedUntil: "steps that arrive later take the proof back",
  unprovable: "a run without one good trace never proves a fix",
  unprovableEnd: "a run without a reply or an end never proves a fix",
  unprovableRest: "a run without proof stops the rest",
  unprovableCost: "the cost limit or an edit leaves no proof",
  judgedProof: "a proof asks a model judge only with a permission of its own, and stops without an answer",
}, { windows: true });
