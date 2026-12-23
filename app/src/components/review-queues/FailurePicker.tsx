import { useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ChevronDown } from "lucide-react";
import { plural } from "../../utils/helpers";
import { Button } from "../ui/button";
import { Select } from "../ui/input";
import { failureSources, type FailureCandidate, type FailureSource } from "./failure-sources";
import { Field } from "./fields";

interface PickerProps { busy: boolean; /** The workspace adds them, so that it stays busy and keeps the result when this section closes. */ onAdd: (runs: readonly FailureCandidate[]) => void }
const keyOf = ({ runId, outputSpanId }: FailureCandidate) => JSON.stringify([runId, outputSpanId]);
const message = (error: unknown) => error instanceof Error && error.message ? error.message : "The request failed.";

/** Puts the runs behind regressions and failed live checks into a queue. It reads saved results and calls no model. */
export function FailurePicker(props: PickerProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  return <div className="mt-2 border-t border-rp-line-muted pt-2">
    <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}
      className="flex min-h-10 w-full items-center justify-between gap-2 rounded-sm text-left text-[13px] font-medium text-rp-blue hover:text-rp-blue-hover focus-visible:outline-rp-blue">
      Add regressions and live check failures
      <ChevronDown aria-hidden="true" className={`size-4 transition-transform duration-200 motion-reduce:transition-none ${open ? "rotate-180" : ""}`} />
    </button>
    <div id={id} hidden={!open}>{open && <Picker {...props} />}</div>
  </div>;
}

function Picker({ busy, onAdd }: PickerProps) {
  const [sources, setSources] = useState<FailureSource[] | null>(null), [gaps, setGaps] = useState<string[]>([]), [clean, setClean] = useState<string[]>([]), [sourceId, setSourceId] = useState("");
  const [candidates, setCandidates] = useState<FailureCandidate[] | null>(null), [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState(""), [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setSources(null); setError("");
    failureSources(controller.signal).then(found => { if (!controller.signal.aborted) { setSources(found.sources); setGaps(found.gaps); setClean(found.clean); setSourceId(found.sources[0]?.id ?? ""); } })
      .catch(failure => { if (!controller.signal.aborted) setError(`Could not look for failures. ${message(failure)}`); });
    return () => controller.abort();
  }, [attempt]);

  const source = sources?.find(item => item.id === sourceId);
  useEffect(() => {
    if (!source) return;
    const controller = new AbortController();
    setCandidates(null); setError("");
    source.load(controller.signal).then(found => { if (!controller.signal.aborted) { setCandidates(found); setSelected(new Set(found.map(keyOf))); } })
      .catch(failure => { if (!controller.signal.aborted) setError(`Could not load these runs. ${message(failure)}`); });
    return () => controller.abort();
  }, [source]);

  const addButton = useRef<HTMLButtonElement>(null), adding = useRef(false);
  // The button is disabled while the runs are added, which drops the focus.
  useEffect(() => {
    if (busy || !adding.current) return;
    adding.current = false;
    if (!document.activeElement || document.activeElement === document.body) addButton.current?.focus({ preventScroll: true });
  }, [busy]);
  const add = () => { adding.current = true; onAdd((candidates ?? []).filter(item => selected.has(keyOf(item)))); };
  const gapList = gaps.length > 0 && <div className="text-rp-ink-muted"><ul>{gaps.map(gap => <li key={gap}>{gap}</li>)}</ul><Button type="button" variant="link" size="sm" disabled={busy} onClick={() => setAttempt(attempt + 1)}>Look again</Button></div>;

  if (error && !sources) return <p role="alert" className="py-2 text-[13px] text-rp-danger">{error} <Button type="button" variant="link" size="sm" onClick={() => setAttempt(attempt + 1)}>Try again</Button></p>;
  if (!sources) return <p role="status" className="py-2 text-[13px] text-rp-ink-muted">Looking for failures…</p>;
  if (!sources.length) return <div role="status" className="py-2 text-[13px] leading-5 text-rp-ink-muted"><p>{["Nothing to add.", ...clean].join(" ")}</p>{gapList}</div>;
  return <section aria-label="Regressions and live check failures" className="rp-fade-rise space-y-3 pt-1 text-[13px] leading-5">
    <Field label="Failures from">
      <Select className="min-h-10" value={sourceId} disabled={busy} onChange={event => setSourceId(event.target.value)}>
        {sources.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
      </Select>
    </Field>
    {!candidates ? !error && <p role="status" className="text-rp-ink-muted">Loading runs…</p>
      : !candidates.length ? <p role="status" className="text-rp-ink-muted">These runs are no longer available.</p> : <>
        <ul aria-label="Runs to review" className="max-h-80 divide-y divide-rp-line-muted overflow-auto rounded-md border border-rp-line">
          {candidates.map(item => <li key={keyOf(item)} className="flex items-center gap-3 px-3 py-1">
            <label className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-3">
              <input type="checkbox" checked={selected.has(keyOf(item))} disabled={busy} className="size-4 shrink-0 accent-rp-blue"
                onChange={event => setSelected(previous => { const next = new Set(previous); if (event.target.checked) next.add(keyOf(item)); else next.delete(keyOf(item)); return next; })} />
              <span className="min-w-0 flex-1">
                <span className="block font-medium [overflow-wrap:anywhere]">{item.title}</span>
                <span className="block text-xs text-rp-ink-muted [overflow-wrap:anywhere]">{item.reason}</span>
              </span>
            </label>
            <Link className="inline-flex min-h-10 shrink-0 items-center text-rp-blue hover:underline" aria-label={`Open run of ${item.title}`} to={`/runs/${encodeURIComponent(item.runId)}`}>Open run</Link>
          </li>)}
        </ul>
        <Button ref={addButton} className="min-h-10 w-full sm:w-auto" disabled={busy || !selected.size} onClick={add}>Add {plural(selected.size, "run")}</Button>
      </>}
    {gapList}
    {error && <p role="alert" className="text-rp-danger">{error} <Button type="button" variant="link" size="sm" disabled={busy} onClick={() => setAttempt(attempt + 1)}>Try again</Button></p>}
  </section>;
}
