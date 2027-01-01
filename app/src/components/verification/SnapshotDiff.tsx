import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Field, Select } from "./PredicateEditor";
import { Meta } from "../ui/typography";
import { dangerText, emptyNote, fine, inset, lede, panel, SectionHead, summary, warningNote, warningText, well } from "./section";
import { cn } from "@/lib/utils";
import { verificationApi } from "../../api/verification";
import { compactTree } from "../../../../src/verification/compact-tree";
import type { SavedSemanticSnapshot, SnapshotDiffResult } from "../../../../src/verification/snapshot-contract";
import { clockWithSeconds, fullTime } from "../../utils/dates";

function capturedDate(timestamp: number): { label: string; short: string; iso?: string } {
  const date = new Date(timestamp);
  return Number.isFinite(date.getTime()) ? { label: fullTime(timestamp), short: clockWithSeconds(timestamp), iso: date.toISOString() } : { label: "Timestamp outside display range", short: "Timestamp outside display range" };
}
function SnapshotTree({ snapshot }: { snapshot: SavedSemanticSnapshot }) {
  const captured = capturedDate(snapshot.capturedAt);
  return <article aria-label={`Captured tree: ${snapshot.name}`} className={cn(inset, "rp-fade-rise space-y-3")}>
    <h3 className="break-words text-[14px] font-semibold text-rp-ink">{snapshot.name}</h3>
    <p className="rp-meta break-all">{snapshot.origin} · {snapshot.source === "paired-sdk" ? "Paired SDK" : "Imported evidence"}</p>
    <p className="rp-meta break-words"><time dateTime={captured.iso}>{captured.label}</time> · Connection generation {snapshot.connectionGeneration ?? "unavailable on import"} · Document {snapshot.tree.documentGeneration.slice(0, 8)}</p>
    <p className={fine}>{snapshot.tree.availability === "complete" ? "Complete within the visible observable scope." : `Partial capture: ${snapshot.tree.coverage.reasons.join(", ") || "some observations unavailable"}.`} Closed shadow roots are unobservable. Open shadow roots: {snapshot.tree.coverage.openShadowRoots}; same-origin frames: {snapshot.tree.coverage.sameOriginFrames}; inaccessible frames: {snapshot.tree.coverage.inaccessibleFrames}.</p>
    {!!snapshot.tree.coverage.unread.length && <ul className="text-[12px] text-rp-warning">{snapshot.tree.coverage.unread.map((entry, index) => <li key={index} className="break-words">{entry.tag}: {entry.reason}</li>)}</ul>}
    <div role="region" aria-label={`Semantic tree rows: ${snapshot.name}`} tabIndex={0} className={cn(well, "max-h-72")}>
      {snapshot.tree.nodes.length ? <ol className="space-y-1.5 text-[12px] leading-5 text-rp-ink">{compactTree(snapshot.tree).map(row => <li key={row.index} className="break-words" style={{ paddingInlineStart: Math.min(row.depth, 8) * 10 }}><span className="rp-num text-rp-index">{row.index + 1}. </span>{row.boundary && <span className="text-rp-ink-muted">[{row.boundary}] </span>}{row.text}{row.partial && <span className="text-rp-warning"> (partial)</span>}</li>)}</ol> : <p className="text-[12px] text-rp-ink-muted">{snapshot.tree.availability === "partial" ? "No semantic nodes retained; this partial capture cannot establish absence." : "No semantic nodes were observed in this captured scope."}</p>}
    </div>
  </article>;
}

