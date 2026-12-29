import { useEffect, useId, useState } from "react";
import { evaluationsApi } from "../../api/evaluations";
import { lookupRunFacts, searchRuns } from "../../api/runs";
import { runOptionLabel } from "../evaluations/EvaluationOverview";
import type { Run } from "../../utils/types";
import { Button } from "../ui/button";
import { Input, Select } from "../ui/input";
import { Field } from "./fields";

type Option = { id: string; name: string };

export function SourcePicker({ linkedRunId, busy, onAdd }: {
  linkedRunId: string; busy: boolean; onAdd: (runId: string, spanId?: string) => void;
}) {
  const inputId = useId();
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState({ q: "", linkedRunId });
  const [loading, setLoading] = useState(true);
  const [runs, setRuns] = useState<Option[]>([]);
  const [runId, setRun] = useState("");
  const [spans, setSpans] = useState<Option[]>([]);
  const [spanId, setSpan] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      const result = await searchRuns({ q: search.q, limit: 50 }, signal);
      const id = search.linkedRunId, found = result.runs.slice(0, 50);
      const facts = await lookupRunFacts([...found.map(run => run.id), ...(id ? [id] : [])], signal);
      // The search does not say what a run was asked.
      const choices = found.map((run): Run => facts.get(run.id) ?? run), linked = facts.get(id);
      if (linked && !choices.some(run => run.id === id)) choices.unshift(linked);
      if (signal.aborted) return;
      setRuns(choices.slice(0, 50).map(run => ({ id: run.id, name: runOptionLabel(run) })));
      if (id && choices.some(run => run.id === id)) setRun(id);
      else if (id) setError("The linked run is unavailable. Choose another run to review.");
    }
    load().catch(() => {
      if (!signal.aborted) setError("Could not load source runs. Search again to retry.");
    }).finally(() => { if (!signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [search]);

  useEffect(() => {
    let active = true;
    if (runId) evaluationsApi.responseSpans(runId).then(result => {
      if (active) setSpans(result.spans);
    }).catch(() => { if (active) setError("Could not load response spans. You can still select the run response."); });
    return () => { active = false; };
  }, [runId]);

  function choose(id: string) {
    setError("");
    setRun(id);
    setSpan("");
    setSpans([]);
  }
  const canAdd = !busy && !loading && runs.some(run => run.id === runId) && (!spanId || spans.some(span => span.id === spanId));
  return <>
    <div className="grid items-end gap-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)_minmax(0,1fr)_auto]">
      <Field label="Find a source run" htmlFor={inputId}>
        <form className="flex min-w-0 gap-2" onSubmit={event => {
          event.preventDefault();
          if (busy) return;
          choose("");
          setRuns([]);
          setLoading(true);
          setSearch({ q: query, linkedRunId: "" });
        }}>
          <Input id={inputId} className="min-h-10" value={query} maxLength={128} onChange={event => setQuery(event.target.value)} placeholder="Search runs" />
          <Button className="min-h-10" variant="outline" disabled={busy}>Search</Button>
        </form>
      </Field>
      <Field label="Source run">
        <Select className="min-h-10" value={runId} disabled={busy || loading} onChange={event => choose(event.target.value)}>
          <option value="">{loading ? "Loading runs…" : "Choose a captured run"}</option>
          {runs.map(run => <option key={run.id} value={run.id}>{run.name}</option>)}
        </Select>
      </Field>
      <Field label="Response span">
        <Select className="min-h-10" value={spanId} disabled={busy || !runId} onChange={event => setSpan(event.target.value)}>
          <option value="">Use the run response</option>
          {spans.map(span => <option key={span.id} value={span.id}>{span.name} · {span.id}</option>)}
        </Select>
      </Field>
      <Button className="min-h-10" disabled={!canAdd} onClick={() => { if (canAdd) onAdd(runId, spanId || undefined); }}>Add to queue</Button>
    </div>
    {error ? <p className="mt-2 text-12 text-rp-danger" role="alert">{error}</p>
      : !loading && !runId && <p role="status" className="mt-2 text-12 text-rp-ink-muted">{runs.length ? "Choose a source run to add it." : "No matching runs. Try another search."}</p>}
  </>;
}
