import { useEffect, useRef, useState, type RefObject } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import * as Panel from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import type { FixCheckView, FixLoopOverview } from "../../../../src/evaluations/fix-loop-protocol";
import { ApiError } from "../../api/request";
import { fixLoopApi } from "../../api/fix-loop";
import { useRunPhantomEvent } from "../../hooks/use-runphantom-ws";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { FixCheckResult } from "./FixCheckResult";
import { draftFrom, EMPTY_DRAFT, FixCheckSetup, type SetupDraft } from "./FixCheckSetup";
import { StatusMark } from "./parts";
import { VERDICT_STATUS, when } from "./words";

const POLL_MS = 1000;
export const overviewKey = (runId: string) => ["fix-loop", "overview", runId] as const;
const checkKey = (id: string) => ["fix-loop", "check", id] as const;

const REFRESH_MS = 1500;

export function useFixLoopOverview(runId: string) {
  const client = useQueryClient(), waiting = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(waiting.current), []);
  // Everything that this page knows was removed with the workspace. A reset also redraws what is on screen.
  useRunPhantomEvent("clear", () => { void client.resetQueries({ queryKey: ["fix-loop"] }); });
  // Steps that arrive late can take an answer back, so an answer on screen is asked for again. Many arrivals become one request.
  useRunPhantomEvent("spans", () => {
    if (!client.getQueryData<FixLoopOverview>(overviewKey(runId))?.checks.length) return;
    waiting.current ??= setTimeout(() => { waiting.current = undefined; void client.invalidateQueries({ queryKey: overviewKey(runId) }); void client.invalidateQueries({ queryKey: ["fix-loop", "check"] }); }, REFRESH_MS);
  });
  return useQuery({ queryKey: overviewKey(runId), queryFn: ({ signal }) => fixLoopApi.overview(runId, signal), retry: false, refetchOnWindowFocus: true,
    refetchInterval: query => query.state.data?.checks.some(check => check.status === "running") ? POLL_MS * 2 : false });
}

/** A panel beside the run, so the evidence stays in view. `returnTo` gets the focus back when it closes. */
export function FixCheckPanel({ runId, runFailed, open, onOpenChange, returnTo, onLeave }: { runId: string; runFailed: boolean; open: boolean; onOpenChange: (open: boolean) => void; returnTo: RefObject<HTMLElement | null>; onLeave: () => void }) {
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  return <Panel.Root open={open} onOpenChange={onOpenChange}><Panel.Portal>
    <Panel.Overlay className="fixed inset-0 z-50 bg-[color:var(--rp-scrim-soft)] data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0 motion-reduce:!animate-none" />
    <Panel.Content onCloseAutoFocus={event => { event.preventDefault(); returnTo.current?.focus(); }} className="fixed inset-y-0 right-0 z-50 flex w-full flex-col overflow-y-auto overscroll-contain bg-rp-surface text-rp-ink shadow-e4 outline-none duration-280 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:slide-in-from-right-8 data-[state=open]:fade-in-0 motion-reduce:!animate-none sm:w-[560px] sm:border-l sm:border-rp-line">
      <div className="sticky top-0 z-10 flex items-center justify-between gap-3 bg-rp-surface px-5 pb-3 pt-4 sm:px-6"><div className="min-w-0"><Panel.Title className="rp-subsection-title">Check my fix</Panel.Title>
        <Panel.Description className="text-xs leading-5 text-rp-ink-muted">Run the failed input again and let the checks decide.</Panel.Description></div>
        <Panel.Close className="-mr-2 flex size-11 shrink-0 items-center justify-center rounded-control text-rp-ink-muted hover:bg-rp-row-hover hover:text-rp-ink"><X aria-hidden="true" className="size-4" /><span className="sr-only">Close</span></Panel.Close></div>
      {open && <PanelBody runId={runId} runFailed={runFailed} draft={draft} onDraft={setDraft} onLeave={onLeave} />}
    </Panel.Content></Panel.Portal></Panel.Root>;
}

