import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { usePolledQuery } from "../../../hooks/use-polled-query";
import { Download, Play, Save } from "lucide-react";
import { CONVERSATION_LIMITS } from "../../../../../src/evaluations/conversation-protocol";
import { evaluationsApi } from "../../../api/evaluations";
import { conversationsApi, type ConversationRecord, type ScenarioRevision, type ScenarioV2 } from "../../../api/evaluations-e";
import { ApiError } from "../../../api/request";
import { useRunPhantomEvent } from "../../../hooks/use-runphantom-ws";
import { ago, plural } from "../../../utils/helpers";
import { CONVERSATIONS_PATH } from "../../../pages/evaluations/legacy-path";
import { useEvaluationWorkspace, useIsCurrent, WorkspaceNotice } from "../../../pages/evaluations/workspace";
import { useRegisterShortcuts } from "../../../shell/commands";
import { Button } from "../../ui/button";
import { ConfirmDialog, useReturnFocus } from "../../ui/confirm-dialog";
import { Dialog, DialogContent } from "../../ui/dialog";
import { Select } from "../../ui/input";
import { PageHeader } from "../../ui/typography";
import { LeaveGuard } from "../leave-guard";
import { UnfinishedText } from "../rule-forms/form";
import { ScenarioRunPicker } from "../ScenarioRunPicker";
import { useKeepWork, useUnsavedWork } from "../unsaved-work";
import { conversationPath } from "./ConversationList";
import { DraftProblem, draftFromCaptures, draftOf, emptyDraft, same, scenarioOf, settled, type ConversationDraft } from "./conversation-draft";
import { ended, isPlaying, Mark, playMark } from "./outcome";
import { PlayDialog } from "./PlayDialog";
import { ScriptEditor, ScriptView } from "./ScriptEditor";
import { Transcript } from "./Transcript";
import { HISTORY_REFRESH_MS, playKey, RunProblem, usePlay } from "./use-play";
import { useUnfinishedFields } from "./use-unfinished";

const BELONGS = ["revision"] as const;
const WORDS = { pass: "passed", fail: "failed", inconclusive: "could not check", running: "running", cancelled: "stopped", interrupted: "interrupted" } as const;

/** `/new` and a saved conversation share this page, so the first save changes the address and nothing else. */
export function ConversationDetail() {
  const { scenarioId = "new" } = useParams(), [params] = useSearchParams(), asked = params.get("revision"), isNew = scenarioId === "new";
  const version = asked && /^[1-9]\d{0,8}$/.test(asked) ? Number(asked) : undefined, editors = useRef(new Map<string, string>());
  const latest = useQuery({ queryKey: ["evaluations", "conversation", scenarioId], queryFn: ({ signal }) => conversationsApi.scenario(scenarioId, undefined, signal), enabled: !isNew, retry: false });
  const historical = version !== undefined && !!latest.data && version !== latest.data.version;
  const older = useQuery({ queryKey: ["evaluations", "conversation", scenarioId, version], queryFn: ({ signal }) => conversationsApi.scenario(scenarioId, version, signal), enabled: historical, retry: false });
  const error = latest.error ?? (historical ? older.error : null), revision = historical ? older.data : latest.data, loaded = isNew || !!revision && !!latest.data;
  const editor = historical ? `${scenarioId}:${version}` : editors.current.get(scenarioId) ?? scenarioId;
  // Loading and changing the revision both replace the heading or the list that had focus.
  const page = useRef<HTMLDivElement>(null), shown = useRef(editor);
  useLayoutEffect(() => {
    if (!loaded) { shown.current = ""; return; }
    if (shown.current === editor) return;
    shown.current = editor;
    const heading = page.current?.querySelector<HTMLElement>("h1");
    if (heading && (!document.activeElement || document.activeElement === document.body)) { heading.tabIndex = -1; heading.focus({ preventScroll: true }); }
  }, [loaded, editor]);
  if (!loaded) return <div className="evaluation-workspace conversation-page">
    <PageHeader className="evaluation-header" eyebrow={<Link to={CONVERSATIONS_PATH}>Conversations</Link>} title={latest.data?.scenario.name ?? "Conversation"} />
    {error ? <div role="alert" className="evaluation-alert"><span>{error.message}</span><span className="flex flex-wrap gap-2">
      <Button size="sm" variant="destructive-outline" onClick={() => void (latest.error ? latest : older).refetch()}>Try again</Button>
      <Button asChild size="sm" variant="outline"><Link to={latest.data ? conversationPath(scenarioId) : CONVERSATIONS_PATH}>{latest.data ? "Go to the latest revision" : "All conversations"}</Link></Button></span></div>
      : <p role="status" className="evaluation-meta">Loading the conversation…</p>}
  </div>;
  return <div ref={page}><LeaveGuard title="Leave this conversation?">
    <Editor key={editor} saved={revision ?? null} latest={latest.data?.version ?? 0} onCreated={id => { editors.current.set(id, editor); }} />
  </LeaveGuard></div>;
}

