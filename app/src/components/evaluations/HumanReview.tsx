import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { Link } from "react-router-dom";
import type { Experiment, Review } from "../../api/evaluations";
import { JUDGE_TRIALS_PATH, withQuery } from "../../pages/evaluations/legacy-path";
import type { FinishedReview, ReviewDraft as Draft } from "./drafts";
import { Button } from "../ui/button";
import { DisabledReason, Field, Select } from "./field";
import { textareaClass } from "./RuleEditor";
import { fullTime } from "../../utils/dates";

const empty: Draft = { rating: "", note: "" };

export function HumanReview({ cases, visible, selected, onSelect, drafts, onDraft, onSettled, ratingRef, busy, active, reviews, error, onSave, onRetry }: {
  cases: Experiment["results"];
  visible: Experiment["results"];
  selected: string;
  onSelect: (id: string) => void;
  drafts: ReadonlyMap<string, Draft>;
  onDraft: (caseId: string, draft: Draft) => void;
  /** The draft was saved, so it no longer needs keeping. */
  onSettled: (caseId: string, draft: Draft) => void;
  ratingRef: RefObject<HTMLSelectElement | null>;
  busy: boolean;
  active: boolean;
  reviews: Review[] | undefined;
  error: Error | null;
  /** Resolves to the case to review next: the same case while it stays listed, or "" when none are left. */
  onSave: (caseId: string, draft: FinishedReview) => Promise<string>;
  onRetry: () => void;
}) {
  const reasonId = useId();
  const [feedback, setFeedback] = useState<{ role: "alert" | "status"; message: string } | null>(null);
  const savedMessage = useRef<HTMLParagraphElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const retryButton = useRef<HTMLButtonElement>(null);
  const focusAfterSave = useRef<RefObject<HTMLElement | null> | null>(null);
  useEffect(() => {
    if (busy || !focusAfterSave.current) return;
    const target = error ? retryButton : focusAfterSave.current;
    focusAfterSave.current = null;
    // Saving disables the form, which drops focus to the page. Leave focus the reviewer has since moved.
    const focused = document.activeElement;
    if (!focused || focused === document.body || focused === saveButton.current) target.current?.focus();
  }, [busy, error, feedback]);
  const names = new Map(cases.map(row => [row.caseId, row.caseName]));
  const caseId = visible.some(row => row.caseId === selected) ? selected : "";
  const draft = drafts.get(caseId) ?? empty;
  const reviewed = new Set(reviews?.map(review => review.caseId));
  const trialSource = !active && !error && cases.some(row => row.case.rules.length === 1 && row.case.rules[0].kind === "rubric" && reviewed.has(row.caseId)) ? reviews?.[0]?.experimentId : undefined;
  const blocker = active ? "Wait for the experiment to finish before reviewing it."
    : error ? "Refresh the review history before saving."
      : !reviews ? "Loading reviews…" : !caseId ? "Choose the case you reviewed." : null, unrated = !blocker && !draft.rating ? "Choose Pass or Fail." : null;

  function change(patch: Partial<Draft>) {
    setFeedback(null);
    onDraft(caseId, { ...draft, ...patch });
  }

  async function save() {
    if (busy || blocker || !draft.rating) return;
    const name = names.get(caseId);
    let next: string;
    setFeedback(null);
    try {
      next = await onSave(caseId, { rating: draft.rating, note: draft.note });
    } catch (cause) {
      focusAfterSave.current = saveButton;
      setFeedback({ role: "alert", message: `The review for ${name} was not saved. ${cause instanceof Error ? cause.message : ""}` });
      return;
    }
    // A focused list would take the review keys as letters to search for.
    focusAfterSave.current = next && next !== caseId ? ratingRef : savedMessage;
    setFeedback({ role: "status", message: `Human review saved for ${name}. The automatic result is unchanged.` });
    onSettled(caseId, draft);
  }

  return <section aria-label="Human review" className="space-y-3 border-t border-rp-line pt-4">
    <h3>Human review</h3>
    <p className="text-13 text-rp-ink-muted">Your rating stays separate from the automatic result. Each save adds a review to the history.</p>
    <fieldset className="min-w-0 space-y-3" disabled={busy || active || !!error || !reviews}>
      <div className="grid min-w-0 gap-3 sm:grid-cols-[minmax(0,1fr)_180px]">
        <Field label="Review case">
          <Select value={caseId} onChange={event => onSelect(event.target.value)}>
            <option value="">Choose a case</option>
            {visible.map(row => <option key={row.caseId} value={row.caseId}>{row.caseName}</option>)}
          </Select>
        </Field>
        <Field label="Human rating">
          <Select ref={ratingRef} disabled={!caseId} value={draft.rating} onChange={event => change({ rating: event.target.value as Draft["rating"] })}>
            <option value="">Choose a rating</option><option value="pass">Pass</option><option value="fail">Fail</option>
          </Select>
        </Field>
      </div>
      <Field label="Review note">
        <textarea className={textareaClass} disabled={!caseId} maxLength={2000} value={draft.note} onChange={event => change({ note: event.target.value })} />
      </Field>
      <div className="flex flex-wrap items-center gap-3">
        <Button ref={saveButton} disabled={!!(blocker ?? unrated)} aria-describedby={blocker || unrated && !feedback ? reasonId : undefined} onClick={() => void save()}>Save human review</Button>
        <DisabledReason id={reasonId} reason={blocker ?? (feedback ? null : unrated)} />
        {feedback && <p ref={savedMessage} tabIndex={-1} role={feedback.role}
          className={`min-w-0 text-13 [overflow-wrap:anywhere] ${feedback.role === "alert" ? "text-rp-danger" : ""}`}>{feedback.message}</p>}
      </div>
    </fieldset>
    {trialSource && <p className="text-13 text-rp-ink-muted"><Link to={withQuery(JUDGE_TRIALS_PATH, { experiments: trialSource })}>Try a changed rubric on the reviewed cases</Link> to see whether it agrees with you more often.</p>}
    {error ? <div role="alert" className="evaluation-alert">
      <span>Review history is unavailable. {error.message}</span>
      <Button ref={retryButton} size="sm" variant="outline" onClick={onRetry}>Retry reviews</Button>
    </div> : reviews && <details>
      <summary className="rp-disclosure cursor-pointer text-13">Review history ({reviews.length})</summary>
      <ol className="mt-2 space-y-2 text-13">{reviews.map(review => <li key={review.id} className="[overflow-wrap:anywhere]">
        <strong>{names.get(review.caseId) ?? "Case"}: {review.rating}</strong> · {fullTime(review.createdAt)}
        <p className="whitespace-pre-wrap">{review.note || "No note"}</p>
      </li>)}</ol>
    </details>}
  </section>;
}