function PanelBody({ runId, runFailed, draft, onDraft, onLeave }: { runId: string; runFailed: boolean; draft: SetupDraft; onDraft: (change: SetupDraft | ((draft: SetupDraft) => SetupDraft)) => void; onLeave: () => void }) {
  const client = useQueryClient(), navigate = useNavigate(), overview = useQuery<FixLoopOverview>({ queryKey: overviewKey(runId), queryFn: ({ signal }) => fixLoopApi.overview(runId, signal), retry: false }), body = useRef<HTMLDivElement>(null);
  /** Undefined means the newest check, and null means that the person is setting up another one. */
  const [chosen, setChosen] = useState<string | null | undefined>(undefined), moved = useRef(false);
  const id = chosen === undefined ? overview.data?.checks[0]?.id ?? null : chosen;
  const check = useQuery({ queryKey: checkKey(id ?? ""), queryFn: ({ signal }) => fixLoopApi.get(id!, signal), enabled: id !== null, retry: (count, error) => count < 2 && !(error instanceof ApiError) && !client.getQueryData(checkKey(id!)), refetchOnWindowFocus: true,
    refetchInterval: query => query.state.data?.status === "running" ? POLL_MS : false });
  const keep = (view: FixCheckView) => { client.setQueryData(checkKey(view.id), view); void client.invalidateQueries({ queryKey: overviewKey(runId) }); };
  const finished = check.data && check.data.status !== "running" ? check.data.id : null;
  useEffect(() => { if (finished) void client.invalidateQueries({ queryKey: overviewKey(runId) }); }, [finished, client, runId]);
  const show = (next: string | null) => { moved.current = true; setChosen(next); };
  useEffect(() => {
    if (!moved.current || id !== null && !check.data) return;
    moved.current = false;
    body.current?.parentElement?.scrollTo({ top: 0 });
    (body.current?.querySelector<HTMLElement>("[data-fix-check-headline]") ?? body.current)?.focus();
  }, [id, check.data]);

  const retry = (message: string, again: () => void) => <div role="alert" className="px-5 py-4 text-[13px] leading-5 sm:px-6"><p>{message}</p><div className="mt-3 flex flex-wrap gap-2"><Button variant="secondary" size="sm" onClick={again}>Try again</Button>{id !== null && <Button variant="ghost" size="sm" onClick={() => show(null)}>Start a new check</Button>}</div></div>;
  return <div ref={body} tabIndex={-1} className="flex flex-1 flex-col outline-none">
    {overview.data?.repeatOf && <p className="mx-5 mb-3 rounded-sm bg-rp-canvas-blue px-3 py-2 text-xs leading-5 text-rp-ink-soft sm:mx-6">This run was started by a fix check. <Link to={`/runs/${encodeURIComponent(overview.data.repeatOf.runId)}`} onClick={onLeave} className="font-medium text-rp-blue hover:underline">Open the original run</Link></p>}
    {overview.isError && !overview.data ? retry(`Could not read the checks of this run. ${overview.error.message}`, () => void overview.refetch())
      : !overview.data ? <Loading />
      : id === null ? <FixCheckSetup runId={runId} runFailed={runFailed} sources={overview.data.sources} draft={draft} onDraft={onDraft} onStarted={view => { onDraft(EMPTY_DRAFT); keep(view); show(view.id); }} onShow={other => { if (other.runId === runId) show(other.id); else { onLeave(); void navigate(`/runs/${encodeURIComponent(other.runId)}`); } }} />
      : check.isError && !check.data ? retry(check.error.message, () => void check.refetch())
      : !check.data ? <Loading />
      : <FixCheckResult key={check.data.id} view={check.data} silent={check.isError} onChange={keep} onLeave={onLeave} onAgain={() => { onDraft(draftFrom(check.data!)); show(null); }} />}
    {overview.data && <Earlier checks={overview.data.checks} current={id} onShow={show} />}
  </div>;
}
const Loading = () => <div role="status" aria-label="Loading" className="space-y-3 px-5 py-4 sm:px-6"><Skeleton className="h-7 w-1/2" /><Skeleton className="h-4 w-3/4" /><Skeleton className="h-24 w-full" /></div>;

function Earlier({ checks, current, onShow }: { checks: FixLoopOverview["checks"]; current: string | null; onShow: (id: string) => void }) {
  const others = checks.filter(check => check.id !== current);
  if (!others.length) return null;
  return <details className="border-t border-rp-line-muted px-5 py-3 sm:px-6"><summary className="flex min-h-9 cursor-pointer items-center text-[13px] font-medium text-rp-ink-soft [@media(pointer:coarse)]:min-h-11">{current === null ? "Earlier checks" : "Other checks"} of this run ({others.length})</summary>
    <ul className="mt-1">{others.map(check => <li key={check.id}><button type="button" onClick={() => onShow(check.id)} className="-mx-2 flex min-h-11 w-[calc(100%+1rem)] items-center gap-3 rounded-control px-2 text-left text-[13px] hover:bg-rp-row-hover">
      <StatusMark status={check.status === "running" ? "running" : VERDICT_STATUS[check.result.verdict]} word="none" /><span className="min-w-0 flex-1 text-rp-ink">{check.status === "running" ? "Running" : check.result.headline}</span><span className="text-xs text-rp-ink-muted">{when(check.createdAt)}</span></button></li>)}</ul></details>;
}
