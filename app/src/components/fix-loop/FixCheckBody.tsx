import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { FixCheckView, FixLoopOverview } from "../../../../src/evaluations/fix-loop-protocol";
import { ApiError } from "../../api/request";
import { fixLoopApi } from "../../api/fix-loop";
import { Button } from "../ui/button";
import { answerFor, casesLeft, type FailedCase } from "./answers";
import { EMPTY_DRAFT, type SetupDraft } from "./draft";
import { Loading } from "./FixCheckPanel";
import { FixCheckResult } from "./FixCheckResult";
import { again, FixCheckSetup } from "./FixCheckSetup";
import { StatusMark } from "./StatusMark";
import { checkKey, overviewKey, POLL_MS } from "./use-overview";
import { VERDICT_STATUS } from "./words";
import { moment } from "../../utils/dates";

/** The daemon answered that the result was removed, for example with its run. That is not the same as no answer. */
const isGone = (error: unknown) => error instanceof ApiError && (error.status === 410 || error.status === 404);

export default function FixCheckBody({ runId, failedCase, draft, onDraft, onLeave }: { runId: string; failedCase?: FailedCase; draft: SetupDraft; onDraft: (change: SetupDraft | ((draft: SetupDraft) => SetupDraft)) => void; onLeave: () => void }) {
  const client = useQueryClient(), overview = useQuery<FixLoopOverview>({ queryKey: overviewKey(runId), queryFn: ({ signal }) => fixLoopApi.overview(runId, signal), retry: false }), body = useRef<HTMLDivElement>(null);
  /** Undefined means the check that answers for this case or run, and null means that the person is setting up another one. */
  const [chosen, setChosen] = useState<string | null | undefined>(undefined), moved = useRef(false);
  // Decided once. A check that starts or ends elsewhere must not take away an answer or a form that somebody is reading or filling in.
  const held = useRef<string | null | undefined>(undefined);
  if (overview.data && held.current === undefined) held.current = answerFor(overview.data, failedCase)?.id ?? null;
  if (overview.data && held.current && !overview.data.checks.some(check => check.id === held.current)) held.current = null;
  const id = chosen === undefined ? held.current ?? null : chosen;
  const newest = overview.data?.checks[0], [known, setKnown] = useState<string>(), unseen = (chosen === undefined || chosen === null && newest?.id !== known) && newest && newest.id !== id && newest.status !== "running" ? newest : null;
  const check = useQuery({ queryKey: checkKey(id ?? ""), queryFn: ({ signal }) => fixLoopApi.get(id!, signal), enabled: id !== null, retry: (count, error) => count < 2 && !(error instanceof ApiError) && !client.getQueryData(checkKey(id!)), refetchOnWindowFocus: true,
    refetchInterval: query => query.state.data?.status === "running" && !isGone(query.state.error) ? POLL_MS : false });
  const keep = (view: FixCheckView) => { client.setQueryData(checkKey(view.id), view); void client.invalidateQueries({ queryKey: overviewKey(runId) }); };
  const finished = check.data && check.data.status !== "running" ? check.data.id : null;
  useEffect(() => { if (finished) void client.invalidateQueries({ queryKey: overviewKey(runId) }); }, [finished, client, runId]);
  const show = (next: string | null) => { moved.current = true; setKnown(overview.data?.checks[0]?.id); setChosen(next); };
  useEffect(() => {
    if (!moved.current || id !== null && !check.data) return;
    moved.current = false;
    body.current?.parentElement?.scrollTo({ top: 0 });
    (body.current?.querySelector<HTMLElement>("[data-fix-check-headline]") ?? body.current)?.focus();
  }, [id, check.data]);

  const retry = (message: string, again: () => void) => <div role="alert" className="px-5 py-4 text-[13px] leading-5 sm:px-6"><p>{message}</p><div className="mt-3 flex flex-wrap gap-2"><Button variant="secondary" size="sm" onClick={again}>Try again</Button>{id !== null && <Button variant="ghost" size="sm" onClick={() => show(null)}>Start a new check</Button>}</div></div>;
  return <div ref={body} tabIndex={-1} className="flex flex-1 flex-col outline-none">
    {overview.data?.repeatOf && <p className="mx-5 mb-3 rounded-sm bg-rp-canvas-blue px-3 py-2 text-xs leading-5 text-rp-ink-soft sm:mx-6">This run was started by a fix check of another run. <Link to={`/runs/${encodeURIComponent(overview.data.repeatOf.runId)}`} onClick={onLeave} className="font-medium text-rp-blue hover:underline">Open that run</Link></p>}
    {unseen && <p className="mx-5 mb-3 break-words rounded-sm bg-rp-canvas-blue px-3 py-2 text-xs leading-5 text-rp-ink-soft sm:mx-6">Latest check, {unseen.caseName ? `for the case “${unseen.caseName}”` : "for checks written for this run"}: <strong className="font-medium text-rp-ink">{unseen.result.headline}</strong>. <button type="button" onClick={() => show(unseen.id)} className="font-medium text-rp-blue hover:underline [@media(pointer:coarse)]:block [@media(pointer:coarse)]:min-h-11">Open it</button></p>}
    {overview.isError && !overview.data ? retry(`Could not read the checks of this run. ${overview.error.message}`, () => void overview.refetch())
      : !overview.data ? <Loading />
      : id === null ? <FixCheckSetup runId={runId} sources={overview.data.sources} draft={draft} onDraft={onDraft} onStarted={view => { onDraft(EMPTY_DRAFT); keep(view); show(view.id); }} onShow={show} onIdle={() => void client.invalidateQueries({ queryKey: overviewKey(runId) })} first={failedCase ?? casesLeft(overview.data)[0]} />
      : check.isError && (!check.data || isGone(check.error)) ? retry(check.error.message, () => void check.refetch())
      : !check.data ? <Loading />
      : <>{check.data.runId !== runId && <p className="mx-5 mb-3 break-words rounded-sm bg-rp-canvas-blue px-3 py-2 text-xs leading-5 text-rp-ink-soft sm:mx-6">This check belongs to another run. <Link to={`/runs/${encodeURIComponent(check.data.runId)}`} onClick={onLeave} className="font-medium text-rp-blue hover:underline">Open {check.data.runName}</Link></p>}
        <FixCheckResult key={check.data.id} view={check.data} silent={check.isError} onChange={keep} onLeave={onLeave} againHere={check.data.runId === runId} onAgain={() => { if (check.data!.runId === runId) onDraft(current => again(current, check.data!)); show(null); }} /></>}
    {overview.data && <Earlier checks={overview.data.checks} current={id} onShow={show} />}
  </div>;
}

