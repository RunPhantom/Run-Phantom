import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useBlocker, useSearchParams } from "react-router-dom";
import { ArrowLeft, Plus, Download, Trash2, CheckCircle2 } from "lucide-react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { PageHeader } from "../ui/typography";
import { useDialogFocus } from "../../hooks/use-dialog-focus";
import type { PromptClient, PromptCapabilities, PromptRevision, PromptSummary, PromptHistoryEntry, PromptPage, PromptCompilation, PromptExport } from "./client";
import "./prompt-workspace.css";
import { ago } from "../../utils/helpers";
import { Comparison } from "./Comparison";

type Confirmation = { title: string; message: string; action: () => void; destructive?: boolean };
/** What only the local workspace offers. A shared project has no datasets or prompt runs of its own. */
export interface PromptTools {
  dataset: (props: { source: PromptRevision; unsaved: boolean; runId: string | null; onRun: (id: string | null, replace?: boolean) => void }) => ReactNode;
  revisions: (props: { source: PromptRevision; history: PromptHistoryEntry[]; onRunDataset: () => void }) => ReactNode;
  checks: (comparisonId: string) => ReactNode;
}
type View = "models" | "dataset" | "revisions";
type Place = { prompt?: string; revision?: number; new?: true; view?: View | null; run?: string | null };
export function PromptWorkspace({ client, canEdit, canDelete, scopeLabel, tools }: { client: PromptClient; canEdit: boolean; canDelete: boolean; scopeLabel: string; tools?: PromptTools }) {
  const [params, setParams] = useSearchParams(), selected = params.get("prompt"), pinned = Number(params.get("revision")) || null, creating = !selected && params.has("new"), openView = params.get("view");
  const view = openView === "models" || tools && (openView === "dataset" || openView === "revisions") ? openView : null, place = `${selected ?? ""}:${pinned ?? ""}:${creating}`;
  const [capabilities, setCapabilities] = useState<PromptCapabilities | null>(null), [items, setItems] = useState<PromptSummary[]>([]), [cursor, setCursor] = useState<string | null>(null);
  const [source, setSource] = useState<PromptRevision | null>(null), [history, setHistory] = useState<PromptHistoryEntry[]>([]), [head, setHead] = useState(0);
  const [name, setName] = useState(""), [template, setTemplate] = useState(""), [variables, setVariables] = useState<Record<string, string>>({}), [compiled, setCompiled] = useState<PromptCompilation | null>(null);
  const [error, setError] = useState(""), [notice, setNotice] = useState(""), [busy, setBusy] = useState(false), [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const lifetime = useRef(new AbortController()), working = useRef(false), operation = useRef(crypto.randomUUID()), selection = useRef(0), dialog = useRef<HTMLDivElement>(null), moving = useRef(false), shown = useRef("::false"), arriving = useRef(false), landing = useRef<string | null>(null), pressed = useRef<HTMLElement | null>(null), here = useRef(place); here.current = place;
  const dirty = name !== (source?.name ?? "") || template !== (source?.template ?? "");
  const blocker = useBlocker(({ currentLocation, nextLocation }) => dirty && !moving.current && (currentLocation.pathname !== nextLocation.pathname
    || ["prompt", "revision", "new"].some(key => new URLSearchParams(currentLocation.search).get(key) !== new URLSearchParams(nextLocation.search).get(key))));
  /** Our own moves have already asked about unsaved changes. */
  const go = useCallback((next: Place, replace = false) => {
    moving.current = true; if ("prompt" in next || "new" in next || !Object.keys(next).length) arriving.current = !replace;
    try {
      setParams(current => {
        const result = new URLSearchParams("prompt" in next || "new" in next || !Object.keys(next).length ? {} : current);
        for (const key of ["prompt", "revision", "view", "run"] as const) if (key in next) { const value = next[key]; if (value) result.set(key, String(value)); else result.delete(key); }
        if (next.new) result.set("new", "1");
        return result;
      }, { replace, preventScrollReset: true });
    } finally { moving.current = false; }
  }, [setParams]);
  useDialogFocus(confirmation !== null || blocker.state === "blocked", dialog, () => { setConfirmation(null); if (blocker.state === "blocked") blocker.reset(); });
  useEffect(() => {
    const controller = lifetime.current;
    return () => { controller.abort(); };
  }, []);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => { if (dirty) { event.preventDefault(); event.returnValue = ""; } };
    window.addEventListener("beforeunload", warn); return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  const perform = useCallback(async (work: () => Promise<void>) => {
    if (working.current) return; working.current = true; pressed.current = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null; setBusy(true); setError(""); setNotice("");
    try { lifetime.current.signal.throwIfAborted(); await work(); lifetime.current.signal.throwIfAborted(); }
    catch (cause) {
      if (!lifetime.current.signal.aborted && !(cause instanceof DOMException && cause.name === "AbortError")) {
        setError(cause instanceof Error ? cause.message : "Prompt request failed.");
        if (cause && typeof cause === "object" && "status" in cause && [401, 403].includes(Number(cause.status))) { setSource(null); setCompiled(null); setVariables({}); setName(""); setTemplate(""); setItems([]); setHistory([]); setCapabilities(null); }
      }
    } finally { working.current = false; if (!lifetime.current.signal.aborted) setBusy(false); }
  }, []);
  const request = useCallback(<T,>(path: string, options: { method?: string; body?: unknown } = {}) => client.request<T>(path, { ...options, signal: lifetime.current.signal }), [client]);
  const refresh = useCallback(async () => {
    const cap = await request<PromptCapabilities>("/capabilities"), page = await request<PromptPage>("");
    lifetime.current.signal.throwIfAborted(); setCapabilities(cap); setItems(page.items); setCursor(page.cursor);
  }, [request]);
  useEffect(() => { void perform(refresh); }, [perform, refresh]);
  async function load(id: string, wanted: number | null) {
    const ticket = ++selection.current;
    const versions = await request<{ items: PromptHistoryEntry[] }>(`/${id}/history`), currentHead = Math.max(...versions.items.map(item => item.revision)), revision = wanted ?? currentHead;
    const value = await request<PromptRevision>(`/${id}/revisions/${revision}`);
    lifetime.current.signal.throwIfAborted(); if (ticket !== selection.current) return;
    if (value.id !== id || value.revision !== revision) throw new Error("The prompt does not match the selected revision.");
    setSource(value); setHead(currentHead); setName(value.name); setTemplate(value.template); setHistory(versions.items); setVariables({}); setCompiled(null); operation.current = crypto.randomUUID();
  }
  // The address decides what is open, so a link, a reload and the Back button all lead to the same place.
  useEffect(() => {
    // Saving opens the new place by itself, and the address follows a moment later.
    if (landing.current !== null) { if (landing.current !== place) return; landing.current = null; shown.current = place; }
    if (!capabilities || busy || shown.current === place) return;
    shown.current = place;
    if (!selected) { reset(); return; }
    if (source?.id === selected && source.revision === (pinned ?? head)) return;
    void perform(() => open(selected));
  });
  // The control that led here is gone, so the reader continues from the title.
  useEffect(() => {
    if (!arriving.current || busy || landing.current !== null || shown.current !== place) return;
    arriving.current = false; const title = document.querySelector<HTMLElement>(".prompt-heading h1");
    if (title) { title.tabIndex = -1; title.focus({ preventScroll: true }); }
  });
  // A control is disabled while its work runs, and the browser then drops the focus.
  useEffect(() => {
    if (busy || working.current || !pressed.current) return;
    const control = pressed.current; pressed.current = null;
    if (document.activeElement === document.body && control.isConnected) control.focus({ preventScroll: true });
  });
  /** Never leaves another prompt on screen under this address. */
  async function open(id: string) { try { await load(id, pinned); } catch (cause) { if (!lifetime.current.signal.aborted) reset(); throw cause; } }
  function afterDiscard(action: () => void) { if (dirty) setConfirmation({ title: "Discard unsaved changes?", message: "Your draft has not been saved as a revision.", action }); else action(); }
  function discard() { if (source) { setName(source.name); setTemplate(source.template); } }
  function edit(value: string, field: "name" | "template") { operation.current = crypto.randomUUID(); if (field === "name") setName(value); else setTemplate(value); }
  async function save() {
    const began = here.current;
    const saved = await request<PromptRevision>(source ? `/${source.id}/revisions` : "", { method: "POST", body: { operationKey: operation.current, name, template, ...(source ? { expectedRevision: head } : {}) } });
    await refresh();
    // Someone who left while this was being saved stays where they are.
    if (here.current === began) await load(saved.id, saved.revision);
    if (here.current !== began) { setNotice(`Revision ${saved.revision} of ${saved.name} saved.`); return; }
    landing.current = `${saved.id}::false`; setNotice(`Revision ${saved.revision} saved.`);
    if (source) go({ revision: undefined }, pinned === null); else go({ prompt: saved.id }, true);
    arriving.current = true;
  }
  function reset() { selection.current++; setSource(null); setName(""); setTemplate(""); setHistory([]); setHead(0); setVariables({}); setCompiled(null); operation.current = crypto.randomUUID(); }
  async function reloadHead() { if (!source) return; await load(source.id, null); landing.current = `${source.id}::false`; go({ revision: undefined }, pinned === null); arriving.current = true; await refresh(); }
  async function compile() {
    if (!source) return;
    const value = await request<PromptCompilation>(`/${source.id}/revisions/${source.revision}/compile`, { method: "POST", body: { variables: Object.fromEntries(source.variableNames.map(key => [key, variables[key] ?? ""])) } });
    if (value.id !== source.id || value.revision !== source.revision || value.templateSha256 !== source.templateSha256) throw new Error("The compiled result does not match the selected revision.");
    setCompiled(value); setNotice(`Compiled revision ${value.revision}.`);
  }
  async function exportRevision() {
    if (!source) return;
    const value = await request<PromptExport>(`/${source.id}/revisions/${source.revision}/export`);
    if (value.prompt.id !== source.id || value.prompt.revision !== source.revision || value.prompt.templateSha256 !== source.templateSha256) throw new Error("The export does not match the selected revision.");
    const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: "application/json" }));
    try { const anchor = document.createElement("a"); anchor.href = url; anchor.download = `prompt-${source.id}-r${source.revision}.json`; anchor.click(); } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
    setNotice(`Exported revision ${source.revision}.`);
  }
  const listed = !selected && !creating && items.length > 0, editing = capabilities !== null && !listed && (!selected || source !== null);
  const disabled = busy || !capabilities, historical = !!source && source.revision !== head;
  const saveBlocker = canEdit && capabilities && !busy && !historical && !dirty ? source ? "Change the name or template to save a new revision." : "Name the prompt and write a template to save it." : null;
  const variableFields = source?.variableNames.map(key => <div className="prompt-field" key={key}><label htmlFor={`prompt-variable-${key}`}>{key}</label><textarea id={`prompt-variable-${key}`} className="prompt-variable" maxLength={4096} value={variables[key] ?? ""} disabled={disabled} onChange={event => { setVariables(previous => ({ ...previous, [key]: event.target.value })); setCompiled(null); }} /></div>);
  return <div className="prompt-workspace" data-testid="prompt-workspace">
    <PageHeader className="prompt-heading" eyebrow="Prompts" title={source ? source.name : creating ? "New prompt" : "Prompts"} description={source ? undefined : "Save templates with variables, keep every revision, and fill in values to see the exact text."} actions={canEdit && (source || listed) ? <Button size="lg" disabled={disabled} onClick={() => afterDiscard(() => go({ new: true }))}><Plus />New prompt</Button> : undefined} />
    <div aria-live="polite" className="prompt-status">{busy ? "Working…" : notice && <><CheckCircle2 size={16} />{notice}</>}</div>
    {error && <div role="alert" className="prompt-error"><p>{error}</p><Button variant="outline" disabled={busy} onClick={() => void perform(async () => { await refresh(); if (selected && !source) await open(selected); })}>Refresh prompts</Button>{source && canEdit && <Button variant="outline" disabled={busy} onClick={() => afterDiscard(() => void perform(reloadHead))}>Load current revision</Button>}</div>}
    {!editing && !listed && busy && <p className="prompt-muted" role="status">{selected ? "Loading the prompt…" : "Loading your prompts…"}</p>}
    {capabilities && !items.length && !selected && !busy && <aside className="prompt-library" aria-label="Saved prompts"><h2>Saved prompts</h2><p className="prompt-muted">No prompts yet. Save your first template to start its history.</p></aside>}
    {listed && <section className="prompt-library" aria-label="Saved prompts"><div className="prompt-section-title"><h2>Saved prompts</h2><span>{items.length}{cursor ? "+" : ""}</span></div>
      <ul>{items.map(item => <li key={item.id}><button type="button" disabled={disabled} onClick={() => go({ prompt: item.id })}><span>{item.name}</span><small>Revision {item.revision}<span aria-hidden="true"> · {ago(item.updatedAt)}</span></small></button></li>)}</ul>
      {cursor && <Button variant="outline" size="lg" disabled={disabled} onClick={() => void perform(async () => { const page = await request<PromptPage>(`?${new URLSearchParams({ cursor })}`); setItems(previous => [...previous, ...page.items.filter(item => !previous.some(old => old.id === item.id))]); setCursor(page.cursor); })}>Load more prompts</Button>}
    </section>}
    {(selected || creating) && (items.length > 0 || !editing) && <Button variant="ghost" size="lg" className="prompt-back" disabled={busy} onClick={() => afterDiscard(() => go({}))}><ArrowLeft />All prompts</Button>}
    {editing && source && <nav className="prompt-tools" aria-label="Work with this prompt">{([[null, "Write"], ["models", "Compare models"], ...(tools ? [["dataset", "Run on a dataset"], ["revisions", "Compare revisions"]] as const : [])] as const).map(([name, label]) => <Button key={label} variant="outline" size="lg" disabled={disabled} aria-current={view === name ? "page" : undefined} onClick={() => go({ view: name, run: null })}>{label}</Button>)}</nav>}
    {editing && (view === null || !source) && <div className="prompt-layout"><section className="prompt-editor" aria-labelledby="prompt-draft-title"><div className="prompt-section-title"><h2 id="prompt-draft-title">{source ? historical ? `Revision ${source.revision}` : "Current revision" : "New template"}</h2>{dirty && <span>Unsaved changes</span>}</div>
      {historical && <p className="prompt-muted">This is a saved historical revision. Load the current revision before editing.</p>}
      <label className="prompt-field">Prompt name<Input maxLength={256} value={name} disabled={disabled || !canEdit || historical} onChange={event => edit(event.target.value, "name")} placeholder="For example, release review" /></label>
      <div className="prompt-field"><label htmlFor="prompt-template">Template</label><textarea id="prompt-template" maxLength={32768} value={template} disabled={disabled || !canEdit || historical} spellCheck={false} onChange={event => edit(event.target.value, "template")} placeholder={'Review {{topic}}.\nWrite a concise explanation.'} /></div>
      <p className="prompt-muted">Use <code>{"{{variable_name}}"}</code> for a variable. Saved revisions are immutable. Keep credentials out of names, templates and values.</p>
      <div className="prompt-actions">{canEdit && <Button size="lg" disabled={disabled || !dirty || historical} aria-describedby={saveBlocker ? "prompt-save-reason" : undefined} onClick={() => void perform(save)}>{source ? "Save new revision" : "Save prompt"}</Button>}{source && <Button variant="outline" size="lg" disabled={disabled} onClick={() => void perform(exportRevision)}><Download />Export revision {source.revision}</Button>}{source && historical && <Button variant="outline" size="lg" disabled={disabled} onClick={() => afterDiscard(() => void perform(reloadHead))}>Load current revision</Button>}{saveBlocker && <p id="prompt-save-reason" className="prompt-save-reason">{saveBlocker}</p>}</div>
      {source && <section className="prompt-history" aria-label="Prompt history"><h3>Revision history</h3><div>{history.map(entry => <Button key={entry.revision} size="lg" variant={entry.revision === source.revision ? "default" : "outline"} disabled={disabled} aria-pressed={entry.revision === source.revision} onClick={() => afterDiscard(() => { discard(); go({ revision: entry.revision === head ? undefined : entry.revision }); })}>Revision {entry.revision}</Button>)}</div><details><summary>Fingerprint of revision {source.revision}</summary><code>SHA-256 {source.templateSha256}</code></details></section>}
    </section><section className="prompt-preview" aria-labelledby="prompt-preview-title"><div className="prompt-section-title"><h2 id="prompt-preview-title">Fill in variables</h2></div>
      {!source ? <p className="prompt-muted">Save or select a prompt, then fill in its variables to see the exact text it produces.</p> : <><p className="prompt-muted">Compiles revision {source.revision}. {dirty ? "Unsaved changes are excluded." : "Variables are inserted once as plain text."}</p>{variableFields}<Button variant="outline" size="lg" disabled={disabled} onClick={() => void perform(compile)}>Compile revision {source.revision}</Button></>}
      {compiled && <div className="prompt-output"><p>Compiled revision {compiled.revision}</p><pre data-testid="prompt-compiled">{compiled.compiled}</pre></div>}
    </section></div>}
    {editing && source && <>
      {view === "models" && <Comparison client={client} source={source} variables={variables} canEdit={canEdit} canDelete={canDelete} scopeLabel={scopeLabel} checks={tools?.checks} keysPath={tools && "/settings#keys"}>{variableFields}</Comparison>}
      {view === "dataset" && tools?.dataset({ source, unsaved: dirty, runId: params.get("run"), onRun: (run, replace) => { if (selected === source.id) go({ run }, replace); } })}
      {view === "revisions" && tools?.revisions({ source, history, onRunDataset: () => go({ view: "dataset" }) })}</>}
    {capabilities && (editing || listed) && canDelete && (source || items.length > 0) && <footer className="prompt-management"><h2>Manage prompt content</h2><p>Removal permanently deletes template content. Other captured work remains available.</p><div className="prompt-actions">{source && <Button variant="destructive-outline" size="lg" disabled={disabled} onClick={() => setConfirmation({ title: "Remove this prompt?", message: "All of this prompt’s revision content will be permanently removed. Retrying an old save cannot recreate this prompt.", destructive: true, action: () => void perform(async () => { await request(`/${source.id}?expectedRevision=${head}`, { method: "DELETE" }); reset(); go({}, true); arriving.current = true; await refresh(); setNotice("Prompt removed."); }) })}><Trash2 />Remove prompt</Button>}{items.length > 0 && <Button variant="destructive-outline" size="lg" disabled={disabled} onClick={() => setConfirmation({ title: "Clear all prompt content?", message: "This permanently removes every prompt and every saved revision in this scope, and releases reserved prompt capacity. This cannot be undone. Other captured work is retained.", destructive: true, action: () => void perform(async () => { await request("/clear", { method: "POST", body: { expectedGeneration: capabilities.generation, operationKey: crypto.randomUUID() } }); reset(); go({}, true); await refresh(); setNotice("All prompt content removed."); }) })}>Clear all prompts</Button>}</div></footer>}
    {(confirmation || blocker.state === "blocked") && <div className="prompt-dialog-shade"><div ref={dialog} role="alertdialog" aria-modal="true" aria-labelledby="prompt-confirm-title" aria-describedby="prompt-confirm-description" className="prompt-dialog"><h2 id="prompt-confirm-title">{confirmation?.title ?? "Leave unsaved changes?"}</h2><p id="prompt-confirm-description">{confirmation?.message ?? "Your draft has not been saved. Leave this page and discard it?"}</p><div className="prompt-actions"><Button variant="outline" size="lg" onClick={() => { setConfirmation(null); if (blocker.state === "blocked") blocker.reset(); }}>Keep working</Button><Button size="lg" variant={confirmation?.destructive ? "destructive" : "default"} onClick={() => { const action = confirmation?.action; setConfirmation(null); if (action) action(); else if (blocker.state === "blocked") blocker.proceed(); }}>{confirmation?.destructive ? "Permanently remove" : "Discard changes"}</Button></div></div></div>}
  </div>;
}
