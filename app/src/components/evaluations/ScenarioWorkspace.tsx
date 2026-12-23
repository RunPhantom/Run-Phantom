import { OUTCOME_WORDS } from "./outcome";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useBlocker, useSearchParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Download, MessagesSquare, Play, Plus, Trash2, Upload } from "lucide-react";
import {
  parseScenario, runScenario, SCENARIO_FORMAT, SCENARIO_LIMITS, type Scenario, type ScenarioResult,
} from "../../../../src/evaluations/scenario";
import { parseId } from "../../../../src/evaluations/validation";
import { evaluationsApi } from "../../api/evaluations";
import { useRunPhantomEvent } from "../../hooks/use-runphantom-ws";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { Field, Input } from "../ui/input";
import { SegmentedControl } from "../ui/tabs";
import { PageHeader } from "../ui/typography";
import { ScenarioRunPicker } from "./ScenarioRunPicker";
import { TurnEditor, TurnReport } from "./ScenarioTurn";
import { draftFromCapture, emptyTurn, exampleScenario, exportScenario, readScenario } from "./scenario-draft";
import "./scenario-workspace.css";

type Mode = ScenarioResult["mode"];
type Confirmation = { title: string; description: string; confirm: string; action: () => void };
const modes = [{ value: "simulation", label: "Simulation" }, { value: "captured", label: "Captured runs" }] as const;

function captureId(value: string) {
  if (value === "." || value === "..") throw new Error("Enter an exact local run ID.");
  return parseId(value);
}

