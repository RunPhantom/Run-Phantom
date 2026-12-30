import type { CaseResult, Experiment, MissingReason, Review } from "../../../../src/evaluations/protocol";
import { checkSentence, explainCheck, STATUS_WORDS } from "./check-text";

const COLUMNS = ["Case", "Tags", "Result", "Not passed", "Input", "Expected answer", "Response", "Response status", "Time (ms)", "Tokens", "Cost (USD)", "Cost source", "Human review", "Review note", "Run", "Case ID", "Run ID"] as const;
type Cell = string | number | null | undefined;

/** What a spreadsheet may take for the start of a formula, also behind white space and characters that nobody sees. */
const FORMULA = /^[\s\p{Cc}\p{Cf}]*[=+\-@＝＋－＠]/u;
/** An agent or its user wrote this text. The apostrophe keeps a spreadsheet from running it, and the quotes from splitting it at a semicolon. */
const cell = (value: Cell): string => typeof value === "number" ? String(value) : value ? `"${(FORMULA.test(value) ? `'${value}` : value).replaceAll('"', '""')}"` : "";

const MISSING: Readonly<Record<MissingReason, string>> = { newCase: "This case was added later and has no run yet.", noRun: "No run was given for this case.", notSelected: "This case was left out." };
const responseStatus = ({ output }: CaseResult["snapshot"]): string =>
  output.value === null ? "Unavailable" : !output.complete || output.doubt ? "Maybe not complete" : output.value.trim() ? "Complete" : "Empty";

/** One row for each case and run. `runs` holds every pass of a batch, or the one experiment. A run that was never reviewed has no entry in `reviews`. */
export function resultsCsv(runs: readonly Experiment[], reviews: ReadonlyMap<string, readonly Review[]>): string {
  const rows = [...runs].sort((a, b) => (a.batch?.pass ?? 1) - (b.batch?.pass ?? 1)).flatMap((run): Cell[][] => {
    const number = run.batch?.pass ?? 1, latest = new Map<string, Review>();
    for (const review of reviews.get(run.id) ?? []) if (review.createdAt >= (latest.get(review.caseId)?.createdAt ?? 0)) latest.set(review.caseId, review);
    return [
      ...run.results.map(({ caseId, caseName, runId, status, checks, snapshot, case: item }): Cell[] => {
        const problems = checks.flatMap((check, index) => {
          if (check.status === "pass") return [];
          const rule = item.rules[index], notes = check.requirements?.flatMap(({ met, note }) => met !== "yes" && note ? [note] : []) ?? [];
          return [[rule ? `${checkSentence(rule)}: ${explainCheck(rule, check)}` : check.reason, ...notes].join(" ")];
        });
        const { durationMs, totalTokens, costUsd, costEstimated } = snapshot.metrics, review = latest.get(caseId);
        return [caseName, item.tags.join(", "), STATUS_WORDS[status], problems.join("\n"), item.input ?? snapshot.input, item.expectedAnswer, snapshot.output.value, responseStatus(snapshot), durationMs, totalTokens, costUsd, costUsd === null ? "" : costEstimated ? "List prices" : "Reported",
          review && (review.rating === "pass" ? "Pass" : "Fail"), review?.note, number, caseId, runId];
      }),
      ...(run.partial?.missing ?? []).map(({ caseId, caseName, reason, detail }): Cell[] => [caseName, "", STATUS_WORDS.inconclusive, detail ?? MISSING[reason], "", "", "", "", null, null, null, "", "", "", number, caseId, ""]),
    ];
  });
  // Excel reads UTF-8 only with this mark in front.
  return `\uFEFF${[COLUMNS, ...rows].map(row => row.map(cell).join(",")).join("\r\n")}\r\n`;
}
