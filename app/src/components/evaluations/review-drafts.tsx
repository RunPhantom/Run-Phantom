import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import type { Review } from "../../api/evaluations";
import { useRunPhantomEvent } from "../../hooks/use-runphantom-ws";

export type ReviewDraft = Pick<Review, "rating" | "note">;
export interface ExperimentReview { caseId: string; drafts: ReadonlyMap<string, ReviewDraft> }

const none: ExperimentReview = { caseId: "", drafts: new Map() };
type Update = (experimentId: string, change: (review: ExperimentReview) => ExperimentReview | null) => void;
const ReviewDraftsContext = createContext<{ reviews: ReadonlyMap<string, ExperimentReview>; update: Update } | null>(null);

/** Keeps unfinished human reviews for as long as Evaluations is open, so a note survives a visit to another tab. */
export function ReviewDraftsProvider({ children }: { children: ReactNode }) {
  const [reviews, setReviews] = useState<ReadonlyMap<string, ExperimentReview>>(new Map());
  const update = useCallback<Update>((id, change) => setReviews(previous => {
    const next = new Map(previous), review = change(previous.get(id) ?? none);
    if (review) next.set(id, review);
    else next.delete(id);
    return next;
  }), []);
  useRunPhantomEvent("clear", () => setReviews(new Map()));
  const value = useMemo(() => ({ reviews, update }), [reviews, update]);
  return <ReviewDraftsContext.Provider value={value}>{children}</ReviewDraftsContext.Provider>;
}

export function useExperimentReview(experimentId: string) {
  const context = useContext(ReviewDraftsContext);
  if (!context) throw new Error("Experiment results render inside ReviewDraftsProvider.");
  const { reviews, update } = context;
  const { caseId, drafts } = reviews.get(experimentId) ?? none;
  const selectCase = useCallback((id: string) => update(experimentId, review => ({ ...review, caseId: id })), [experimentId, update]);
  const setDraft = useCallback((id: string, draft: ReviewDraft | null) => update(experimentId, review => {
    const next = new Map(review.drafts);
    if (draft) next.set(id, draft);
    else next.delete(id);
    return { ...review, drafts: next };
  }), [experimentId, update]);
  const forget = useCallback(() => update(experimentId, () => null), [experimentId, update]);
  return { caseId, drafts, selectCase, setDraft, forget };
}
