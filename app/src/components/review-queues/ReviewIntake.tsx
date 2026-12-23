import { useId, useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ChevronDown, Radio, Square } from "lucide-react";
import { useRunPhantomConnected, useRunPhantomEvent } from "../../hooks/use-runphantom-ws";
import { Button } from "../ui/button";
import { Select } from "../ui/input";
import { INTAKE_LIMITS, reviewQueuesApi as api, type IntakeOptions, type IntakePreview } from "./client";
import { Field } from "./fields";
import { intakeError, watchIntake } from "./intake-watch";

interface IntakeProps {
  queueId: string;
  busy: boolean;
  onStored: (firstItemId?: string) => Promise<void>;
}

const status = { failed: "Failed", completed_with_errors: "Finished with errors", complete: "Succeeded" };
const drafts = (count: number) => `${count} ${count === 1 ? "draft" : "drafts"}`;

export function ReviewIntake(props: IntakeProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  return <div className="mt-4 border-t border-rp-line-muted pt-2">
    <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}
      className="flex min-h-10 w-full items-center justify-between gap-2 rounded-sm text-left text-[13px] font-medium text-rp-blue hover:text-rp-blue-hover focus-visible:outline-rp-blue">
      Sample recent runs
      <ChevronDown aria-hidden="true" className={`size-4 transition-transform duration-200 motion-reduce:transition-none ${open ? "rotate-180" : ""}`} />
    </button>
    <div id={id} hidden={!open}>{open && <SampleForm {...props} />}</div>
  </div>;
}

