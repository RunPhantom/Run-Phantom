import { useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowUpRight, RotateCcw, Square, TriangleAlert } from "lucide-react";
import type { FixCheckRepeat, FixCheckView } from "../../../../src/evaluations/fix-loop-protocol";
import { evaluationsApi } from "../../api/evaluations";
import { fixLoopApi } from "../../api/fix-loop";
import { lookupRunFacts } from "../../api/runs";
import { agentOf, datasetToOffer, rememberDataset } from "../evaluations/case-save";
import { Field } from "../evaluations/field";
import { Button } from "../ui/button";
import { Input, Select } from "../ui/input";
import { CodeChange } from "./CodeChange";
import { CopyFixBrief } from "./CopyFixBrief";
import { CheckReason, CheckRow, checkTitle, OpenRequirements, Section } from "./parts";
import { StatusMark } from "./StatusMark";
import { dollars, duration, plural, reportedCost, VERDICT_STATUS, when } from "./words";
import { datasetPath, RUN_AND_COMPARE } from "../../pages/evaluations/legacy-path";

const FAILURE = { same: null, different: "Another failure than the original", unclear: "It may be another failure than the original" } as const;
const STEP = { original: "Reading the original run", agent: "Waiting for your agent to answer", late: "Waiting for late steps" } as const;

function headline(view: FixCheckView): string {
  if (view.status !== "running") return view.result.headline;
  return view.progress?.step === "repeat" ? `Run ${view.progress.repeat} of ${view.planned}` : STEP[view.progress?.step as keyof typeof STEP] ?? "Starting";
}

