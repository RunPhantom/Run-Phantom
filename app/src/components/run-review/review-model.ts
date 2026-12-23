import type { ReviewedArea, ReviewFinding, RunReview } from "../../api/run-review";

export const AREA_LABEL: Record<ReviewedArea["area"], string> = {
  ending: "How the run ended", tools: "Tool calls", repeats: "Repeated calls", reply: "The reply", claims: "Reply compared with results", instructions: "Instructions and meaning",
};
export const plural = (count: number, one: string, many = `${one}s`): string => `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;

export const problemsOf = (review: RunReview): ReviewFinding[] => [...review.findings, ...review.ai?.findings ?? []].filter(finding => finding.level === "problem");
export const notesOf = (review: RunReview): ReviewFinding[] => review.findings.filter(finding => finding.level === "note");
export const uncheckedOf = (review: RunReview): ReviewedArea[] => review.areas.filter(area => area.state === "notChecked");
/** Steps arrived after the model read the run. */
export const isStale = (review: RunReview): boolean => review.ai !== null && review.ai.runUpdatedAt !== review.updatedAt;

export type Outcome = "problems" | "noneFound" | "running";
export const outcomeOf = (review: RunReview): Outcome => !review.finished ? "running" : problemsOf(review).length ? "problems" : "noneFound";

/** Finding nothing says only that nothing was found, so the sentence always carries what was not looked at. */
export function headline(review: RunReview): { title: string; detail: string } {
  if (!review.finished) return { title: "This run is still working", detail: "Review it when it has finished." };
  const problems = problemsOf(review).length, unchecked = uncheckedOf(review).length, checked = review.areas.length - unchecked;
  const gaps = unchecked ? ` ${plural(unchecked, "area")} could not be checked.` : "";
  if (problems) return { title: `${plural(problems, "problem")} found`, detail: `Open a step to see the evidence.${gaps}` };
  return { title: "No problems found", detail: `${plural(checked, "area")} checked.${gaps}${review.ai ? "" : " Whether the answer is right was not checked."}` };
}

/** Rounded up, so the limit on the button is never lower than the one that applies. */
export function costLimit(usd: number): { text: string; usd: number } {
  const limit = Math.ceil(usd * 1000 - 1e-9) / 1000;
  return { usd: limit, text: `$${limit.toFixed(3).replace(/(\.\d\d)0$/, "$1")}` };
}
export const spentText = (usd: number): string => usd === 0 ? "$0" : usd < 0.0001 ? "less than $0.0001" : `$${usd.toFixed(usd < 0.1 ? 4 : 2)}`;