function SampleForm({ queueId, busy, onStored }: IntakeProps) {
  const connected = useRunPhantomConnected();
  const [options, setOptions] = useState<IntakeOptions>({ scope: "errors", samplePercent: 100, limit: 5 });
  const [preview, setPreview] = useState<IntakePreview | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [pending, setPending] = useState<"preview" | "add" | null>(null);
  const [watchLimit, setWatchLimit] = useState(0), [added, setAdded] = useState(0);
  const [notice, setNotice] = useState(""), [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  const watch = useRef<ReturnType<typeof watchIntake> | null>(null);
  const stopButton = useRef<HTMLButtonElement>(null), previewButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  const watching = watchLimit > 0;
  const disabled = busy || watching || !!pending;

  useRunPhantomEvent<{ runIds?: unknown; promptOnly?: boolean }>("spans", data => watch.current?.receive(data?.promptOnly ? undefined : data?.runIds));
  useRunPhantomEvent("clear", () => { watch.current?.stop(); request.current?.abort(); });
  useLayoutEffect(() => {
    if (watching) stopButton.current?.focus();
    else if (returnFocus.current) previewButton.current?.focus();
    returnFocus.current = false;
  }, [watching]);
  useLayoutEffect(() => {
    if (!connected) watch.current?.stop("The daemon disconnected. Preview again after reconnecting.", true);
  }, [connected]);
  useLayoutEffect(() => {
    const leave = () => watch.current?.stop("Watching stopped when this page was hidden.");
    const visibilityChanged = () => { if (document.hidden) leave(); };
    document.addEventListener("visibilitychange", visibilityChanged);
    window.addEventListener("pagehide", leave);
    return () => {
      document.removeEventListener("visibilitychange", visibilityChanged);
      window.removeEventListener("pagehide", leave);
      request.current?.abort();
      watch.current?.stop();
    };
  }, []);

  function reset() {
    setError(""); setNotice(""); setPreview(null); setSelected([]); setAdded(0);
  }

  function configure(change: Partial<IntakeOptions>) {
    reset();
    setOptions({ ...options, ...change });
  }

  async function run(action: "preview" | "add") {
    if (request.current || disabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    request.current = controller;
    setPending(action);
    reset();
    try {
      if (action === "preview") {
        const result = await api.previewIntake(queueId, options, signal);
        if (signal.aborted) return;
        setPreview(result);
        setSelected(result.candidates.map(c => c.runId));
      } else {
        const choices = preview!.candidates.filter(c => selected.includes(c.runId));
        const result = await api.addIntake(queueId, options, choices, signal);
        if (signal.aborted) return;
        setNotice(`Added ${drafts(result.itemIds.length)}.` + (result.alreadyQueued ? ` ${result.alreadyQueued} already in this queue.` : ""));
        await onStored(result.itemIds[0]);
      }
    } catch (failure) {
      if (!signal.aborted) setError(intakeError(failure));
    } finally {
      request.current = null;
      if (!signal.aborted) setPending(null);
    }
  }

  function start() {
    if (!preview?.queueSlots || disabled || !connected || document.hidden || watch.current) return;
    const limit = Math.min(options.limit, preview.queueSlots);
    reset();
    setWatchLimit(limit);
    watch.current = watchIntake(queueId, { ...options, limit }, api, {
      onSaved: async total => { setAdded(total); await onStored(); },
      onStop: (reason, failed) => {
        watch.current = null;
        returnFocus.current = document.activeElement === stopButton.current;
        setWatchLimit(0);
        if (failed) setError(reason);
        else setNotice(reason);
      },
    });
  }

  return <section aria-label="Sample recent runs" className="rp-fade-rise space-y-4 pt-1 text-[13px] leading-5">
    <p className="text-rp-ink-muted">Check the latest {INTAKE_LIMITS.RECENT} local runs. Sampling is stable for each run and queue. No model calls or automatic approvals.</p>
    <div className="grid grid-cols-2 items-end gap-3 lg:grid-cols-4 [&>:first-child]:col-span-2 sm:[&>:first-child]:col-span-1">
      <Field label="Runs to sample">
        <Select value={options.scope} disabled={disabled} className="min-h-10" onChange={event => configure({ scope: event.target.value === "finished" ? "finished" : "errors" })}>
          <option value="errors">Failures and errors</option>
          <option value="finished">All finished runs</option>
        </Select>
      </Field>
      <Field label="Sample rate">
        <Select value={options.samplePercent} disabled={disabled} className="min-h-10" onChange={event => configure({ samplePercent: Number(event.target.value) })}>
          {[100, 50, 25, 10, 5, 1].map(rate => <option key={rate} value={rate}>{rate}%</option>)}
        </Select>
      </Field>
      <Field label="Draft limit">
        <Select value={options.limit} disabled={disabled} className="min-h-10" onChange={event => configure({ limit: Number(event.target.value) })}>
          {[1, 5, INTAKE_LIMITS.BATCH].map(limit => <option key={limit} value={limit}>{drafts(limit)}</option>)}
        </Select>
      </Field>
      <Button ref={previewButton} variant="outline" className="col-span-2 min-h-10 sm:col-span-1" disabled={disabled} loading={pending === "preview"} onClick={() => void run("preview")}>Preview sample</Button>
    </div>
    {preview && <div className="space-y-3">
      <div role="status">
        <p className="font-medium">{!preview.queueSlots ? "Queue full. Remove items to free up space." : preview.candidates.length
          ? `${preview.candidates.length} ${preview.candidates.length === 1 ? "match" : "matches"} · ${selected.length} selected`
          : "No new matches in this sample."}</p>
        <p className="text-xs leading-5 text-rp-ink-muted">{preview.scanned} checked · {preview.inScope} in scope · {preview.sampled} sampled · {preview.queued} already queued
          {preview.unavailable > 0 && ` · ${preview.unavailable} unavailable`}{preview.deferred > 0 && ` · ${preview.deferred} over the limit`}</p>
      </div>
      {preview.candidates.length > 0 && <>
        <ul aria-label="Sampled runs" className="divide-y divide-rp-line-muted rounded-md border border-rp-line">
          {preview.candidates.map(candidate => <li key={candidate.runId} className="flex items-center gap-3 px-3 py-1">
            <label className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-3">
              <input type="checkbox" checked={selected.includes(candidate.runId)} disabled={disabled} className="size-4 shrink-0 accent-rp-blue"
                onChange={event => setSelected(event.target.checked ? [...selected, candidate.runId] : selected.filter(id => id !== candidate.runId))} />
              <span className="min-w-0 flex-1">
                <span className="block break-words font-medium [overflow-wrap:anywhere]">{candidate.runName}</span>
                <span className="block truncate font-mono text-[11px] text-rp-ink-muted">{candidate.runId}</span>
                <span className="block text-xs text-rp-ink-muted sm:hidden">{status[candidate.status]}</span>
              </span>
            </label>
            <span className={`hidden text-xs sm:block ${candidate.status === "complete" ? "text-rp-success" : "text-rp-danger"}`}>{status[candidate.status]}</span>
            <Link className="inline-flex min-h-10 items-center text-rp-blue hover:underline" aria-label={`Open run ${candidate.runName}`} to={`/runs/${encodeURIComponent(candidate.runId)}`}>Open run</Link>
          </li>)}
        </ul>
        <Button disabled={disabled || !selected.length} className="min-h-10 w-full sm:w-auto" onClick={() => void run("add")}>Add {drafts(selected.length)}</Button>
      </>}
      {preview.queueSlots > 0 && <div className="flex flex-wrap items-center justify-between gap-3 border-t border-rp-line-muted pt-3">
        <p className="min-w-[min(260px,100%)] flex-1 text-xs leading-5 text-rp-ink-muted">Automatically add up to {drafts(Math.min(options.limit, preview.queueSlots))} from matching updates while this queue stays visible. Checkboxes apply only to this preview.{!connected && " Waiting for the daemon to reconnect."}</p>
        <Button variant="outline" className="min-h-10 w-full sm:w-auto" disabled={disabled || !connected} onClick={start}><Radio aria-hidden="true" />Watch updates</Button>
      </div>}
    </div>}
    {watching && <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-rp-wash-border bg-rp-wash px-3 py-2">
      <p role="status" className="flex items-center gap-2 font-medium text-rp-blue"><Radio className="size-4" aria-hidden="true" />Watching updates · {added} of {drafts(watchLimit)} added</p>
      <Button ref={stopButton} className="min-h-10 w-full sm:w-auto" variant="outline" onClick={() => watch.current?.stop("Watching stopped.")}><Square aria-hidden="true" />Stop watching</Button>
    </div>}
    {!watching && (pending || notice || added > 0) && <p role="status" className="text-rp-ink-muted">{pending === "preview" ? "Checking recent runs…" : pending === "add" ? "Adding drafts…" : notice}{added > 0 && ` Added ${drafts(added)} while watching.`}</p>}
    {error && <p role="alert" className="text-rp-danger">{error}</p>}
  </section>;
}
