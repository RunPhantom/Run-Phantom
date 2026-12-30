import { useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { lookupRunFacts } from "../../api/runs";
import { runOptionLabel } from "../evaluations/EvaluationOverview";
import { Button } from "../ui/button";
import { Select } from "../ui/input";
import { reviewQueuesApi as api, type ReviewItem } from "./client";
import { Field } from "./fields";
import { defaultQueueSchema } from "./QueueSchemaEditor";

const NEW = "new", NEW_NAME = "Runs to review";

/** The run that a link asked to review, with the one decision that is left: the queue. Nothing is stored before the button is used. */
export function LinkedRunReview({ runId, queues, className, headingClassName, onStarted }: { runId: string; queues: ReadonlyArray<{ id: string; name: string }>; className: string; headingClassName: string; onStarted: (item: ReviewItem) => Promise<void> }) {
  const run = useQuery({ queryKey: ["runs", "review-linked", runId], queryFn: async ({ signal }) => (await lookupRunFacts([runId], signal)).get(runId) ?? null, retry: false });
  const [chosen, setChosen] = useState<string | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState(""), made = useRef("");
  const queueId = chosen ?? queues[0]?.id ?? NEW;
  async function start() {
    if (busy) return;
    setBusy(true); setError("");
    try {
      // Kept, so that a run that could not be added does not leave a second queue behind on the next try.
      if (queueId === NEW && !made.current) made.current = (await api.create(NEW_NAME, defaultQueueSchema)).id;
      await onStarted(await api.insert(queueId === NEW ? made.current : queueId, runId));
    } catch (failure) { setError(failure instanceof Error ? failure.message : "The run could not be added to the queue."); setBusy(false); }
  }
  return <section className={className} aria-labelledby="review-linked-run-title">
    <h2 id="review-linked-run-title" className={headingClassName}>Review this run</h2>
    {run.isPending ? <p role="status" className="mt-2 text-sm text-rp-ink-muted">Loading the run…</p>
      : run.isError ? <div role="alert" className="mt-2 flex flex-wrap items-center gap-3 text-sm"><span>The run could not be read. {run.error.message}</span><Button variant="outline" className="min-h-10" onClick={() => void run.refetch()}>Try again</Button></div>
      : !run.data ? <p role="alert" className="mt-2 text-sm text-rp-ink">This run was deleted or never existed on this machine. Open a queue to review another one.</p>
      : <>
        <p className="mt-2 line-clamp-3 break-words text-sm leading-6 text-rp-ink">{run.data.input_preview ?? "No input captured"}</p>
        <p className="mt-1 break-words text-xs leading-5 text-rp-ink-muted">{runOptionLabel({ ...run.data, input_preview: null })}</p>
        <p className="mt-3 max-w-[70ch] text-[13px] leading-5 text-rp-ink-muted">You write the exact reply that the agent must give. Approved replies can be added to a dataset as test cases. If the wording may vary, <Link className="font-medium text-rp-blue underline underline-offset-4" to={`/evaluations/cases/new?runId=${encodeURIComponent(runId)}`}>create a regression case</Link> instead and choose what to check.</p>
        <div className="mt-4 flex flex-wrap items-end gap-3">
          {queues.length > 0 && <div className="min-w-0 flex-[0_1_320px]"><Field label="Review queue"><Select className="min-h-10" value={queueId} disabled={busy} onChange={event => setChosen(event.target.value)}>
            {queues.map(queue => <option key={queue.id} value={queue.id}>{queue.name}</option>)}<option value={NEW}>New queue: {NEW_NAME}</option></Select></Field></div>}
          <Button className="min-h-10" loading={busy} onClick={() => void start()}>Start review</Button>
        </div>
        {error && <p role="alert" className="mt-3 text-[13px] leading-5 text-rp-danger">{error}</p>}
      </>}
  </section>;
}