export function SnapshotDiff({ sessionId, connected, capable, disabled = false, runId }: { sessionId?: string; connected: boolean; capable: boolean; disabled?: boolean; runId?: string }) {
  const client = useQueryClient();
  const snapshots = useQuery({ queryKey: ["verification", "snapshots", runId], queryFn: () => verificationApi.snapshots(runId) });
  const [name, setName] = useState(""); const [beforeId, setBeforeId] = useState(""); const [afterId, setAfterId] = useState("");
  const [result, setResult] = useState<SnapshotDiffResult | null>(null); const [busy, setBusy] = useState(""); const [notice, setNotice] = useState(""); const [error, setError] = useState("");
  const sequence = useRef(0); const running = useRef<false | "session" | "import">(false); const fileInput = useRef<HTMLInputElement>(null);
  useEffect(() => () => { sequence.current++; running.current = false; }, []);
  const scope = `${sessionId ?? ""}:${connected}:${capable}:${runId ?? ""}`; const currentScope = useRef(scope); currentScope.current = scope;
  // An import needs no session, so one that appears or reconnects meanwhile must not discard its result. The page
  // mounts a new component for each run.
  useEffect(() => { if (running.current === "import") return; sequence.current++; running.current = false; setBusy(""); }, [scope]);
  const saved = snapshots.data ?? []; const before = saved.find(item => item.id === beforeId); const after = saved.find(item => item.id === afterId);
  async function perform(label: string, operation: (current: () => boolean) => Promise<void>, kind: "session" | "import" = "session") {
    if (running.current || disabled) return;
    running.current = kind; const ownedScope = currentScope.current; const ticket = ++sequence.current;
    const current = () => sequence.current === ticket && (kind === "import" || currentScope.current === ownedScope);
    setBusy(label); setError(""); setNotice("");
    try { await operation(current); } catch (cause) { if (current()) setError(cause instanceof Error ? cause.message : "Snapshot operation failed."); }
    finally { if (current()) { running.current = false; setBusy(""); } }
  }
  const refresh = () => client.invalidateQueries({ queryKey: ["verification", "snapshots"] });
  async function capture(current: () => boolean) {
    if (!sessionId || !connected || !capable) return;
    const snapshot = await verificationApi.captureSnapshot(sessionId, name.trim()); if (!current()) return;
    await refresh(); if (!current()) return;
    if (!beforeId) setBeforeId(snapshot.id); else setAfterId(snapshot.id);
    setResult(null); setNotice("Observation saved. Its content IDs describe captured evidence and cannot target live elements.");
  }
  async function remove(id: string, current: () => boolean) {
    await verificationApi.deleteSnapshot(id); if (!current()) return;
    if (beforeId === id) setBeforeId(""); if (afterId === id) setAfterId(""); setResult(null); await refresh(); if (current()) setNotice("Snapshot deleted.");
  }
  async function importFile(file: File) {
    await perform("Importing observations…", async current => {
      if (file.size > 96 * 1024) throw new Error("Choose a snapshot transfer no larger than 96 KiB.");
      const imported = await verificationApi.importSnapshots(JSON.parse(await file.text()), runId); if (!current()) return;
      await refresh(); if (!current()) return;
      setBeforeId(imported[0].id); setAfterId(imported[1]?.id ?? ""); setResult(null); setNotice("Evidence imported with new local IDs. No application session or live authority was created.");
    }, "import");
  }
  async function exportSelected(current: () => boolean) {
    const ids = [...new Set([beforeId, afterId].filter(Boolean))]; const artifact = await verificationApi.exportSnapshots(ids); if (!current()) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(artifact, null, 2)], { type: "application/json" }));
    const link = document.createElement("a"); link.href = url; link.download = "runphantom-semantic-snapshots.json"; link.click(); setTimeout(() => URL.revokeObjectURL(url), 0);
    setNotice("Captured observations exported. Local session, run and connection authority are excluded.");
  }
  return <section aria-labelledby="snapshot-diff-heading" className={cn(panel, "space-y-5")}>
    <div className="space-y-3"><SectionHead eyebrow="Compare / Semantic tree" title="Semantic snapshots" id="snapshot-diff-heading" aside={snapshots.isSuccess ? <Meta>{saved.length}/100 saved</Meta> : undefined} /><p className={lede}>Save what the page shows (roles, names and text) and compare two saves to see what changed. A difference shows what changed, not which action caused it.</p></div>
    <fieldset disabled={!!busy || disabled || !connected || !capable} className="grid items-start gap-4 sm:grid-cols-[minmax(0,1fr)_auto]">
      <div className="min-w-0"><Field label="Snapshot name"><Input value={name} maxLength={128} onChange={event => setName(event.target.value)} placeholder="Before checkout" /></Field></div>
      <Button className="sm:mt-6" disabled={!name.trim()} onClick={() => void perform("Capturing observation…", capture)}>Capture snapshot</Button>
    </fieldset>
    {(!connected || !capable) && <p className={warningNote}>{!connected ? "Connect an app to capture a new observation. Saved evidence remains available." : "This runtime has no semantic tree capability. Reconnect with the current SDK to capture."}</p>}
    <fieldset disabled={!!busy || disabled} className="space-y-4 border-t border-rp-line-muted pt-5">
      <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label="Before snapshot"><Select aria-label="Before snapshot" value={beforeId} onChange={event => { setBeforeId(event.target.value); setResult(null); }}><option value="">Choose baseline</option>{saved.map(item => <option key={item.id} value={item.id}>{item.name} · {capturedDate(item.capturedAt).short}</option>)}</Select></Field>
        <Field label="After snapshot"><Select aria-label="After snapshot" value={afterId} onChange={event => { setAfterId(event.target.value); setResult(null); }}><option value="">Choose observation</option>{saved.map(item => <option key={item.id} value={item.id}>{item.name} · {capturedDate(item.capturedAt).short}</option>)}</Select></Field>
      </div>
      <div className="flex flex-wrap gap-2"><Button disabled={!before || !after} onClick={() => void perform("Comparing observations…", async current => { const compared = await verificationApi.compareSnapshots(beforeId, afterId); if (current()) { setResult(compared); setNotice("Comparison complete within the captured scope."); } })}>Compare snapshots</Button><Button variant="outline" disabled={!before && !after} onClick={() => void perform("Exporting observations…", exportSelected)}>Export selected snapshots</Button><Button variant="outline" onClick={() => fileInput.current?.click()}>Import snapshots</Button><Button variant="ghost" onClick={() => void perform("Refreshing saved observations…", async current => { await refresh(); if (current()) setNotice("Saved observations refreshed."); })}>Refresh snapshots</Button></div>
      <input ref={fileInput} type="file" accept="application/json,.json" aria-label="Snapshot transfer file" className="sr-only" onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void importFile(file); }} />
    </fieldset>
    <div role="status" aria-live="polite" className="text-[13px] text-rp-ink-muted">{busy || notice}</div>
    {(error || snapshots.error) && <p role="alert" className={dangerText}>{error || (snapshots.error instanceof Error ? snapshots.error.message : "Saved snapshots unavailable.")}</p>}
    {snapshots.isLoading ? <p className="text-[13px] text-rp-ink-muted">Loading saved observations…</p> : !saved.length ? <p className={emptyNote}>No saved snapshots. Capture an observation or import a snapshot transfer.</p> : <details className="rounded-md border border-rp-line px-4 py-2"><summary className={cn(summary, "flex min-h-9 items-center")}>Saved observations ({saved.length}/100)</summary><ul className="mt-1 max-h-60 divide-y divide-rp-line-muted overflow-auto border-t border-rp-line-muted text-[13px]">{saved.map(item => <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 py-2"><span className="min-w-0 flex-1 break-words text-rp-ink">{item.name} · {item.tree.availability} · {item.source === "paired-sdk" ? "Paired SDK" : "Imported evidence"}<span className="rp-meta block break-all">{item.origin}</span></span><Button variant="ghost" size="sm" disabled={!!busy || disabled} aria-label={`Delete snapshot ${item.name}`} onClick={() => void perform("Deleting snapshot…", current => remove(item.id, current))}>Delete</Button></li>)}</ul></details>}
    {(before || after) && <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2">{before && <SnapshotTree snapshot={before} />}{after && after.id !== before?.id && <SnapshotTree snapshot={after} />}</div>}
    {before && after && before.tree.documentGeneration !== after.tree.documentGeneration && <p className={warningNote}>Different documents were captured. Content equality does not establish live element identity.</p>}
    {result && <article aria-label="Semantic snapshot comparison" className="rp-fade-rise space-y-3 border-t border-rp-line-muted pt-5">
      <h3 className="rp-subsection-title">{result.change === "no-observed-changes" ? "No observed semantic changes in the captured scope" : result.change === "observed-changes" ? "Observed semantic changes" : "Comparison unavailable"}</h3>
      <p className="rp-num text-[12px] leading-[1.7] text-rp-ink">{result.counts.additions ?? "Unknown"} additions · {result.counts.removals ?? "Unknown"} removals · {result.counts.matched ?? "Unknown"} matched · {result.counts.incomparableBefore ?? "Unknown"}/{result.counts.incomparableAfter ?? "Unknown"} incomparable before/after. {result.orderChanged === true ? "Represented order changed." : ""} Duplicates are counted separately.</p>
      {result.availability !== "complete" && <p className={warningNote}>Partial or unavailable comparison. {result.reasons.join(". ")}</p>}
      <p className={fine}>Ordered display edits can differ from the multiset counts. No action or cause is inferred.</p>
      <div role="region" aria-label="Snapshot diff rows" tabIndex={0} className={cn(well, "max-h-72")}><ol className="space-y-1.5 font-mono text-[12px] leading-5 text-rp-ink">{result.rows.map((row, index) => <li key={index} className="break-words"><span className={row.kind === "insert" ? "text-rp-success" : row.kind === "delete" ? "text-rp-danger" : "text-rp-ink-muted"}>{row.kind === "insert" ? "+ Insert" : row.kind === "delete" ? "− Remove" : "= Equal"} </span>{row.text}</li>)}</ol></div>
      {!!result.limits.omittedRows && <p className={warningText}>{result.limits.omittedRows} ordered rows omitted by the display budget.</p>}
    </article>}
  </section>;
}