function Earlier({ checks, current, onShow }: { checks: FixLoopOverview["checks"]; current: string | null; onShow: (id: string) => void }) {
  const others = checks.filter(check => check.id !== current);
  if (!others.length) return null;
  return <details className="border-t border-rp-line-muted px-5 py-3 sm:px-6"><summary className="flex min-h-9 cursor-pointer items-center text-[13px] font-medium text-rp-ink-soft [@media(pointer:coarse)]:min-h-11">{current === null ? "Earlier checks" : "Other checks"} of this run ({others.length})</summary>
    <ul className="mt-1">{others.map(check => <li key={check.id}><button type="button" onClick={() => onShow(check.id)} className="-mx-2 flex min-h-11 w-[calc(100%+1rem)] items-center gap-3 rounded-control px-2 text-left text-[13px] hover:bg-rp-row-hover">
      <StatusMark status={check.status === "running" ? "running" : VERDICT_STATUS[check.result.verdict]} word="none" /><span className="min-w-0 flex-1 py-1.5"><span className="block text-rp-ink">{check.status === "running" ? "Running" : check.result.headline}</span><span className="block break-words text-xs text-rp-ink-muted">{check.caseName ?? "Checks written for this run"}</span></span><span className="text-xs text-rp-ink-muted">{moment(check.createdAt)}</span></button></li>)}</ul></details>;
}
