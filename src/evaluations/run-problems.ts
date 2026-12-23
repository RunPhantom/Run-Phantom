import type { ExecutionCase } from "./execution-protocol";

const KNOWN: Readonly<Record<string, string>> = {
  "Endpoint did not complete successfully": "The agent did not complete the call.",
  "No reply within the time allowed for one call; external side effects may have occurred": "The agent did not reply within the time for one call.",
  "Frozen input is missing or withheld": "The saved input is missing or withheld, so nothing was sent.",
  "No captured trace carries this attempt's replayRunId in runphantom.replay.run_id or runphantom.event.id": "The agent replied, but no trace with the ID of this call arrived.",
  "This attempt's replayRunId appears in more than one captured trace": "More than one trace claims this call.",
  "One captured run is attributed to multiple planned attempts": "One trace claims the calls of several cases.",
};
/** Why a case has no run to grade, for a person who did not read the execution record. */
export function runProblem({ attempts, grading }: Pick<ExecutionCase, "attempts" | "grading">): string {
  const reason = attempts.some(attempt => attempt.status === "transport_success") ? grading.reason : attempts.at(-1)?.reason ?? grading.reason;
  return KNOWN[reason] ?? `${reason.replace(/\.$/, "")}.`;
}
