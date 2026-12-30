import type { ReviewedArea, ReviewFinding, RunReview } from "../../api/run-review";

export const AREA_LABEL: Record<ReviewedArea["area"], string> = {
  ending: "How the run ended", tools: "Tool calls", repeats: "Repeated calls", reply: "The reply", claims: "Reply compared with results", instructions: "Instructions and meaning",
};
export const plural = (count: number, one: string, many = `${one}s`): string => `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;

export const problemsOf = (review: RunReview): ReviewFinding[] => [...review.findings, ...currentAi(review)].filter(finding => finding.level === "problem");
export const notesOf = (review: RunReview): ReviewFinding[] => review.findings.filter(finding => finding.level === "note");
export const uncheckedOf = (review: RunReview): ReviewedArea[] => review.areas.filter(area => area.state === "notChecked");
/** An answer about an earlier state of the run is shown, but it is no finding about the run as it is now. */
const currentAi = (review: RunReview): ReviewFinding[] => review.aiStale ? [] : review.ai?.findings ?? [];
/** What a model was asked and could not tell. An answer about an older state of the run tells nothing about this one. */
export const openQuestions = (review: RunReview): number => review.ai === null || review.aiStale ? 0 : review.ai.unknown.length;
export const answeredByModel = (review: RunReview): boolean => review.ai !== null && !review.aiStale && openQuestions(review) === 0;

export type Outcome = "problems" | "noneFound" | "running";
export const outcomeOf = (review: RunReview): Outcome => !review.finished ? "running" : problemsOf(review).length ? "problems" : "noneFound";

/** Finding nothing says only that nothing was found, so the sentence always carries what was not looked at. */
export function headline(review: RunReview): { title: string; detail: string } {
  if (!review.finished) return { title: "This run is still working", detail: "Review it when it has finished." };
  const problems = problemsOf(review).length, unchecked = uncheckedOf(review).length, checked = review.areas.length - unchecked;
  const open = openQuestions(review);
  const gaps = `${unchecked ? ` ${plural(unchecked, "area")} could not be checked.` : ""}${review.ai && review.aiStale ? " The answer of the model is out of date." : open ? ` The model could not answer ${plural(open, "question")}.` : ""}`;
  // What a model thinks is no recorded fact.
  const onlyModel = problems > 0 && !review.findings.some(finding => finding.level === "problem"), steps = problemsOf(review).some(finding => finding.steps.length);
  if (problems) return { title: onlyModel ? `The model reports ${plural(problems, "problem")}` : `${plural(problems, "problem")} found`, detail: `${steps ? "Open a step to see the evidence." : onlyModel ? "It named no step." : "The trace has no step to open."}${gaps}` };
  return { title: unchecked ? "No problems found, but not everything was checked" : "No problems found", detail: `${plural(checked, "area")} checked.${gaps}${answeredByModel(review) ? "" : ` Whether the answer is right was not ${open ? "fully " : ""}checked.`}` };
}

/** Rounded up, so the limit on the button is never lower than the one that applies. */
export function costLimit(usd: number): { text: string; usd: number } {
  const limit = Math.ceil(usd * 1000 - 1e-9) / 1000;
  return { usd: limit, text: `$${limit.toFixed(3).replace(/(\.\d\d)0$/, "$1")}` };
}
export const spentText = (usd: number): string => usd === 0 ? "$0" : usd < 0.0001 ? "less than $0.0001" : `$${usd.toFixed(usd < 0.1 ? 4 : 2)}`;
