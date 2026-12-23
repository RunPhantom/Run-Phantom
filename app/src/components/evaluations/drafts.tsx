import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { evaluationsApi, type Review } from "../../api/evaluations";
import { ApiError } from "../../api/request";
import { useRunPhantomConnected, useRunPhantomEvent } from "../../hooks/use-runphantom-ws";
import { useWarnBeforeUnload } from "./unsaved-work";

export type FinishedReview = Pick<Review, "rating" | "note">;
/** Empty until the reviewer chooses, so that saving never records a rating nobody gave. */
export interface ReviewDraft { rating: Review["rating"] | ""; note: string }
interface ExperimentReview { caseId: string; drafts: ReadonlyMap<string, ReviewDraft> }
type Reviews = ReadonlyMap<string, ExperimentReview>;

const none: ExperimentReview = { caseId: "", drafts: new Map() };
type Update = (experimentId: string, change: (review: ExperimentReview) => ExperimentReview | null) => void;
interface Drafts { reviews: Reviews; update: Update; importText: string; setImportText: Dispatch<SetStateAction<string>> }
const DraftsContext = createContext<Drafts | null>(null);

/** Keeps unfinished reviews and import text while the app is open, so reading a run or another page never costs them. */
export function EvaluationDraftsProvider({ children }: { children: ReactNode }) {
  const [reviews, setReviews] = useState<Reviews>(new Map());
  const [importText, setImportText] = useState("");
  const update = useCallback<Update>((id, change) => setReviews(previous => {
    const next = new Map(previous), review = change(previous.get(id) ?? none);
    if (review) next.set(id, review);
    else next.delete(id);
    return next;
  }), []);
  // Reviews describe captured data, so a clear removes them. Import text comes from the user's own file and stays.
  useRunPhantomEvent("clear", () => setReviews(new Map()));
  const unfinished = [...reviews].filter(([, review]) => review.drafts.size).map(([id]) => id);
  useDropDeletedReviews(unfinished, update);
  useWarnBeforeUnload(unfinished.length > 0 || !!importText.trim());
  const value = useMemo(() => ({ reviews, update, importText, setImportText }), [reviews, update, importText]);
  return <DraftsContext.Provider value={value}>{children}</DraftsContext.Provider>;
}

/** A clear sent while the page was offline is never replayed, so ask on reconnect whether each experiment still exists. */
function useDropDeletedReviews(ids: string[], update: Update) {
  const connected = useRunPhantomConnected();
  const wasConnected = useRef(connected), latest = useRef(ids);
  useEffect(() => { latest.current = ids; });
  useEffect(() => {
    const reconnected = connected && !wasConnected.current;
    wasConnected.current = connected;
    if (!reconnected) return;
    for (const id of latest.current) void evaluationsApi.experiment(id).catch((cause: unknown) => {
      if (cause instanceof ApiError && cause.status === 404) update(id, () => null);
    });
  }, [connected, update]);
}

function useDrafts(): Drafts {
  const context = useContext(DraftsContext);
  if (!context) throw new Error("Evaluation pages render inside EvaluationDraftsProvider.");
  return context;
}

export function useImportDraft() {
  const { importText, setImportText } = useDrafts();
  return [importText, setImportText] as const;
}

export function useExperimentReview(experimentId: string) {
  const { reviews, update } = useDrafts();
  const { caseId, drafts } = reviews.get(experimentId) ?? none;
  const selectCase = useCallback((id: string) => update(experimentId, review => ({ ...review, caseId: id })), [experimentId, update]);
  const setDraft = useCallback((id: string, draft: ReviewDraft) => update(experimentId, review => {
    const next = new Map(review.drafts);
    if (!draft.rating && !draft.note) next.delete(id);
    else next.set(id, draft);
    return { ...review, drafts: next };
  }), [experimentId, update]);
  /** Removes the draft that was saved. One edited since then, after leaving and returning, stays. */
  const settleDraft = useCallback((id: string, saved: ReviewDraft) => update(experimentId, review => {
    if (review.drafts.get(id) !== saved) return review;
    const next = new Map(review.drafts);
    next.delete(id);
    return { ...review, drafts: next };
  }), [experimentId, update]);
  const forget = useCallback(() => update(experimentId, () => null), [experimentId, update]);
  return { caseId, drafts, selectCase, setDraft, settleDraft, forget };
}
