import { useEffect, useId, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import type { Rule } from "../../../../src/evaluations/protocol";
import { getRunFacets } from "../../api/runs";
import { liveApi, type StandingCheck, type StandingCheckDraft, type StandingPreview } from "../../api/evaluations-f";
import { runPath } from "../../utils/navigation";
import { Button } from "../ui/button";
import { ConfirmDialog, useReturnFocus } from "../ui/confirm-dialog";
import { Dialog, DialogContent, DialogFooter } from "../ui/dialog";
import { Input } from "../ui/input";
import { Field, Select } from "./field";
import { LiveCheckRules, type LiveCheckRulesHandle } from "./LiveCheckRules";
import { judgingDraft, LiveJudgingFields, readJudging } from "./LiveJudging";
import { checksKey, LIVE_KEY, runs } from "./live-model";

/** `check` is the one to edit, or null for a new one. */
export function LiveCheckDialog({ check, onClose, returnFocus }: { check: StandingCheck | null; onClose: () => void; returnFocus: () => HTMLElement | null | undefined }) {
  const focus = useReturnFocus(returnFocus);
  const [changed, setChanged] = useState(false), [leaving, setLeaving] = useState(false);
  const close = () => { if (changed) setLeaving(true); else onClose(); };
  return <>
    <Dialog open onOpenChange={open => { if (!open) close(); }}>
      <DialogContent className="live-dialog evaluation-dialog-body max-w-2xl" title={check ? "Edit live check" : "New live check"}
        description="It looks at every new run on this machine. It never contacts your agent, and asks a model only when you add a check that does."
        onOpenAutoFocus={focus.capture} onCloseAutoFocus={focus.restore} onInteractOutside={event => { if (changed) event.preventDefault(); }}>
        <CheckForm check={check} onChanged={() => setChanged(true)} onCancel={close} onSaved={onClose} />
      </DialogContent>
    </Dialog>
    <ConfirmDialog open={leaving} onOpenChange={setLeaving} title="Discard your changes?" description="This live check has changes that are not saved." confirmLabel="Discard changes" onConfirm={onClose} />
  </>;
}

function CheckForm({ check, onChanged, onCancel, onSaved }: { check: StandingCheck | null; onChanged: () => void; onCancel: () => void; onSaved: () => void }) {
  const queryClient = useQueryClient(), rules = useRef<LiveCheckRulesHandle>(null), nameField = useRef<HTMLInputElement>(null), errorId = useId();
  const [name, setName] = useState(check?.name ?? ""), [agent, setAgent] = useState(check?.agent ?? "");
  const [busy, setBusy] = useState<"save" | "preview" | null>(null), [error, setError] = useState(""), [preview, setPreview] = useState<StandingPreview | null>(null);
  const [chosen, setChosen] = useState<readonly Rule[]>(check?.rules ?? []), [judging, setJudging] = useState(() => judgingDraft(check?.judging, check?.rules ?? []));
  const asksModel = chosen.some(rule => rule.kind === "rubric"), onlyModel = asksModel && chosen.every(rule => rule.kind === "rubric");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => { request.current?.abort(); }, []);
  const facets = useQuery({ queryKey: ["run-facets", "live-checks"], queryFn: ({ signal }) => getRunFacets(signal) });
  const agents = [...new Set([...facets.data?.agents ?? [], ...check?.agent ? [check.agent] : []])].filter(item => item.length <= 256 && item !== "playground");
  const touched = () => { request.current?.abort(); setPreview(null); setError(""); onChanged(); };

  async function run(kind: "save" | "preview", work: (draft: StandingCheckDraft, signal: AbortSignal) => Promise<void>) {
    if (busy === "save") return;
    setError("");
    let draft: StandingCheckDraft;
    try { draft = { name: name.trim() || (kind === "preview" ? "Preview" : ""), agent: agent || null, enabled: check?.enabled ?? true, rules: rules.current!.read() };
      const limits = readJudging(judging, draft.rules); if (limits) draft.judging = limits; }
    catch (cause) { setError((cause as Error).message); return; }
    if (!draft.name) { setError("Give this check a name."); nameField.current?.focus(); return; }
    request.current?.abort();
    const controller = request.current = new AbortController();
    setBusy(kind);
    try { await work(draft, controller.signal); }
    catch (cause) { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "That did not work. Try again."); }
    finally { if (request.current === controller) setBusy(null); }
  }
  const save = () => {
    void run("save", async draft => {
      try { await (check ? liveApi.update(check, draft) : liveApi.create(draft)); }
      finally { await queryClient.invalidateQueries({ queryKey: checksKey }); }
      void queryClient.invalidateQueries({ queryKey: LIVE_KEY });
      onSaved();
    });
  };
  // Not a native form: there, Enter would press the first button inside it, which removes a check.
  return <div role="form" aria-label={check ? "Edit live check" : "New live check"} className="live-form">
    <div className="live-form-row">
      <Field label="Name"><Input ref={nameField} value={name} maxLength={128} autoComplete="off" placeholder="No step fails" aria-invalid={error === "Give this check a name."} aria-describedby={error ? errorId : undefined}
        onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); save(); } }}
        onChange={event => { setName(event.target.value); setError(""); onChanged(); }} /></Field>
      <Field label="Agent"><Select value={agent} onChange={event => { setAgent(event.target.value); touched(); }}>
        <option value="">Every agent</option>{agents.map(item => <option key={item} value={item}>{item}</option>)}</Select></Field>
    </div>
    <fieldset className="live-form-rules"><legend className="rp-field-label">A run passes when all of these checks pass</legend>
      <LiveCheckRules ref={rules} initial={check?.rules ?? []} agent={agent} disabled={busy === "save"} onChange={next => { setChosen(next); touched(); }} /></fieldset>
    {asksModel && <LiveJudgingFields rules={chosen} draft={judging} disabled={busy === "save"} onChange={next => { setJudging(next); setError(""); onChanged(); }} />}
    {!onlyModel && <div className="live-preview">
      <Button type="button" variant="outline" size="sm" loading={busy === "preview"} disabled={busy === "save"} onClick={() => { void run("preview", async (draft, signal) => { setPreview(null); setPreview(await liveApi.preview(draft, signal)); }); }}>
        {busy === "preview" ? "Checking the last 100 runs" : "Try it on the last 100 runs"}</Button>
      <div role="status">{preview && <PreviewResult preview={preview} />}</div>
    </div>}
    {check && <p className="evaluation-hint">Changing the agent, a check or the share of the runs starts a new trend. Earlier results are not mixed in.</p>}
    {error && <p id={errorId} role="alert" className="live-form-error">{error}</p>}
    <DialogFooter>
      <Button type="button" variant="outline" disabled={busy === "save"} onClick={onCancel}>Cancel</Button>
      <Button type="button" loading={busy === "save"} onClick={save}>{check ? "Save changes" : "Start checking"}</Button>
    </DialogFooter>
  </div>;
}

function PreviewResult({ preview: { scanned, pass, fail, inconclusive, notFinished, failingRunIds, withoutJudge } }: { preview: StandingPreview }) {
  if (!scanned) return <p>There are no runs of this agent yet. The check starts with the next one.</p>;
  const parts = [`${pass} pass`, `${fail} fail`, ...(inconclusive ? [`${inconclusive} could not be checked`] : []), ...(notFinished ? [`${notFinished} did not finish`] : [])];
  return <p><strong>Of the last {runs(scanned)}: {parts.join(", ")}.</strong>{failingRunIds.length > 0 && <> <Link to={runPath(failingRunIds[0])} target="_blank" rel="noreferrer">Open the newest failure in a new tab</Link></>}{withoutJudge && " The model was not asked, so only the other checks are counted."}</p>;
}