function Editor({ saved, latest, onCreated }: { saved: ScenarioRevision | null; latest: number; onCreated: (id: string) => void }) {
  const id = useId(), navigate = useNavigate(), queryClient = useQueryClient(), keepWork = useKeepWork(), isCurrent = useIsCurrent(), { notify } = useEvaluationWorkspace();
  const [params, setParams] = useSearchParams(), readOnly = !!saved && saved.version !== latest;
  const [base, setBase] = useState(saved), [draft, setDraft] = useState<ConversationDraft>(() => saved ? draftOf(saved.scenario) : emptyDraft()), [clean, setClean] = useState(draft);
  const [problem, setProblem] = useState(""), [conflict, setConflict] = useState<ScenarioRevision | null>(null), [deleted, setDeleted] = useState(false), [saving, setSaving] = useState(false), [playing, setPlaying] = useState<ScenarioRevision | null>(null), [copying, setCopying] = useState(params.get("from") === "run");
  const alert = useRef<HTMLDivElement>(null), result = useRef<HTMLHeadingElement>(null), playButton = useRef<HTMLButtonElement>(null), saveButton = useRef<HTMLButtonElement>(null), unanswered = useRef<{ signature: string; key: string } | null>(null);
  const contents = ({ name, turns }: ConversationDraft) => ({ name, turns: turns.map(({ user, mode, reply, checks }) => ({ user, mode, reply, checks: checks.map(check => check.rule) })) });
  const { unfinished, report } = useUnfinishedFields(), root = useRef<HTMLDivElement>(null);
  const dirty = !readOnly && (unfinished || !same(contents(draft), contents(clean)));
  useUnsavedWork(dirty, "changes to this conversation", BELONGS);
  // Another tab may have saved a newer revision. Without unsaved work there is nothing to ask about.
  useEffect(() => {
    if (!saved || !base || saved.hash === base.hash && saved.version === base.version || saved.scenarioId === base.scenarioId && saved.version < base.version || dirty || saving || conflict) return;
    // The turns keep their identity, so the field with the cursor stays.
    const read = draftOf(saved.scenario), next = { ...read, turns: read.turns.map((turn, index) => ({ ...turn, id: draft.turns[index]?.id ?? turn.id })) };
    setBase(saved); setDraft(next); setClean(next); setAdopted(saved.version);
  }, [saved, base, draft, dirty, saving, conflict]);

  // The turn or the check that had the cursor may not exist in the newer revision.
  const [adopted, setAdopted] = useState(0);
  useEffect(() => { if (adopted && document.activeElement === document.body) saveButton.current?.focus(); }, [adopted]);
  const change = (next: ConversationDraft) => { setProblem(""); setDraft(next); };
  // An effect, because after a request the alert can appear later than the next frame.
  const [alerts, setAlerts] = useState(0), pointOut = () => setAlerts(count => count + 1);
  useEffect(() => { if (alerts) alert.current?.focus(); }, [alerts]);
  const showProblem = (message: string) => { setProblem(message); pointOut(); };
  /** Typing goes on while a save runs, so only the draft that was sent is marked as saved. */
  async function save(over = base): Promise<ScenarioRevision | null> {
    if (saving) return null;
    notify("");
    if (!dirty && base && over === base) return stillThere(base);
    const loose = root.current?.querySelector<HTMLElement>("[data-unfinished]");
    if (loose) {
      const turn = Number(loose.closest<HTMLElement>("[data-turn]")?.dataset.turn), check = loose.closest<HTMLElement>("[data-check]")?.dataset.check ?? null;
      setProblem(`Turn ${turn + 1}: ${loose.dataset.unfinished!}`);
      // Its form may be closed. The cursor goes to the field, because that is where the answer is.
      setDraft({ ...draft, turns: draft.turns.map((item, index) => index === turn ? { ...item, editing: check } : item) });
      requestAnimationFrame(() => loose.focus());
      return null;
    }
    const sent = draft;
    let scenario: ScenarioV2;
    try { scenario = scenarioOf(sent); }
    catch (cause) {
      if (cause instanceof DraftProblem && cause.check) { const { check, turn } = cause; setDraft({ ...sent, turns: sent.turns.map(item => item.id === turn ? { ...item, editing: check } : item) }); }
      showProblem(cause instanceof DraftProblem ? cause.message : "This conversation cannot be saved."); return null;
    }
    setSaving(true); setProblem(""); setConflict(null); setDeleted(false);
    try {
      const next = over ? await conversationsApi.update(over.scenarioId, over.version, scenario) : await conversationsApi.create(scenario);
      if (!isCurrent()) return null;
      // A read that began before this save would bring the old text back.
      await queryClient.cancelQueries({ queryKey: ["evaluations", "conversation", next.scenarioId] });
      const tidy = settled(sent);
      setBase(next); setClean(tidy); setDraft(current => current === sent ? tidy : current);
      queryClient.setQueryData(["evaluations", "conversation", next.scenarioId], next);
      void queryClient.invalidateQueries({ queryKey: ["evaluations", "conversations"] });
      if (!over) {
        onCreated(next.scenarioId);
        keepWork(() => void navigate(conversationPath(next.scenarioId), { replace: true, state: { keepControlFocus: true } }));
      }
      return next;
    } catch (cause) {
      if (!isCurrent()) return null;
      if (over && cause instanceof ApiError && cause.status === 409) {
        const newer = await conversationsApi.scenario(over.scenarioId).catch(() => null);
        if (isCurrent() && newer) { setConflict(newer); queryClient.setQueryData(["evaluations", "conversation", newer.scenarioId], newer); pointOut(); return null; }
      }
      if (over && cause instanceof ApiError && cause.status === 404) { setDeleted(true); pointOut(); return null; }
      if (isCurrent()) showProblem(`${ended(cause instanceof Error ? cause.message : "The conversation could not be saved.")} Your changes are still here.`);
      return null;
    } finally { if (isCurrent()) setSaving(false); }
  }
  // The person can go on writing and saving while a read runs.
  const latestState = useRef({ base, dirty });
  latestState.current = { base, dirty };
  /** With nothing to save, the page must still not claim that a conversation is there which was changed or deleted elsewhere. */
  async function stillThere(shown: ScenarioRevision): Promise<ScenarioRevision | null> {
    try {
      const newest = await conversationsApi.scenario(shown.scenarioId);
      if (!isCurrent()) return null;
      const now = latestState.current;
      if (now.dirty) return null;
      if (now.base && newest.version <= now.base.version) return now.base;
      queryClient.setQueryData(["evaluations", "conversation", newest.scenarioId], newest);
      notify(`Revision ${newest.version} was saved somewhere else. It is shown now.`);
    } catch (cause) {
      if (!isCurrent()) return null;
      if (cause instanceof ApiError && cause.status === 404) { setDeleted(true); pointOut(); }
      else showProblem(cause instanceof Error ? cause.message : "The conversation could not be read.");
    }
    return null;
  }
  async function saveOnly(over = base) {
    // The button of a question goes away with it.
    if (over !== base) saveButton.current?.focus();
    const nothing = !dirty && !!base && over === base, next = await save(over);
    if (next && !nothing) notify(`Saved as revision ${next.version}.`, conversationPath(next.scenarioId));
  }
  const presses = useRef({ open: false, last: 0 });
  async function openPlay() {
    // A second press adds nothing, unless there is something new to save.
    if (presses.current.open && !dirty) return;
    const press = ++presses.current.last;
    presses.current.open = true;
    const next = await save();
    if (press !== presses.current.last) return;
    presses.current.open = false;
    if (next) setPlaying(next);
    else if (!dirty && latestState.current.dirty) notify("You changed the script. Save it before you play it.");
  }
  function takeNewer(newer: ScenarioRevision) {
    const next = draftOf(newer.scenario);
    setBase(newer); setDraft(next); setClean(next); setConflict(null);
    requestAnimationFrame(() => saveButton.current?.focus());
  }
  // The clear itself opens the list and removes earlier messages, so this one waits for it.
  useRunPhantomEvent("clear", () => { if (dirty) setTimeout(() => notify("The workspace was cleared. The conversation you were writing was removed.", CONVERSATIONS_PATH)); });
  useRegisterShortcuts([{ id: "conversation-save", keys: "mod+s", description: "Save the conversation", scope: "Conversation", allowInInputs: true, when: () => !readOnly, handler: event => { event.preventDefault(); void saveOnly(); } }], [readOnly]);

  const history = usePolledQuery({ queryKey: ["evaluations", "conversation-history", base?.scenarioId], queryFn: ({ signal }) => conversationsApi.history(base!.scenarioId, signal), enabled: !!base, retry: false, refetchInterval: HISTORY_REFRESH_MS, refetchOnWindowFocus: true });
  const selected = params.get("play") ?? history.data?.items[0]?.id ?? "", play = usePlay(selected);
  const show = useCallback((run: ConversationRecord) => {
    queryClient.setQueryData(playKey(run.id), run);
    void queryClient.invalidateQueries({ queryKey: ["evaluations", "conversation-history"] });
    setPlaying(null);
    setParams(current => { const next = new URLSearchParams(current); next.set("play", run.id); return next; }, { replace: true, state: { keepControlFocus: true } });
  }, [queryClient, setParams]);
  async function find(): Promise<ConversationRecord | null> {
    const before = history.data?.items[0]?.id, { data } = await history.refetch(), latestRun = data?.items[0];
    return latestRun && latestRun.id !== before ? conversationsApi.run(latestRun.id) : null;
  }

  return <UnfinishedText.Provider value={report}><div ref={root} className="evaluation-workspace conversation-page">
    <PageHeader className="evaluation-header" eyebrow={<Link to={CONVERSATIONS_PATH}>Conversations</Link>} title={base?.scenario.name ?? "New conversation"}
      actions={<>
        {!base && <Button variant="outline" onClick={() => setCopying(true)}>Start from a captured run</Button>}
        {base && <Button variant="outline" onClick={() => { downloadConversation(readOnly ? saved.scenario : base.scenario); notify(dirty ? `The file has revision ${base.version}, without your unsaved changes.` : ""); }}><Download aria-hidden="true" />Download file</Button>}
        {/* Never disabled, because a disabled button drops the focus of someone who just pressed it. */}
        {!readOnly && <Button ref={saveButton} variant="outline" className="conversation-save" aria-disabled={saving || !!base && !dirty} onClick={() => { if (!saving && (!base || dirty)) void saveOnly(); }}><Save aria-hidden="true" />{saving ? "Saving…" : base && !dirty ? "Saved" : "Save"}</Button>}
        <Button ref={playButton} disabled={saving || !!play.run && isPlaying(play.run)} onClick={() => readOnly ? setPlaying(saved) : void openPlay()}><Play aria-hidden="true" />{dirty || !base ? "Save and play" : "Play conversation"}</Button>
      </>} />
    <WorkspaceNotice />
    {problem && <div ref={alert} tabIndex={-1} role="alert" className="evaluation-alert"><span>{problem}</span></div>}
    {conflict && base && <div ref={alert} tabIndex={-1} role="alert" className="evaluation-alert"><span>Revision {conflict.version} was saved somewhere else. Your changes are still here, but they are not saved.</span>
      <span className="flex flex-wrap gap-2"><Button size="sm" variant="outline" onClick={() => void saveOnly(conflict)}>Save mine as revision {conflict.version + 1}</Button>
        <Button size="sm" variant="destructive-outline" onClick={() => takeNewer(conflict)}>Discard mine and load revision {conflict.version}</Button></span></div>}
    {deleted && <div ref={alert} tabIndex={-1} role="alert" className="evaluation-alert"><span>This conversation was deleted somewhere else. {dirty ? "Your changes are still here, but they are not saved." : "This page holds the last copy."}</span>
      <Button size="sm" variant="outline" onClick={() => void saveOnly(null)}>Save as a new conversation</Button></div>}
    {readOnly && <div className="evaluation-notice"><span>You are viewing revision {saved.version}. The latest is {latest}.</span><Link to={conversationPath(saved.scenarioId)}>Go to latest</Link></div>}
    {play.run && <button type="button" className="conversation-jump" onClick={() => { result.current?.focus({ preventScroll: true }); result.current?.closest("section")?.scrollIntoView({ block: "start" }); }}><Mark name={playMark(play.run)} /><span>{base && play.run.scenario && play.run.scenario.version !== base.version ? `Revision ${play.run.scenario.version}, not the latest` : dirty && play.run.scenario ? `Revision ${play.run.scenario.version}, before your changes` : "See the result"}</span></button>}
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
        {!!history.data?.unreadable && <p className="evaluation-meta">{plural(history.data.unreadable, "saved result")} could not be read.</p>}
        {selected ? <><RunProblem play={play} />
          {play.run && <>
            <p className="evaluation-meta conversation-context">Revision {play.run.scenario?.version} with {play.run.endpointName}, {ago(play.run.createdAt)}{base && play.run.scenario && play.run.scenario.version !== base.version && !readOnly ? ". The script has changed since." : ""}</p>
            <Transcript key={play.run.id} run={play.run} onStop={play.stop} stopping={play.stopping} /></>}</>
          : !history.isLoading && !history.error && <div className="conversation-idle"><p>Not played yet</p><p className="evaluation-meta">Play it to see what your agent really says and which tools it runs. Each turn is sent only after the one before it passed.</p></div>}
      </section>
    </div>
    {playing && <PlayDialog revision={playing} onClose={() => setPlaying(null)} onStarted={show} returnFocus={() => playButton.current} resultFocus={() => result.current} unanswered={unanswered} find={find} />}
    {copying && <CopyDialog dirty={dirty} onClose={() => setCopying(false)} onCopied={next => { change({ ...next, name: draft.name }); setCopying(false); }} returnFocus={() => root.current?.querySelector<HTMLElement>("section input")} />}
  </div></UnfinishedText.Provider>;
}