export function ScenarioWorkspace({ onSaveConversation }: {
  /** Makes a copy that plays with the real agent. The script and its mocks stay open here. */
  onSaveConversation: (script: Scenario) => Promise<void>;
}) {
  const id = useId();
  const [params] = useSearchParams();
  const [script, setScript] = useState(exampleScenario);
  const [saved, setSaved] = useState<Scenario | null>(exampleScenario);
  const [copiedInputs, setCopiedInputs] = useState(false);
  const [runId, setRunId] = useState(() => {
    const linked = params.getAll("runId");
    try { return linked.length === 1 ? captureId(linked[0]) : ""; } catch { return ""; }
  });
  const [mode, setMode] = useState<Mode>(runId ? "captured" : "simulation");
  const [selected, setSelected] = useState(0);
  const [result, setResult] = useState<ScenarioResult | null>(null);
  const [editing, setEditing] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState<"import" | "capture" | "save" | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const operation = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const runButton = useRef<HTMLButtonElement>(null);
  const report = useRef<HTMLDivElement>(null);
  const alert = useRef<HTMLParagraphElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const main = useRef<HTMLElement>(null);
  const leaving = useRef(false);
  const queryClient = useQueryClient();
  const dirty = saved !== script;
  const blocker = useBlocker(({ currentLocation, nextLocation }) => dirty && currentLocation.pathname !== nextLocation.pathname);
  useEffect(() => {
    if (!dirty) return;
    function warn(event: BeforeUnloadEvent) { event.preventDefault(); event.returnValue = true; }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  useEffect(() => () => operation.current?.abort(), []);
  useLayoutEffect(() => {
    const rail = list.current;
    const item = rail?.querySelector<HTMLElement>('[aria-current="step"]');
    if (!rail || !item || rail.scrollHeight <= rail.clientHeight) return;
    const bounds = rail.getBoundingClientRect();
    const active = item.getBoundingClientRect();
    if (active.top < bounds.top) rail.scrollTop += active.top - bounds.top;
    else if (active.bottom > bounds.bottom) rail.scrollTop += active.bottom - bounds.bottom;
  }, [selected, result, script.turns.length]);

  function revealTurn(edit = false) {
    requestAnimationFrame(() => {
      const section = main.current;
      if (!section) return;
      if (edit) section.querySelector("textarea")?.focus({ preventScroll: true });
      if (section.getBoundingClientRect().top > window.innerHeight / 2) {
        section.scrollIntoView({ block: "start" });
      }
    });
  }

  function invalidate() {
    operation.current?.abort();
    setPending(null);
    setResult(null);
    setEditing(true);
    setError("");
    setNotice("");
  }
  function replace(next: Scenario, copied = false) {
    invalidate();
    setSelected(0);
    setScript(next);
    setSaved(copied ? null : next);
    setCopiedInputs(copied);
    if (next === exampleScenario) setMode("simulation");
  }
  function open(next: Scenario) {
    if (dirty) setConfirmation({
      title: "Replace this draft?", description: "Changes since your last export will be lost.",
      confirm: "Replace draft", action: () => replace(next),
    });
    else replace(next);
  }
  function change(next: Scenario, index = selected) {
    invalidate();
    setSelected(index);
    setScript(next);
  }
  function moveTurn(to: number) {
    const turns = [...script.turns];
    turns.splice(to, 0, ...turns.splice(selected, 1));
    change({ ...script, turns }, to);
  }
  useRunPhantomEvent("clear", () => {
    void queryClient.resetQueries({ queryKey: ["runs", "scenario-conversations"] });
    invalidate();
    setRunId("");
    setConfirmation(null);
    if (copiedInputs) replace(exampleScenario);
    if (mode === "captured" || copiedInputs) setNotice("Local captures were cleared. Any copied conversation was removed.");
  });

  function showError(cause: unknown) {
    setError(cause instanceof Error ? cause.message : "Could not complete this action. Try again.");
    requestAnimationFrame(() => alert.current?.scrollIntoView({ block: "nearest" }));
  }
  async function perform(kind: "capture" | "import" | "save" | null, work: (signal: AbortSignal) => Promise<void>) {
    operation.current?.abort();
    const controller = new AbortController();
    operation.current = controller;
    setPending(kind);
    setError("");
    setNotice("");
    try { await work(controller.signal); }
    catch (cause) { if (!controller.signal.aborted) showError(cause); }
    finally { if (!controller.signal.aborted) setPending(null); }
  }
  function run() {
    setResult(null);
    setEditing(true);
    void perform(mode === "captured" ? "capture" : null, async signal => {
      // A half-edited mock hidden in capture mode must never affect the observed behavior or its validation.
      const definition = parseScenario(JSON.stringify(mode === "simulation" ? script : {
        ...script, turns: script.turns.map(turn => ({ ...turn, mock: { calls: [], reply: "" } })),
      }));
      const captures = mode === "captured" ? await evaluationsApi.scenarioTurns(captureId(runId), signal) : undefined;
      if (signal.aborted) return;
      const checked = runScenario(definition, captures);
      const issue = checked.turns.findIndex(turn => turn.status === checked.status);
      setSelected(Math.max(0, issue));
      setResult(checked);
      setEditing(false);
      requestAnimationFrame(() => {
        report.current?.focus({ preventScroll: true });
        if (main.current && report.current && (report.current.getBoundingClientRect().top < 40 ||
            main.current.getBoundingClientRect().top > window.innerHeight * 0.65)) {
          report.current?.scrollIntoView({ block: "start" });
        }
      });
    });
  }
  function startFromMessages() {
    setConfirmation({
      title: "Start a new draft from this conversation?",
      description: "This replaces the current draft. Only the user messages will be copied. Review them before exporting. You set the expected replies and tools.",
      confirm: "Copy messages",
      action: () => void perform("capture", async signal => {
        const captures = await evaluationsApi.scenarioTurns(captureId(runId), signal);
        if (signal.aborted) return;
        replace(draftFromCapture(captures), true);
        setNotice("User messages copied. Add an expected reply and tool order for each turn.");
      }),
    });
  }
  function importFile(file: File) {
    void perform("import", async signal => {
      const script = await readScenario(file);
      if (!signal.aborted) open(script);
    });
  }
  function download() {
    setError("");
    setNotice("");
    try {
      exportScenario(script);
      setSaved(script);
      setNotice("Download started. The file includes the script and mocks. Run IDs and results stay here.");
    } catch (cause) { showError(cause); }
  }

  const { turns } = script;
  const turn = turns[selected];
  const turnResult = result?.turns[selected];
  const sourceMissing = mode === "captured" && !runId.trim();
  const discard = blocker.state === "blocked";
  const atLimit = turns.length >= SCENARIO_LIMITS.turns;
  const runAction = <Button ref={runButton} disabled={sourceMissing || !!pending} loading={pending === "capture"}
    aria-describedby={id + "-mode"} onClick={run}>
    {!pending && <Play aria-hidden="true" />}{mode === "captured" ? "Check capture" : "Run scenario"}
  </Button>;
  return <div className="evaluation-workspace scenario-workspace">
    <PageHeader eyebrow="Evaluations" title="Conversations" description="Check what an agent says and which tools it calls at each turn." actions={<>
      <Button variant="ghost" size="sm" onClick={() => open({ format: SCENARIO_FORMAT, name: "", turns: [emptyTurn()] })}>
        <Plus aria-hidden="true" />New
      </Button>
      <input ref={input} hidden type="file" accept=".json,application/json" aria-label="Scenario JSON file"
        onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (file) importFile(file); }} />
      <Button variant="outline" size="sm" aria-label="Import JSON" loading={pending === "import"} onClick={() => input.current?.click()}>
        <Upload aria-hidden="true" />Import
      </Button>
      <Button variant="outline" size="sm" aria-label="Export JSON" disabled={!!pending} onClick={download}>
        <Download aria-hidden="true" />Export
      </Button>
      <Button variant="outline" size="sm" disabled={!!pending} loading={pending === "save"} onClick={() => void perform("save", async () => onSaveConversation(parseScenario(JSON.stringify(script))))}>
        {pending !== "save" && <MessagesSquare aria-hidden="true" />}Save as conversation
      </Button>
    </>} />
    <section className="scenario-toolbar" aria-label="Scenario settings">
      <div className="scenario-source">
        <Field label="Scenario name" htmlFor={id + "-name"}>
          <Input id={id + "-name"} maxLength={128} autoComplete="off" placeholder="Name this scenario" value={script.name}
            onChange={event => change({ ...script, name: event.target.value })} />
        </Field>
        <div className="grid min-w-0 gap-2">
          <span className="rp-field-label">Agent behavior</span>
          <SegmentedControl<Mode> label="Agent behavior" options={modes} value={mode}
            onChange={next => { if (mode !== next) { invalidate(); setMode(next); } }} />
        </div>
        {mode === "simulation" && runAction}
      </div>
      {mode === "captured" && <ScenarioRunPicker value={runId} busy={!!pending} onChange={value => { invalidate(); setRunId(value); }}
        onStart={startFromMessages} action={runAction} />}
      <div className="scenario-line">
        <p id={id + "-mode"} className="evaluation-meta">{mode === "simulation"
          ? "Simulation uses scripted replies and mock calls. No model or tool runs."
          : sourceMissing ? "Select a run or enter its ID to check the conversation." : "Scripted replies and mock calls are ignored."}</p>
        {pending && <Button variant="ghost" size="sm" onClick={invalidate}>Cancel</Button>}
      </div>
    </section>
    {error && <p className="evaluation-alert" role="alert" ref={alert}>{error}</p>}
    {notice && <p className="evaluation-notice" role="status">{notice}</p>}
    {result && <div className="scenario-summary" tabIndex={-1} role="status" ref={report}>
      <span className="evaluation-outcome" data-outcome={result.status}>{OUTCOME_WORDS[result.status]}</span>
      <strong>{result.mode === "simulation" ? "Simulation" : "Captured conversation"}</strong>
      <span>{result.turns.filter(item => item.status === "pass").length} of {turns.length} turns passed</span>
      <span className="evaluation-meta">No transaction was verified.</span>
    </div>}
    <div className="scenario-grid">
      <section aria-labelledby={id + "-turns"} className="scenario-rail">
        <div className="scenario-line"><h2 id={id + "-turns"}>Conversation</h2>
          <span className="evaluation-meta">{turns.length} / {SCENARIO_LIMITS.turns} turns</span>
        </div>
        <ol ref={list}>
          {turns.map((item, i) => {
            const status = result?.turns[i].status;
            return <li key={i}><button type="button" aria-current={selected === i ? "step" : undefined} aria-controls={id + "-panel"}
              onClick={() => { setSelected(i); setEditing(!result); revealTurn(); }}>
              <span className="scenario-number" aria-hidden="true">{String(i + 1).padStart(2, "0")}</span>
              <span className="scenario-snippet"><span className="sr-only">Turn {i + 1}. </span>
                <span>{item.user || "New turn"}</span>
                {status && <span className="evaluation-outcome" data-outcome={status}>{OUTCOME_WORDS[status]}</span>}
              </span>
            </button></li>;
          })}
        </ol>
        <Button variant="outline" size="sm" className="w-full" disabled={atLimit}
          onClick={() => { change({ ...script, turns: [...turns, emptyTurn()] }, turns.length); revealTurn(true); }}>
          <Plus aria-hidden="true" />Add turn
        </Button>
        <div className="scenario-draft">
          {script === exampleScenario && mode === "simulation" ? !result && <p className="evaluation-meta">This sample includes a premature tool call. Run the scenario to find it.</p>
            : <Button variant="link" size="sm" onClick={() => open(exampleScenario)}>Load refund example</Button>}
          <p className="evaluation-meta">{dirty ? "Unsaved changes. Export JSON to keep this draft." : "Drafts stay in this tab. Export JSON to keep a copy."}</p>
          {copiedInputs && <p className="evaluation-meta">The export will include copied user messages.</p>}
        </div>
      </section>
      <section ref={main} id={id + "-panel"} aria-labelledby={id + "-turn"} className="scenario-main evaluation-panel">
        <div className="scenario-line">
          <div className="scenario-actions">
            <h2 id={id + "-turn"}>Turn {selected + 1}</h2>
            {turnResult && <span className="evaluation-outcome" data-outcome={turnResult.status}>{OUTCOME_WORDS[turnResult.status]}</span>}
          </div>
          <div className="scenario-actions">
            {turnResult && <Button variant="outline" size="sm" onClick={() => { setEditing(!editing); revealTurn(!editing); }}>{editing ? "View result" : "Edit turn"}</Button>}
            {editing && turns.length > 1 && <>
              <Button variant="ghost" size="icon" aria-label="Move turn earlier" disabled={selected === 0} onClick={() => moveTurn(selected - 1)}><ArrowUp aria-hidden="true" /></Button>
              <Button variant="ghost" size="icon" aria-label="Move turn later" disabled={selected === turns.length - 1} onClick={() => moveTurn(selected + 1)}><ArrowDown aria-hidden="true" /></Button>
              <Button variant="ghost" size="icon" aria-label="Delete turn" onClick={() => setConfirmation({
                title: `Delete turn ${selected + 1}?`, description: "This removes the message, checkpoints and mock calls. Later turns will move up.",
                confirm: "Delete turn", action: () => change({ ...script, turns: turns.filter((_, i) => i !== selected) }, Math.min(selected, turns.length - 2)),
              })}><Trash2 aria-hidden="true" /></Button>
            </>}
          </div>
        </div>
        <div className="scenario-content" key={`${selected}-${editing}`}>
          {editing || !turnResult ? <TurnEditor index={selected} turn={turn} simulation={mode === "simulation"}
            onChange={updated => change({ ...script, turns: turns.map((item, i) => i === selected ? updated : item) })} />
            : <TurnReport turn={turn} result={turnResult} />}
        </div>
        {editing && dirty && !sourceMissing && <Button className="scenario-check-edits" onClick={run} disabled={!!pending}>
          <Play aria-hidden="true" />Check changes
        </Button>}
      </section>
    </div>
    <ConfirmDialog open={discard || !!confirmation} returnFocus={() => runButton.current}
      title={discard ? "Leave this draft?" : confirmation?.title ?? ""}
      description={discard ? "Changes since your last export will be lost." : confirmation?.description}
      confirmLabel={discard ? "Discard changes" : confirmation?.confirm ?? "Continue"}
      onOpenChange={open => {
        if (open) return;
        setConfirmation(null);
        if (blocker.state === "blocked" && !leaving.current) blocker.reset();
      }}
      onConfirm={() => {
        if (blocker.state === "blocked") { leaving.current = true; blocker.proceed(); }
        else confirmation?.action();
      }} />
  </div>;
}
