import type { CheckSource, FixLoopOverview } from "../../../../src/evaluations/fix-loop-protocol";

/** One failed result. The same run can fail several cases, and an answer about one says nothing about the others. */
export interface FailedCase { experimentId: string; caseId: string }
type Answer = FixLoopOverview["checks"][number];
const answers = ({ source }: Answer, { experimentId, caseId }: FailedCase) => source.kind === "experiment" && source.experimentId === experimentId && source.caseId === caseId;

/** The newest result of each failed case that no finished check has shown to be fixed. */
export function casesLeft({ sources, checks }: FixLoopOverview): Array<Extract<CheckSource, { kind: "experiment" }>> {
  const seen = new Set<string>();
  return sources.flatMap(source => {
    if (source.kind !== "experiment" || seen.has(source.caseId)) return [];
    seen.add(source.caseId);
    return checks.find(check => answers(check, source))?.result.verdict === "fixed" ? [] : [source];
  });
}
/** What to show for this case, or for the run as a whole. A run is not fixed while one of its failed cases is open. */
export function answerFor(overview: FixLoopOverview, failedCase?: FailedCase): Answer | undefined {
  const newest = overview.checks[0];
  // Only one check runs at a time, and nobody should start to wait for a second one.
  if (failedCase) return newest?.status === "running" ? newest : overview.checks.find(check => answers(check, failedCase));
  return newest && newest.status !== "running" && newest.result.verdict === "fixed" && casesLeft(overview).length ? undefined : newest;
}