/** The saved revision, never the unsaved draft, so that the file is what a play of this revision checks. */
function downloadConversation(scenario: ScenarioV2): void {
  const name = scenario.name.normalize("NFKD").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase() || "conversation";
  const url = URL.createObjectURL(new Blob([`${JSON.stringify(scenario, null, 2)}\n`], { type: "application/json" })), anchor = document.createElement("a");
  anchor.href = url; anchor.download = `${name}.json`; anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function CopyDialog({ dirty, onClose, onCopied, returnFocus }: { returnFocus: () => HTMLElement | null | undefined; dirty: boolean; onClose: () => void; onCopied: (draft: ConversationDraft) => void }) {
  const [runId, setRunId] = useState(""), [busy, setBusy] = useState(false), [error, setError] = useState(""), [asking, setAsking] = useState(false), problem = useRef<HTMLParagraphElement>(null), request = useRef<AbortController | null>(null), focus = useReturnFocus(returnFocus);
  useEffect(() => () => request.current?.abort(), []);
  // The button that was pressed is disabled while it copies, which drops its focus.
  useEffect(() => { if (error) problem.current?.focus(); }, [error]);
  async function copy() {
    const controller = request.current = new AbortController(); setBusy(true); setError("");
    try { const draft = draftFromCaptures(await evaluationsApi.scenarioTurns(runId.trim(), controller.signal)); if (!controller.signal.aborted) onCopied(draft); }
    catch (cause) { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "The messages could not be copied."); }
    finally { if (!controller.signal.aborted) setBusy(false); }
  }
  return <><Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent title="Start from a captured run" description="Copies what the user said in each turn. You decide what your agent should answer, because the captured answers may be wrong." className="conversation-dialog evaluation-dialog-body max-w-[640px]" onOpenAutoFocus={focus.capture} onCloseAutoFocus={focus.restore}>
      <div className="mt-5 grid gap-4"><ScenarioRunPicker value={runId} busy={busy} onChange={value => { setError(""); setRunId(value); }} onStart={() => { if (dirty) setAsking(true); else void copy(); }} action={null} />
        {error && <p ref={problem} tabIndex={-1} role="alert" className="evaluation-alert">{error}</p>}</div>
    </DialogContent></Dialog>
    <ConfirmDialog open={asking} title="Replace what you wrote?" description="The copied messages take its place." confirmLabel="Replace" onOpenChange={setAsking} onConfirm={() => { void copy(); }} /></>;
}
