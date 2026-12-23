import { useEffect, useId, useRef, useState } from "react";
import { DisabledReason } from "./field";
import { Button } from "../ui/button";
import { evaluationsApi, type ExperimentSummary, type TrialAnalysis } from "../../api/evaluations";
import { MAX_TRIALS } from "../../../../src/evaluations/trials-protocol";
import { plural } from "../../utils/helpers";
import { TrialMatrix } from "./TrialMatrix";

export function RepeatedTrials({ experiments, selected, onSelect, onOpen }: {
  experiments: ExperimentSummary[]; selected: string[]; onSelect: (ids: string[]) => void; onOpen: (id: string, caseId?: string) => void;
}) {
  const reasonId = useId();
  const [analysis, setAnalysis] = useState<TrialAnalysis | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => { generation.current++; request.current?.abort(); }, []);
  const restore = useRef(selected.length >= 2);
  useEffect(() => {
    // Coming back from a case, or opening a shared link, shows the analysis it was reading.
    if (!restore.current) return;
    restore.current = false;
    void analyze();
  });
  function select(id?: string) {
    generation.current++; request.current?.abort(); setBusy(false); setAnalysis(null); setError("");
    onSelect(!id ? [] : selected.includes(id) ? selected.filter(value => value !== id) : [...selected, id]);
  }
  async function analyze() {
    const current = ++generation.current; request.current?.abort();
    const controller = new AbortController(); request.current = controller;
    setBusy(true); setError(""); setAnalysis(null);
    try {
      const result = await evaluationsApi.analyzeTrials(selected, controller.signal);
      if (current !== generation.current) return;
      if (!result.patterns || !result.reviews) throw new Error("Update the Run Phantom daemon and analyze again to see case and review details.");
      setAnalysis(result);
    } catch (cause) {
      if (current === generation.current) setError(cause instanceof Error ? cause.message : "Could not analyze selected trials.");
    } finally { if (current === generation.current) setBusy(false); }
  }
  function download() {
    if (!analysis) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(analysis)], { type: "application/json" }));
    const anchor = document.createElement("a"); anchor.href = url; anchor.download = "repeated-trial-analysis.json"; anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
  const first = experiments.find(item => item.id === selected[0]);
  return <section aria-label="Repeated trial analysis" className="col-span-full space-y-4">
    <div>
      <p className="text-13 text-rp-ink-soft">Compare 2–{MAX_TRIALS} finished experiments on the same revision and rule versions. Use a different run for each attempt at a case.</p>
    </div>
    <fieldset className="min-w-0">
      <legend className="evaluation-meta mb-2">{selected.length} of {MAX_TRIALS} selected · {plural(experiments.length, "recent experiment")}</legend>
      <div className="trial-options">
        {!experiments.length && <p className="evaluation-meta">Finished experiments appear here.</p>}
        {experiments.map(item => {
          const checked = selected.includes(item.id);
          const incompatible = first && (item.datasetId !== first.datasetId || item.datasetVersion !== first.datasetVersion ||
            item.datasetHash !== first.datasetHash || item.evaluationVersion !== first.evaluationVersion || item.snapshotVersion !== first.snapshotVersion);
          const disabled = !checked && (item.status === "queued" || item.status === "running" || incompatible || selected.length >= MAX_TRIALS);
          return <label key={item.id}>
            <input type="checkbox" checked={checked} disabled={disabled} onChange={() => select(item.id)} />
            <span>{item.name} <span className="text-rp-ink-muted">· {item.datasetName} · r{item.datasetVersion} · {incompatible ? "incompatible" : item.status}</span></span>
          </label>;
        })}
        {selected.filter(id => !experiments.some(item => item.id === id)).map(id => <label key={id}>
          <input type="checkbox" checked onChange={() => select(id)} /><span>Outside the current list · {id}</span>
        </label>)}
      </div>
    </fieldset>
    <div className="flex flex-wrap items-center gap-2">
      <Button loading={busy} disabled={selected.length < 2} aria-describedby={selected.length < 2 ? reasonId : undefined} onClick={() => void analyze()}>
        {busy ? "Analyzing trials…" : "Analyze selected trials"}
      </Button>
      {analysis && <Button variant="outline" onClick={download}>Download trial analysis JSON</Button>}
      {selected.length > 0 && <Button variant="ghost" onClick={() => select()}>Clear selection</Button>}
      <DisabledReason id={reasonId} reason={selected.length < 2 && `Select ${selected.length ? "one more experiment" : "at least two finished experiments"}.`} />
    </div>
    {error && <p role="alert" className="evaluation-alert">{error}</p>}
    {analysis && <TrialMatrix analysis={analysis} onOpen={onOpen} />}
  </section>;
}
