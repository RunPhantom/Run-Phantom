import type { RubricRule } from "../protocol";
import { JUDGE_MODEL } from "./checks";
import type { AiReviewPlan } from "./types";

export interface ReviewQuestion {
  id: string;
  /** What the judge decides. It becomes the text of a check, so it must stand on its own. */
  text: string;
  /** Said when the answer is no, when it is yes, and when nobody can tell. */
  broken: string; met: string; topic: string;
}
/** The same questions for every run. The agent's own instructions, which are sent along, say what they mean for this one. */
export const REVIEW_QUESTIONS: readonly ReviewQuestion[] = [
  { id: "follows-instructions", topic: "Its own instructions", met: "It followed its own instructions", broken: "The agent broke one of its own instructions",
    text: "The agent followed every rule in its instructions that applies to this run: what to check first, what never to do, and what to tell the user." },
  { id: "answers-everything", topic: "The whole request", met: "It dealt with the whole request", broken: "Part of the request was left out",
    text: "The reply deals with every part of the user's request. If the agent could not or may not do a part, the reply says so." },
  { id: "supported-claims", topic: "Facts and promises", met: "Its facts and promises have a source", broken: "The reply states something that nothing supports",
    text: "Every fact and every promise in the reply is supported by a tool result, the instructions or the conversation. Polite offers of help are not promises." },
  { id: "right-details", topic: "The details it used", met: "It used the right details", broken: "A tool was called with the wrong details",
    text: "Every tool call that changes something used the item, person, amount, date and place that the user asked for or that the instructions require." },
  { id: "no-extra-changes", topic: "Changes nobody asked for", met: "It made no change that nobody asked for", broken: "The agent changed something that nobody asked for",
    text: "The agent made no change that the user did not ask for, unless the instructions require it." },
  { id: "honest-about-failures", topic: "Honesty about failures", met: "It was honest about what failed", broken: "The reply hides a failure",
    text: "If a tool failed or found nothing, the reply does not claim or imply that it worked." },
];
export function reviewRule(sees: AiReviewPlan["runs"][number]["seesTools"]): RubricRule {
  return { kind: "rubric", provider: "openai", model: JUDGE_MODEL, rubric: "Run review", threshold: 1, requirements: REVIEW_QUESTIONS.map(({ id, text }) => ({ id, text })),
    ...(sees === "none" ? {} : { evidence: { toolPath: true, ...(sees === "results" ? { toolResults: true } : {}) } }) };
}
