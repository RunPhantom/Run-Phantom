import { playScenarios } from "./helpers/scenarios";

playScenarios("batch-control", {
  late: "a second refund that arrives a second after the reply is graded with the first",
  fixed: "a fixed wait is used in full and sees steps and claims that come long after a finished trace",
  problems: "a case without a usable run says why and keeps its position in every report",
  explained: "the batch names the pass and the case that explain its verdict",
  exporter: "an exporter that sends in batches is given time to finish an incomplete trace",
  grown: "a trace that grows after it was graded is marked, counts as unknown and cannot be saved as an experiment",
  unsettled: "a trace that changes after it was graded leaves no pass in the experiment, its report, a comparison or the history",
  remembered: "a changed trace is not forgotten when the database is busy, the daemon restarts or a clear fails",
  claims: "a call that two runs ever claimed stays unknown, also when one of them disappears",
  rerun: "a rerun runs exactly the cases that did not pass, and never decides the release gate",
  mustPass: "four of five passes, except for a must-pass case, and every pass decides together",
  restart: "a closed or crashed daemon ends a batch without sending anything again",
  stop: "one batch runs at a time and a stop, a delete or a clear leaves nothing half done",
  limits: "one slow call loses only its own case, and every refusal comes before the agent acts",
  judged: "one judge limit covers every pass of a batch, and is counted once",
  full: "a profile at every limit still runs 50 cases five times",
});
