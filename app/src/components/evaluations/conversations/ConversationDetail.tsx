import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Play, Save } from "lucide-react";
import { CONVERSATION_LIMITS } from "../../../../../src/evaluations/conversation-protocol";
import { evaluationsApi } from "../../../api/evaluations";
import { conversationsApi, type ConversationRecord, type ScenarioRevision } from "../../../api/evaluations-e";
import { ago } from "../../../utils/helpers";
import { CONVERSATIONS_PATH } from "../../../pages/evaluations/legacy-path";
import { useEvaluationWorkspace, useIsCurrent, WorkspaceNotice } from "../../../pages/evaluations/workspace";
import { useRegisterShortcuts } from "../../../shell/commands";
import { Button } from "../../ui/button";
import { ConfirmDialog, useReturnFocus } from "../../ui/confirm-dialog";
import { Dialog, DialogContent } from "../../ui/dialog";
import { Select } from "../../ui/input";
import { PageHeader } from "../../ui/typography";
import { LeaveGuard } from "../leave-guard";
import { ScenarioRunPicker } from "../ScenarioRunPicker";
import { useKeepWork, useUnsavedWork } from "../unsaved-work";
import { conversationPath } from "./ConversationList";
import { DraftProblem, draftFromCaptures, draftOf, emptyDraft, same, scenarioOf, type ConversationDraft } from "./conversation-draft";
import { isPlaying, Mark, playMark } from "./outcome";
import { PlayDialog } from "./PlayDialog";
import { ScriptEditor, ScriptView } from "./ScriptEditor";
import { Transcript } from "./Transcript";
import { playKey, RunProblem, usePlay } from "./use-play";

const BELONGS = ["revision"] as const;
const WORDS = { pass: "passed", fail: "failed", inconclusive: "could not check", running: "running", cancelled: "stopped", interrupted: "interrupted" } as const;

export function NewConversation() {
  return <LeaveGuard title="Leave this conversation?"><Editor saved={null} /></LeaveGuard>;
}
export function ConversationDetail() {
  const { scenarioId = "" } = useParams(), [params] = useSearchParams(), asked = params.get("revision");
  const version = asked && /^[1-9]\d{0,8}$/.test(asked) ? Number(asked) : undefined;
  const latest = useQuery({ queryKey: ["evaluations", "conversation", scenarioId], queryFn: ({ signal }) => conversationsApi.scenario(scenarioId, undefined, signal), retry: false });
  const older = useQuery({ queryKey: ["evaluations", "conversation", scenarioId, version], queryFn: ({ signal }) => conversationsApi.scenario(scenarioId, version, signal), enabled: version !== undefined && !!latest.data && version !== latest.data.version, retry: false });
  const historical = version !== undefined && !!latest.data && version !== latest.data.version, error = latest.error ?? (historical ? older.error : null);
  const revision = historical ? older.data : latest.data, loaded = !!revision && !!latest.data;
  // The heading that had focus belongs to the loading page and goes with it.
  const page = useRef<HTMLDivElement>(null), headingFocused = useRef(false);
  useLayoutEffect(() => {
    if (!loaded || !headingFocused.current) return;
    headingFocused.current = false;
    const heading = page.current?.querySelector<HTMLElement>("h1");
    if (heading && document.activeElement === document.body) { heading.tabIndex = -1; heading.focus({ preventScroll: true }); }
  }, [loaded]);
  if (!revision || !latest.data) return <div className="evaluation-workspace conversation-page" onFocus={event => { headingFocused.current = event.target.tagName === "H1"; }}>
    <PageHeader className="evaluation-header" eyebrow={<Link to={CONVERSATIONS_PATH}>Conversations</Link>} title={latest.data?.scenario.name ?? "Conversation"} />
    {error ? <div role="alert" className="evaluation-alert"><span>{error.message}</span><span className="flex flex-wrap gap-2">
      <Button size="sm" variant="destructive-outline" onClick={() => void (latest.error ? latest : older).refetch()}>Try again</Button>
      <Button asChild size="sm" variant="outline"><Link to={latest.data ? conversationPath(scenarioId) : CONVERSATIONS_PATH}>{latest.data ? "Go to the latest revision" : "All conversations"}</Link></Button></span></div>
      : <p role="status" className="evaluation-meta">Loading the conversation…</p>}
  </div>;
  return <div ref={page}><LeaveGuard title="Leave this conversation?"><Editor key={`${scenarioId}:${historical ? version : "latest"}`} saved={revision} latest={latest.data.version} /></LeaveGuard></div>;
}

