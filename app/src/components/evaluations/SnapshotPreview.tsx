import { useState } from "react";
import { Input } from "../ui/input";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Field, Select } from "./field";
import { Badge } from "../ui/badge";
import { evaluationsApi, type Snapshot, type Status } from "../../api/evaluations";

export const measurement = (value: number | null, suffix = "") => value === null ? "Unavailable" : `${value.toLocaleString(undefined, { maximumFractionDigits: 6 })}${suffix}`;
export function Verdict({ status }: { status: Status | null }) { return <Badge tone={status === "pass" ? "success" : status === "fail" ? "danger" : status === "inconclusive" ? "warning" : "neutral"} className="text-xs font-semibold">{status === "pass" ? "Pass" : status === "fail" ? "Fail" : status === "inconclusive" ? "Could not check" : "Pending"}</Badge>; }
export function ResponseSpanSelect({ runId, value, onChange, label = "Response span (optional)" }: { runId: string; value: string; onChange: (value: string) => void; label?: string }) {
  const spans = useQuery({
    queryKey: ["evaluations", "response-spans", runId],
    queryFn: ({ signal }) => evaluationsApi.responseSpans(runId, signal),
    enabled: !!runId, gcTime: 0,
  });
  const [search, setSearch] = useState({ runId, query: "" });
  const query = search.runId === runId ? search.query : "";
  const all = spans.data?.spans ?? [];
  const filtered = query.trim() ? all.filter(span => [span.id, span.name, span.spanType].join(" ").toLowerCase().includes(query.trim().toLowerCase())) : all;
  const visible = filtered.slice(0, 40);
  const selected = value && all.find(span => span.id === value);
  if (selected && !visible.includes(selected)) visible.unshift(selected);
  const hint = spans.isError ? spans.error.message : spans.data?.truncated
    ? "Some response choices or names were omitted or redacted."
    : all.length > 40 ? `Showing ${Math.min(40, filtered.length)} of ${filtered.length} results. Your selection stays visible.`
    : "Choose a span if the automatic response is ambiguous.";
  return <div className="min-w-0 space-y-2">
    {all.length > 40 && <Input type="search" aria-label={`Search spans for ${label}`} placeholder="Search spans by name, type or ID" value={query}
      onChange={event => setSearch({ runId, query: event.target.value })} />}
    <Field label={label} hint={hint}>
      <Select value={value} onChange={event => onChange(event.target.value)} disabled={!runId || spans.isLoading}>
        <option value="">Automatic response selection</option>
        {value && !selected && <option value={value}>Unavailable · {value}</option>}
        {visible.map(span => <option key={span.id} value={span.id} title={span.id}>{span.id.slice(-8)} · {span.name} · {span.spanType ?? "Unknown type"}</option>)}
      </Select>
    </Field>
  </div>;
}
export function SnapshotPreview({ snapshot, title = "Source snapshot" }: { snapshot: Snapshot; title?: string }) {
  const metrics = snapshot.metrics;
  return <section aria-label={title} className="space-y-3 rounded-md border border-rp-line bg-rp-surface p-4 text-xs">
    <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="font-semibold">{title}</h3><span>{snapshot.complete ? "Complete captured trace" : "Incomplete captured trace"}</span></div>
    {(snapshot.redacted || snapshot.truncated) && <p className="text-[color:var(--rp-warning)]">{snapshot.redacted ? "Sensitive trace content was redacted. " : ""}{snapshot.truncated ? "Some captured content is truncated or unavailable." : ""}</p>}
    {snapshot.warnings.length > 0 && <ul className="space-y-1 text-[color:var(--rp-warning)]">{snapshot.warnings.map((warning, index) => <li key={index} className="break-words">{warning}</li>)}</ul>}
    <div><h4 className="mb-1 font-medium">Captured input</h4><pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words text-xs">{snapshot.input === "" ? "(Explicit empty input)" : snapshot.input ?? "Unavailable"}</pre></div>
    <div><h4 className="mb-1 font-medium">Selected response</h4><pre className="max-h-44 overflow-auto whitespace-pre-wrap break-words text-xs">{snapshot.output.value === "" ? "(Explicit empty response)" : snapshot.output.value ?? "Unavailable"}</pre><p className="mt-1 text-[11px] text-[color:var(--rp-ink-muted)]">Selection: {snapshot.output.source === "agentRoot" ? "Agent root" : snapshot.output.source === "terminalGeneration" ? "Terminal generation" : snapshot.output.source === "selected" ? "Explicit response span" : "Unavailable"}. {snapshot.output.complete ? "Complete response." : "Response unavailable or incomplete."}</p>{snapshot.output.spanId && <Link className="mt-1 inline-block" to={`/runs/${encodeURIComponent(snapshot.runId)}/span/${encodeURIComponent(snapshot.output.spanId)}`}>View response span</Link>}</div>
    <dl className="grid grid-cols-2 gap-3">{[["Input tokens", measurement(metrics.inputTokens)], ["Output tokens", measurement(metrics.outputTokens)], ["Total tokens", measurement(metrics.totalTokens)], ["Duration", measurement(metrics.durationMs, " ms")], [metrics.costEstimated ? "Cost at list prices" : "Reported cost", measurement(metrics.costUsd, " USD")], ["Tool calls", measurement(metrics.toolCalls)], ["Error spans", measurement(metrics.errorSpans)]].map(([label, value]) => <div key={label}><dt className="text-[color:var(--rp-ink-muted)]">{label}</dt><dd className="rp-num mt-1 text-[12px] text-rp-ink">{value}</dd></div>)}</dl>
    {snapshot.models.length > 0 && <details><summary className="rp-disclosure cursor-pointer">Provider and model measurements</summary><ul className="mt-2 space-y-3">{snapshot.models.map((model, index) => <li key={index} className="break-words"><strong>{model.provider} / {model.model}</strong><p>{model.requests} requests · {measurement(model.errorSpans)} recorded errors</p><p>Input {measurement(model.inputTokens)} · Output {measurement(model.outputTokens)} · Cost {measurement(model.costUsd, " USD")}</p></li>)}</ul></details>}
    <Link className="inline-block" to={`/runs/${encodeURIComponent(snapshot.runId)}`}>Open captured run</Link>
  </section>;
}