const CHANGED_SHOWN = 5;
/** `silent` means that Run Phantom does not answer, so `view` is what it said last. */
export function FixCheckResult({ view, silent, againHere, onChange, onAgain, onLeave }: { view: FixCheckView; silent: boolean; /** False for a check of another run, whose question cannot be asked here. */ againHere: boolean; onChange: (view: FixCheckView) => void; onAgain: () => void; onLeave: () => void }) {
  const running = view.status === "running", { result, repeats, progress } = view, status = VERDICT_STATUS[result.verdict];
  const stop = useMutation({ mutationFn: () => fixLoopApi.cancel(view.id), onSuccess: onChange });
  const cost = reportedCost(repeats), total = repeats.reduce((sum, item) => sum + (item.durationMs ?? 0), 0);
  // The problem already says why it ended, so the same words are not repeated below it.
  const notes = result.notes.filter(note => note !== view.problem);
  const { source, savedCase } = view, experimentId = source.kind === "experiment" ? source.experimentId : "", fixed = !running && result.verdict === "fixed";
  const experiment = useQuery({ queryKey: ["evaluations", "experiment", experimentId], queryFn: ({ signal }) => evaluationsApi.experiment(experimentId, signal), enabled: fixed && !!experimentId, retry: false });
  const datasetId = source.kind === "case" ? source.datasetId : savedCase?.datasetId ?? experiment.data?.datasetId;
  const waiting = running ? Array.from({ length: view.planned - repeats.length }, (_, index) => repeats.length + index + 1) : [];
  return <>
    <div className="px-5 pb-4 pt-1 sm:px-6">
      <h3 tabIndex={-1} data-fix-check-headline className="flex items-center gap-2 text-xl font-semibold leading-7 outline-none"><StatusMark status={running ? "running" : status} word="none" className="[&_svg]:size-5" /><span className="text-rp-ink">{headline(view)}</span></h3>
      <p className="mt-1 break-words text-xs leading-5 text-rp-ink-muted">{view.caseName ? `For the case “${view.caseName}”` : "For checks written for this run"}, {when(view.createdAt)}</p>
      <p role="status" className="sr-only">{running ? repeats.length ? `${plural(repeats.length, "run")} of ${view.planned} finished` : "Fix check started" : result.headline}</p>
      {silent && <p role="status" className="mt-2 flex items-start gap-1.5 text-[13px] leading-5 text-rp-ink"><TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-rp-warning" />Run Phantom does not answer. This is what it said last.</p>}
      {view.problem && <p className="mt-2 break-words text-[13px] leading-5 text-rp-ink">{view.problem}</p>}
      {view.changedDuring.length > 0 && <p className="mt-2 text-[13px] leading-5 text-rp-ink-soft">Changed while it ran: {view.changedDuring.slice(0, CHANGED_SHOWN).map((file, index) => <span key={file}>{index > 0 && ", "}<code className="break-all font-mono text-xs">{file}</code></span>)}{view.changedDuring.length > CHANGED_SHOWN && ` and ${view.changedDuring.length - CHANGED_SHOWN} more`}. If your agent writes {view.changedDuring.length === 1 ? "this file" : "these files"} itself, let Git ignore {view.changedDuring.length === 1 ? "it" : "them"}.</p>}
      {!running && notes.length > 0 && <ul className="mt-2 space-y-1 text-[13px] leading-5 text-rp-ink-soft">{notes.map(note => <li key={note}>{note}</li>)}</ul>}
      {running && !silent && <p className="mt-2 text-[13px] leading-5 text-rp-ink-soft">You can close this. The check goes on, and the answer waits here.</p>}
    </div>
    <Section title="Runs" aside={repeats.some(item => item.runId) && <span className="text-xs text-rp-ink-muted">{total > 0 && `${duration(total)} in all`}{total > 0 && " · "}{cost === null ? "Cost not reported" : `${dollars(cost)} reported`}</span>}>
      {repeats.length + waiting.length === 0 ? <p className="text-[13px] text-rp-ink-muted">{view.status === "completed" ? "Your agent did not run." : "No run finished."}</p>
        : <ol className="-my-2 divide-y divide-rp-line-muted">{repeats.map((item, index) => <RepeatRow key={index} number={index + 1} repeat={item} view={view} onLeave={onLeave} sameAs={sameFailure(repeats, index)} />)}
          {waiting.map(number => <li key={number} className="flex items-center gap-3 py-2.5 text-[13px]"><span className="w-10 shrink-0 text-rp-ink-muted">Run {number}</span><StatusMark status={progress?.step === "repeat" && progress.repeat === number ? "running" : "waiting"} />
            {progress?.step === "repeat" && progress.repeat === number && !silent && <Elapsed key={number} ms={progress.elapsedMs} />}</li>)}</ol>}
      {view.judgeSpend && <p className="mt-3 text-xs text-rp-ink-muted">Model judge: {plural(view.judgeSpend.calls, "call")}, {view.judgeSpend.costUsd === null ? "cost not known" : dollars(view.judgeSpend.costUsd)}.</p>}
    </Section>
    {(view.code || view.codeProblem) && <Section title="What changed in the code">{view.code && <CodeChange change={view.code} problem={view.codeProblem} sides={{ since: "the original run", before: "the original run", after: "these runs" }} />}</Section>}
    {!running && view.source.kind === "rules" && <SaveCase view={view} onChange={onChange} />}
    <Section title="On the original run"><ul className="-my-2 divide-y divide-rp-line-muted">{view.checks.map((check, index) => <CheckRow key={index} rule={check.rule} check={check} judgeWaiting={running && progress?.step === "original" && check.judge && check.status === "inconclusive"} />)}</ul></Section>
    <div className="sticky bottom-0 mt-auto flex flex-wrap items-start gap-2 border-t border-rp-line bg-rp-surface px-5 py-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:px-6">
      {running ? <><Button variant="secondary" loading={stop.isPending} onClick={() => stop.mutate()} className="[@media(pointer:coarse)]:min-h-11">{!stop.isPending && <Square aria-hidden="true" className="!size-3" />}Stop</Button>
        <p className="min-w-0 flex-1 self-center text-xs leading-5 text-rp-ink-muted">A run that has started may still change data.</p></>
        : <>{fixed && datasetId && <Button asChild className="[@media(pointer:coarse)]:min-h-11"><Link to={datasetPath(datasetId, "latest")} state={RUN_AND_COMPARE} onClick={onLeave}>Run and compare the dataset</Link></Button>}
          <Button variant={fixed ? "secondary" : "primary"} onClick={onAgain} className="[@media(pointer:coarse)]:min-h-11"><RotateCcw aria-hidden="true" />{againHere ? "Check again" : "Check this run instead"}</Button>
          {view.source.kind === "experiment" && result.verdict !== "fixed" && <CopyFixBrief experimentId={view.source.experimentId} caseId={view.source.caseId} size="default" />}</>}
      {stop.isError && <p role="alert" className="w-full text-xs text-rp-danger">{stop.error.message}</p>}
    </div>
  </>;
}

/** The number of an earlier run that failed with exactly the same words, so they are not read ten times. */
function sameFailure(repeats: readonly FixCheckRepeat[], index: number): number | null {
  const said = ({ status, problem, failure, checks }: FixCheckRepeat) => JSON.stringify([status, problem, failure, checks]);
  const first = repeats[index].status === "pass" ? index : repeats.findIndex(item => said(item) === said(repeats[index]));
  return first < index ? first + 1 : null;
}
function RepeatRow({ number, repeat, view, sameAs, onLeave }: { number: number; repeat: FixCheckRepeat; view: FixCheckView; sameAs: number | null; onLeave: () => void }) {
  const wrong = repeat.checks.flatMap((check, index) => check.status === "pass" || repeat.problem && check.status !== "fail" && !check.requirements ? [] : [{ check, rule: view.checks[index]?.rule }]), { status, failure } = repeat;
  const numbers = [repeat.durationMs === null ? null : duration(repeat.durationMs), repeat.totalTokens === null ? null : `${repeat.totalTokens.toLocaleString("en-US")} tokens`].filter(Boolean).join(" · ");
  return <li className="py-2.5 text-[13px] leading-5"><div className="flex flex-wrap items-center gap-x-3 gap-y-1"><span className="w-10 shrink-0 text-rp-ink-muted">Run {number}</span><StatusMark status={status} />
    <span className="ml-auto flex items-center gap-3 text-xs text-rp-ink-muted">{numbers}{repeat.runId && <Link to={`/runs/${encodeURIComponent(repeat.runId)}`} onClick={onLeave} aria-label={`Open run ${number}`} className="-my-2 inline-flex min-h-9 items-center gap-0.5 font-medium text-rp-blue hover:underline [@media(pointer:coarse)]:min-h-11">Open<ArrowUpRight aria-hidden="true" className="size-3.5" /></Link>}</span></div>
    {sameAs !== null ? <p className="mt-1 text-xs leading-5 text-rp-ink-muted sm:pl-[52px]">Same as run {sameAs}</p> : (repeat.problem || wrong.length > 0 || failure && FAILURE[failure]) && <div className="mt-1 space-y-2 sm:pl-[52px]">
      {repeat.problem && <p className="break-words text-xs leading-5 text-rp-ink-soft">{repeat.problem}</p>}
      {failure && FAILURE[failure] && <p className="text-xs leading-5 text-rp-ink-soft">{FAILURE[failure]}</p>}
      {status !== "pass" && wrong.map(({ check, rule }, index) => <div key={index}>{rule && <><p className="line-clamp-4 break-words text-xs font-medium leading-5 text-rp-ink">{checkTitle(rule)}</p><CheckReason check={check} rule={rule} /><OpenRequirements check={check} rule={rule} /></>}</div>)}</div>}</li>;
}

/** Goes on from what the daemon said last, because the clock of this page may differ from its clock. */
function Elapsed({ ms }: { ms: number }) {
  const [now, setNow] = useState(ms);
  useEffect(() => { setNow(ms); const from = performance.now(), timer = setInterval(() => setNow(ms + performance.now() - from), 1000); return () => clearInterval(timer); }, [ms]);
  return <span aria-hidden="true" className="text-xs tabular-nums text-rp-ink-muted">{now < 60_000 ? `${Math.floor(now / 1000)} s` : duration(now)}</span>;
}

function SaveCase({ view, onChange }: { view: FixCheckView; onChange: (view: FixCheckView) => void }) {
  const [open, setOpen] = useState(false), [name, setName] = useState(view.runName.slice(0, 128)), [chosen, setChosen] = useState<string | null>(null), [named, setFresh] = useState<string | null>(null), id = useId(), first = useRef<HTMLInputElement>(null), link = useRef<HTMLAnchorElement>(null), opener = useRef<HTMLButtonElement>(null), saved = useRef(false), closed = useRef(false);
  const datasets = useQuery({ queryKey: ["evaluations", "datasets"], queryFn: evaluationsApi.datasets, enabled: open });
  const run = useQuery({ queryKey: ["runs", "case-agent", view.runId], enabled: open, retry: false, queryFn: async ({ signal }) => (await lookupRunFacts([view.runId], signal)).get(view.runId) ?? null }), agent = run.data ? agentOf(run.data) : view.agent, fresh = named ?? agent.slice(0, 128);
  const room = datasets.data?.filter(item => item.caseCount < 50) ?? [], target = chosen ?? datasetToOffer(agent, room) ?? "new";
  const save = useMutation({ mutationFn: () => fixLoopApi.saveCase(view.id, { name: name.trim(), ...(target === "new" ? { newDataset: fresh.trim() } : { datasetId: target }) }), onSuccess: next => { saved.current = true; if (next.savedCase) rememberDataset(agent, next.savedCase.datasetId); onChange(next); } });
  useEffect(() => { if (open) first.current?.focus(); else if (closed.current) { closed.current = false; opener.current?.focus(); } }, [open]);
  useEffect(() => { if (saved.current && view.savedCase) { saved.current = false; link.current?.focus(); } }, [view.savedCase]);
  if (view.savedCase) return <Section title="Keep this input"><p className="text-[13px] leading-5 text-rp-ink-soft [overflow-wrap:anywhere]">Saved as <Link ref={link} to={`/evaluations/datasets/${encodeURIComponent(view.savedCase.datasetId)}`} className="font-medium text-rp-blue hover:underline">{view.savedCase.caseName}</Link> in {view.savedCase.datasetName}.</p></Section>;
  return <Section title="Keep this input">
    {!open ? <div className="flex flex-wrap items-center justify-between gap-3"><p className="min-w-0 flex-1 basis-52 text-[13px] leading-5 text-rp-ink-soft">Save it with these checks, so the same mistake is caught next time.</p><Button ref={opener} variant="secondary" size="sm" onClick={() => setOpen(true)} className="[@media(pointer:coarse)]:min-h-11">Save as case</Button></div>
      : <form className="space-y-3" onSubmit={event => { event.preventDefault(); if (!save.isPending) save.mutate(); }}>
        <Field label="Case name"><Input ref={first} required maxLength={128} value={name} onChange={event => setName(event.target.value)} /></Field>
        <Field label="Dataset"><Select value={target} disabled={datasets.isPending} onChange={event => setChosen(event.target.value)}>{room.map(item => <option key={item.id} value={item.id}>{item.name} ({plural(item.caseCount, "case")})</option>)}<option value="new">New dataset</option></Select></Field>
        {target === "new" && !datasets.isPending && <Field label="Name of the new dataset"><Input required maxLength={128} value={fresh} onChange={event => setFresh(event.target.value)} /></Field>}
        <div className="flex flex-wrap gap-2"><Button type="submit" size="sm" loading={save.isPending} disabled={datasets.isPending || run.isPending || !name.trim() || target === "new" && !fresh.trim()} aria-describedby={save.isError ? id : undefined} className="[@media(pointer:coarse)]:min-h-11">Save case</Button><Button type="button" variant="ghost" size="sm" onClick={() => { closed.current = true; setOpen(false); }} className="[@media(pointer:coarse)]:min-h-11">Cancel</Button></div>
        {save.isError && <p id={id} role="alert" className="text-xs text-rp-danger">{save.error.message}</p>}
      </form>}
  </Section>;
}