function Editor({ saved, latest = 0 }: { saved: ScenarioRevision | null; latest?: number }) {
  const id = useId(), navigate = useNavigate(), queryClient = useQueryClient(), keepWork = useKeepWork(), isCurrent = useIsCurrent(), { notify } = useEvaluationWorkspace();
  const [params, setParams] = useSearchParams(), readOnly = !!saved && saved.version !== latest;
  const [base, setBase] = useState(saved), [draft, setDraft] = useState<ConversationDraft>(() => saved ? draftOf(saved.scenario) : emptyDraft()), [clean, setClean] = useState(draft);
  const [problem, setProblem] = useState(""), [saving, setSaving] = useState(false), [playing, setPlaying] = useState<ScenarioRevision | null>(null), [copying, setCopying] = useState(params.get("from") === "run");
  const alert = useRef<HTMLDivElement>(null), result = useRef<HTMLHeadingElement>(null), playButton = useRef<HTMLButtonElement>(null);
  const contents = ({ name, turns }: ConversationDraft) => ({ name, turns: turns.map(({ id: _id, ...turn }) => turn) });
  const dirty = !readOnly && !same(contents(draft), contents(clean));
  useUnsavedWork(dirty && !saving, "changes to this conversation", BELONGS);
  // Another tab may have saved a newer revision. Without unsaved work there is nothing to ask about.
  useEffect(() => {
    if (!saved || !base || saved.hash === base.hash && saved.version === base.version || dirty || saving) return;
    const next = draftOf(saved.scenario); setBase(saved); setDraft(next); setClean(next);
  }, [saved, base, dirty, saving]);

  const change = (next: ConversationDraft) => { setProblem(""); setDraft(next); };
  const showProblem = (message: string) => { setProblem(message); requestAnimationFrame(() => alert.current?.focus()); };
  async function save(): Promise<ScenarioRevision | null> {
    if (saving) return null;
    if (!dirty && base) return base;
    let scenario;
    try { scenario = scenarioOf(draft); }
    catch (cause) { showProblem(cause instanceof DraftProblem ? cause.message : "This conversation cannot be saved."); return null; }
    setSaving(true); setProblem("");
    try {
      const next = base ? await conversationsApi.update(base.scenarioId, base.version, scenario) : await conversationsApi.create(scenario);
      if (!isCurrent()) return null;
      const tidy = draftOf(next.scenario); setBase(next); setDraft(tidy); setClean(tidy);
      queryClient.setQueryData(["evaluations", "conversation", next.scenarioId], next);
      void queryClient.invalidateQueries({ queryKey: ["evaluations", "conversations"] });
      return next;
    } catch (cause) { if (isCurrent()) showProblem(cause instanceof Error ? cause.message : "The conversation could not be saved. Your changes are still here."); return null; }
    finally { if (isCurrent()) setSaving(false); }
  }
  const opened = (next: ScenarioRevision, state?: object) => keepWork(() => void navigate(conversationPath(next.scenarioId), { replace: true, state: { keepControlFocus: true, ...state } }));
  async function saveOnly() {
    const created = !base, next = await save();
    if (!next) return;
    notify(`Saved as revision ${next.version}.`, conversationPath(next.scenarioId));
    if (created) opened(next);
  }
  async function openPlay() {
    const created = !base, next = await save();
    if (!next) return;
    if (created) opened(next, { play: true }); else setPlaying(next);
  }
  // Saving a new conversation changes the address, and the page that opens there carries on with the play.
  const arrived = useRef(false);
  useEffect(() => {
    if (arrived.current || !saved) return;
    arrived.current = true;
    const state = window.history.state as { usr?: { play?: boolean } | null } | null;
    if (state?.usr?.play) { window.history.replaceState({ ...state, usr: null }, ""); setPlaying(saved); }
  }, [saved]);
  useRegisterShortcuts([{ id: "conversation-save", keys: "mod+s", description: "Save the conversation", scope: "Conversation", allowInInputs: true, when: () => !readOnly, handler: event => { event.preventDefault(); void saveOnly(); } }], [readOnly]);

  const history = useQuery({ queryKey: ["evaluations", "conversation-history", base?.scenarioId], queryFn: ({ signal }) => conversationsApi.history(base!.scenarioId, signal), enabled: !!base, retry: false });
  const selected = params.get("play") ?? history.data?.items[0]?.id ?? "", play = usePlay(selected);
  const show = useCallback((run: ConversationRecord) => {
    queryClient.setQueryData(playKey(run.id), run);
    void queryClient.invalidateQueries({ queryKey: ["evaluations", "conversation-history"] });
    setPlaying(null);
    setParams(current => { const next = new URLSearchParams(current); next.set("play", run.id); return next; }, { replace: true, state: { keepControlFocus: true } });
  }, [queryClient, setParams]);
  const title = saved?.scenario.name ?? "New conversation";

  return <div className="evaluation-workspace conversation-page">
    <PageHeader className="evaluation-header" eyebrow={<Link to={CONVERSATIONS_PATH}>Conversations</Link>} title={base?.scenario.name ?? title}
      actions={<>
        {!base && <Button variant="outline" onClick={() => setCopying(true)}>Start from a captured run</Button>}
        {!readOnly && <Button variant="outline" disabled={saving || !!base && !dirty} loading={saving} onClick={() => void saveOnly()}>{!saving && <Save aria-hidden="true" />}{base && !dirty ? "Saved" : "Save"}</Button>}
        <Button ref={playButton} disabled={saving || !!play.run && isPlaying(play.run)} onClick={() => readOnly ? setPlaying(saved) : void openPlay()}><Play aria-hidden="true" />{dirty || !base ? "Save and play" : "Play conversation"}</Button>
      </>} />
    <WorkspaceNotice />
    {problem && <div ref={alert} tabIndex={-1} role="alert" className="evaluation-alert"><span>{problem}</span></div>}
    {readOnly && <div className="evaluation-notice"><span>You are viewing revision {saved.version}. The latest is {latest}.</span><Link to={conversationPath(saved.scenarioId)}>Go to latest</Link></div>}
    {play.run && <button type="button" className="conversation-jump" onClick={() => { result.current?.focus({ preventScroll: true }); result.current?.closest("section")?.scrollIntoView({ block: "start" }); }}><Mark name={playMark(play.run)} /><span>See the result</span></button>}
    <div className="conversation-columns">
      <section className="evaluation-panel" aria-labelledby={`${id}-script`}>
        <div className="evaluation-panel-head"><h2 id={`${id}-script`}>Script</h2>
          {base && <Select aria-label="Revision" className="conversation-revision" value={readOnly ? saved.version : latest} onChange={event => { const version = Number(event.target.value); notify(""); void navigate({ pathname: conversationPath(base.scenarioId), search: version === latest ? "" : `?revision=${version}` }, { state: { keepControlFocus: true } }); }}>
            {Array.from({ length: Math.min(latest, CONVERSATION_LIMITS.REVISIONS) }, (_, index) => latest - index).map(version => <option key={version} value={version}>Revision {version}{version === latest ? " (latest)" : ""}</option>)}
          </Select>}</div>
        {readOnly ? <ScriptView scenario={saved.scenario} /> : <ScriptEditor draft={draft} onChange={change} />}
      </section>
      <section className="evaluation-panel conversation-result" aria-labelledby={`${id}-result`}>
        <div className="evaluation-panel-head"><h2 ref={result} tabIndex={-1} id={`${id}-result`}>Result</h2>
          {!!history.data && history.data.items.length > 1 && <Select aria-label="Earlier results" className="conversation-revision" value={selected} onChange={event => setParams(current => { const next = new URLSearchParams(current); next.set("play", event.target.value); return next; }, { replace: true, state: { keepControlFocus: true } })}>
            {!history.data.items.some(item => item.id === selected) && <option value={selected}>Older result</option>}
            {history.data.items.map(item => <option key={item.id} value={item.id}>{ago(item.createdAt)}, {WORDS[playMark(item) as keyof typeof WORDS]}, revision {item.scenario?.version}</option>)}
          </Select>}</div>
        {history.error && <div role="alert" className="evaluation-alert"><span>Earlier results could not be loaded. {history.error.message}</span><Button size="sm" variant="destructive-outline" onClick={() => void history.refetch()}>Try again</Button></div>}
        {selected ? <><RunProblem play={play} />
          {play.run && <>
            <p className="evaluation-meta conversation-context">Revision {play.run.scenario?.version} with {play.run.endpointName}, {ago(play.run.createdAt)}{base && play.run.scenario && play.run.scenario.version !== base.version && !readOnly ? ". The script has changed since." : ""}</p>
            <Transcript key={play.run.id} run={play.run} onStop={play.stop} stopping={play.stopping} /></>}</>
          : !history.isLoading && !history.error && <div className="conversation-idle"><p>Not played yet</p><p className="evaluation-meta">Play it to see what your agent really says and which tools it runs. Each turn is sent only after the one before it passed.</p></div>}
      </section>
    </div>
    {playing && <PlayDialog revision={playing} onClose={() => setPlaying(null)} onStarted={show} returnFocus={() => playButton.current} resultFocus={() => result.current} />}
    {copying && <CopyDialog dirty={dirty} onClose={() => setCopying(false)} onCopied={next => { change(next); setCopying(false); }} />}
  </div>;
}

