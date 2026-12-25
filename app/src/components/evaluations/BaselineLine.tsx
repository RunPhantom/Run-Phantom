import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { evaluationsApi } from "../../api/evaluations";
import { experimentsApi } from "../../api/evaluations-c";
import { DEFAULT_GATE } from "../../../../src/evaluations/gate-policy";
import type { GatePolicy } from "../../../../src/evaluations/protocol";
import { experimentPath } from "../../pages/evaluations/legacy-path";
import { plural } from "../../utils/helpers";
import { Button } from "../ui/button";
import { ConfirmDialog, useReturnFocus } from "../ui/confirm-dialog";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "../ui/dialog";
import { Input } from "../ui/input";
import { Field } from "./field";
import { saveFile } from "./save-file";
import { day, message } from "./outcome";
import { useBaselines, useRefreshExperiments } from "./use-experiments";

const rate = (value: number) => `${Number((value * 100).toPrecision(12))}%`;
const describe = ({ minPassRate, mustPassTags }: GatePolicy) => `${minPassRate === 1 ? "Every case must pass" : `At least ${rate(minPassRate)} of cases must pass, and nothing may get worse`}${mustPassTags.length ? `. Must pass: ${mustPassTags.join(", ")}` : ""}.`;

function GateSettings({ datasetId, gate, onClose }: { datasetId: string; gate: GatePolicy | null; onClose: () => void }) {
  const policy = gate ?? DEFAULT_GATE, focus = useReturnFocus(), refresh = useRefreshExperiments();
  const [percent, setPercent] = useState(String(Number((policy.minPassRate * 100).toPrecision(12)))), [tags, setTags] = useState(policy.mustPassTags.join(", ")), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const value = Number(percent), valid = percent.trim() !== "" && value >= 0 && value <= 100;
  async function save(work: () => Promise<unknown>) { setBusy(true); setError(""); try { await work(); await refresh(); onClose(); } catch (cause) { setError(message(cause)); setBusy(false); } }
  return <Dialog open onOpenChange={next => { if (!next && !busy) onClose(); }}><DialogContent title="Release gate" className="evaluation-dialog-body" onOpenAutoFocus={focus.capture} onCloseAutoFocus={focus.restore}
    description="Applies to experiments started from now on. Finished experiments keep the gate they started with.">
    <form className="mt-4 space-y-4" onSubmit={event => { event.preventDefault(); if (valid && !busy) void save(() => experimentsApi.saveGate(datasetId, { minPassRate: Number((value / 100).toPrecision(12)), mustPassTags: tags.split(",").map(tag => tag.trim()).filter(Boolean) })); }}>
      <Field label="Cases that must pass (%)" hint="A lower rate only allows failures that the baseline already had."><Input type="number" min={0} max={100} step="any" aria-invalid={!valid} value={percent} onChange={event => setPercent(event.target.value)} /></Field>
      <Field label="Tags that must always pass" hint="Separate tags with commas. A tag that no case has blocks the gate, because it is probably a typo."><Input value={tags} onChange={event => setTags(event.target.value)} /></Field>
      {error && <p role="alert" className="text-rp-danger">{error}</p>}
      <DialogFooter>{gate && <Button type="button" variant="ghost" disabled={busy} onClick={() => void save(() => experimentsApi.removeGate(datasetId))}>Use the default</Button>}
        <DialogClose asChild><Button type="button" variant="secondary" disabled={busy}>Cancel</Button></DialogClose><Button type="submit" loading={busy} disabled={!valid}>Save gate</Button></DialogFooter>
    </form></DialogContent></Dialog>;
}

export function BaselineLine({ datasetId }: { datasetId: string }) {
  const [editing, setEditing] = useState(false), [ending, setEnding] = useState(false), [fileNotice, setFileNotice] = useState(""), refresh = useRefreshExperiments();
  const baselines = useBaselines(datasetId), gate = useQuery({ queryKey: ["evaluations", "gate", datasetId], queryFn: ({ signal }) => experimentsApi.gate(datasetId, signal), retry: 1 });
  const current = baselines.data?.find(item => item.endedAt === null), earlier = baselines.data?.filter(item => item.endedAt !== null) ?? [];
  const list = useQuery({ queryKey: ["evaluations", "experiments"], queryFn: evaluationsApi.experiments, enabled: !!baselines.data?.length });
  const name = (id: string) => list.data?.find(item => item.id === id)?.name ?? "Experiment";
  async function download() {
    try { const { fileName, text } = await experimentsApi.baselineFile(datasetId); saveFile(fileName, text); setFileNotice(`Saved ${fileName}. Commit it beside the dataset file, and compare with it by adding --baseline file.`); }
    catch (cause) { setFileNotice(`The file was not saved. ${message(cause)}`); }
  }
  if (baselines.error || gate.error) return <p role="alert" className="evaluation-meta">The baseline and the gate could not be loaded. <Button variant="link" size="sm" onClick={() => { void baselines.refetch(); void gate.refetch(); }}>Try again</Button></p>;
  if (!baselines.data || !gate.data) return <p role="status" className="evaluation-meta">Loading the baseline…</p>;
  return <section aria-label="Baseline and gate" className="baseline-line">
    <div><strong>Approved baseline</strong> {current ? <><Link to={experimentPath(current.experimentId)}>{name(current.experimentId)}</Link>, {day(current.approvedAt)}, revision {current.version}. {current.knownFailures ? `${plural(current.knownFailures, "failing case")} accepted.` : ""}
      {current.note && <span className="block evaluation-meta">{current.note}</span>}{" "}</> : <span>None yet. Open a finished experiment and choose Approve as baseline.</span>}
      {current && <><Button variant="link" size="sm" onClick={() => void download()}>Download baseline file</Button> <Button variant="link" size="sm" onClick={() => setEnding(true)}>End approval</Button></>}
      {current && fileNotice && <span role="status" className="block evaluation-meta">{fileNotice}</span>}</div>
    <div><strong>Release gate</strong> <span>{describe(gate.data.gate ?? DEFAULT_GATE)}</span> <Button variant="link" size="sm" onClick={() => setEditing(true)}>Change gate</Button></div>
    {!!earlier.length && <details><summary>Earlier baselines ({earlier.length})</summary><ul className="max-h-48 space-y-1 overflow-auto">{earlier.map(item => <li key={item.id}><Link to={experimentPath(item.experimentId)}>{list.data?.some(other => other.id === item.experimentId) ? name(item.experimentId) : "Removed experiment"}</Link> <span className="evaluation-meta">{day(item.approvedAt)} to {day(item.endedAt!)} · revision {item.version}{item.note && ` · ${item.note}`}</span></li>)}</ul></details>}
    {editing && <GateSettings datasetId={datasetId} gate={gate.data.gate} onClose={() => setEditing(false)} />}
    <ConfirmDialog open={ending} onOpenChange={setEnding} title="End this approval?" description="New runs will have no approved baseline to be compared with. The experiment and the record of this approval stay." confirmLabel="End approval" onConfirm={async () => { await experimentsApi.endBaseline(datasetId); await refresh(); }} />
  </section>;
}