function CopyDialog({ dirty, onClose, onCopied }: { dirty: boolean; onClose: () => void; onCopied: (draft: ConversationDraft) => void }) {
  const [runId, setRunId] = useState(""), [busy, setBusy] = useState(false), [error, setError] = useState(""), [asking, setAsking] = useState(false), request = useRef<AbortController | null>(null), focus = useReturnFocus();
  useEffect(() => () => request.current?.abort(), []);
  async function copy() {
    const controller = request.current = new AbortController(); setBusy(true); setError("");
    try { const draft = draftFromCaptures(await evaluationsApi.scenarioTurns(runId.trim(), controller.signal)); if (!controller.signal.aborted) onCopied(draft); }
    catch (cause) { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "The messages could not be copied."); }
    finally { if (!controller.signal.aborted) setBusy(false); }
  }
  return <><Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent title="Start from a captured run" description="Copies what the user said in each turn. You decide what your agent should answer, because the captured answers may be wrong." className="conversation-dialog evaluation-dialog-body max-w-[640px]" onOpenAutoFocus={focus.capture} onCloseAutoFocus={focus.restore}>
      <div className="mt-5 grid gap-4"><ScenarioRunPicker value={runId} busy={busy} onChange={value => { setError(""); setRunId(value); }} onStart={() => { if (dirty) setAsking(true); else void copy(); }} action={null} />
        {error && <p role="alert" className="evaluation-alert">{error}</p>}</div>
    </DialogContent></Dialog>
    <ConfirmDialog open={asking} title="Replace what you wrote?" description="The copied messages take its place." confirmLabel="Replace" onOpenChange={setAsking} onConfirm={() => { void copy(); }} /></>;
}
