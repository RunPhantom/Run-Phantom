import { useEffect, useId, useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Plus, TriangleAlert } from "lucide-react";
import { EVALUATION_LIMITS, } from "../../../../src/evaluations/protocol";
import { FIX_CHECK_LIMITS, type CheckSource, type FixCheckRequest, type FixCheckSource, type FixCheckView } from "../../../../src/evaluations/fix-loop-protocol";
import { ApiError } from "../../api/request";
import { fixLoopApi } from "../../api/fix-loop";
import { buildRule, emptyRule, ruleDraft, RuleEditor, type RuleDraft } from "../evaluations/RuleEditor";
import { Button } from "../ui/button";
import { Select } from "../ui/input";
import { Skeleton } from "../ui/skeleton";
import { CopyFixBrief } from "./CopyFixBrief";
import { CheckRow, Section } from "./parts";
import { operationKey, plural, providerName, times, when } from "./words";

interface Written { id: number; draft: RuleDraft }
/** What the person has entered but not started. It lives above the panel, so closing the panel to look at the run loses nothing. */
export interface SetupDraft {
  /** Undefined until the person picks something. The newest failed result is then preselected, also when it arrives later. */
  chosen?: string;
  written?: Written[]; runs: number;
  /** The exact question about the model judge that was agreed to. Another provider or more calls is another question. */
  agreedTo?: string;
}
export const EMPTY_DRAFT: SetupDraft = { runs: FIX_CHECK_LIMITS.DEFAULT_RUNS };
let nextId = 0;
const write = (draft: RuleDraft): Written => ({ id: nextId++, draft });
export function draftFrom({ source, checks, planned }: Pick<FixCheckView, "source" | "checks" | "planned">): SetupDraft {
  return { runs: planned, ...(source.kind === "rules" ? { chosen: OWN, written: checks.map(check => write(ruleDraft(check.rule))) } : { chosen: keyOf(source) }) };
}
const OWN = "own";
const keyOf = (source: CheckSource | Exclude<FixCheckSource, { kind: "rules" }>) => source.kind === "experiment" ? `experiment:${source.experimentId}:${source.caseId}` : `case:${source.datasetId}:${source.caseId}`;
const toSource = (source: CheckSource, runId: string): FixCheckSource => source.kind === "experiment" ? { kind: "experiment", experimentId: source.experimentId, caseId: source.caseId } : { kind: "case", runId, datasetId: source.datasetId, caseId: source.caseId };
/** A run that failed gets the one check that its failure already answers. For any other run, only a person knows what was wrong. */
function firstDrafts(runFailed: boolean): RuleDraft[] {
  return [runFailed ? { ...emptyRule(), kind: "errors", max: "0" } : { ...emptyRule(), operation: "contains" }];
}
const errorText = (error: unknown) => error instanceof Error ? error.message : "Run Phantom did not answer.";

export function FixCheckSetup({ runId, runFailed, sources, draft, onDraft, onStarted, onShow }: { runId: string; runFailed: boolean; sources: CheckSource[]; draft: SetupDraft; onDraft: (change: (draft: SetupDraft) => SetupDraft) => void; onStarted: (view: FixCheckView) => void; onShow: (check: { id: string; runId: string }) => void }) {
  const [first] = useState(() => firstDrafts(runFailed).map(write)), written = draft.written ?? first, { runs } = draft;
  const change = (values: Partial<SetupDraft>) => onDraft(current => ({ ...current, ...values })), setWritten = (next: (list: Written[]) => Written[]) => onDraft(current => ({ ...current, written: next(current.written ?? first) }));
  const chosen = draft.chosen !== undefined && (draft.chosen === OWN || sources.some(item => keyOf(item) === draft.chosen)) ? draft.chosen : sources[0] ? keyOf(sources[0]) : OWN;
  const ids = { runs: useId(), judge: useId(), why: useId(), group: useId() };

  const built = useMemo(() => {
    try { return { rules: written.map(item => buildRule(item.draft)), problem: null }; } catch (error) { return { rules: null, problem: errorText(error) }; }
  }, [written]);
  const saved = sources.find(item => keyOf(item) === chosen), own = !saved;
  const source = useMemo<FixCheckSource | null>(() => saved ? toSource(saved, runId) : built.rules ? { kind: "rules", runId, rules: built.rules } : null, [saved, built, runId]);
  // Typing in a check would otherwise grade every letter.
  const settled = useDelayed(source, own ? 350 : 0);
  const plan = useQuery({ queryKey: ["fix-loop", "plan", settled], queryFn: ({ signal }) => fixLoopApi.plan(settled!, signal), enabled: !!settled, retry: false, gcTime: 0, staleTime: 0, placeholderData: previous => previous,
    refetchInterval: query => query.state.data?.busy ? 2000 : false });
  const current = !!plan.data && !plan.isPlaceholderData && settled === source;
  const calls = plan.data ? plan.data.judge.perRun * runs + plan.data.judge.original : 0;
  const judgesUsed = plan.data ? [...new Set(plan.data.checks.flatMap(({ rule }) => rule.kind === "rubric" ? [`${providerName(rule.provider)} (${rule.model})`] : []))] : [];
  const question = calls ? `${judgesUsed.join(" and ")}. Up to ${plural(calls, "model call")}.` : "", judges = draft.agreedTo === question, busy = plan.data?.busy ?? null;
  // One key per question that the person agreed to, so a repeated press or a lost answer cannot run the agent twice.
  const request = useMemo<FixCheckRequest | null>(() => source ? { source, runs, operationKey: operationKey(), allowSideEffects: true, ...(calls ? { allowModelJudges: true as const } : {}) } : null, [source, runs, calls]);
  const start = useMutation({ mutationFn: (value: FixCheckRequest) => fixLoopApi.start(value), retry: (count, error) => count < 1 && !(error instanceof ApiError), onSuccess: onStarted });
  const reason = own && built.problem ? built.problem : plan.isError ? errorText(plan.error) : !current ? "Reading the original run." : plan.data!.problem ?? (busy ? `A fix check of ${busy.runName} is running. Only one can run at a time.` : calls && !judges ? "Agree to the model judge first." : null);

  const blocked = plan.isError || current && (!!plan.data?.problem || !!busy);
  return <>
    <Section title="What must pass">
      {sources.length > 0 ? <div role="radiogroup" aria-label="Which checks decide" className="space-y-1">
        {sources.map(item => <Choice key={keyOf(item)} name={ids.group} checked={chosen === keyOf(item)} onChoose={() => change({ chosen: keyOf(item) })} title={item.caseName}
          detail={item.kind === "experiment" ? `Failed in ${item.experimentName}, ${when(item.createdAt)}` : `Case in ${item.datasetName}`} />)}
        <Choice name={ids.group} checked={own} onChoose={() => change({ chosen: OWN })} title="Other checks" detail="Write them here for this run" />
      </div> : <p className="text-[13px] leading-5 text-rp-ink-soft">This run has no checks yet. Say what a good run does. A run that ends without an error does not prove a fix.</p>}
      {own && <div className="mt-3 space-y-3">
        {written.map((item, index) => <RuleEditor key={item.id} index={index} draft={item.draft} onChange={draft => setWritten(list => list.map(entry => entry.id === item.id ? { ...entry, draft } : entry))}
          onRemove={written.length > 1 ? () => setWritten(list => list.filter(entry => entry.id !== item.id)) : undefined} />)}
        <Button variant="secondary" size="sm" disabled={written.length >= EVALUATION_LIMITS.MAX_RULES} onClick={() => setWritten(list => [...list, write({ ...emptyRule(), operation: "contains" })])}><Plus aria-hidden="true" />Add a check</Button>
      </div>}
    </Section>
    <Section title="On the original run" aside={saved?.kind === "experiment" && <CopyFixBrief experimentId={saved.experimentId} caseId={saved.caseId} />}>
      {!plan.data && (plan.isError || !settled ? <p className="text-[13px] text-rp-ink-muted">{plan.isError ? "These checks could not be read on this run." : "Finish the check above to see how it reads this run."}</p>
        : <div className="space-y-2" aria-hidden="true"><Skeleton className="h-5 w-3/4" /><Skeleton className="h-4 w-1/2" /></div>)}
      {plan.data && <ul className={`-my-2 divide-y divide-rp-line-muted transition-opacity duration-200 ${current ? "" : "opacity-60"}`}>{plan.data.checks.map((check, index) => <CheckRow key={index} rule={check.rule} check={check} judgeWaiting={check.judge && check.status === "inconclusive" && plan.data!.judge.original > 0} />)}</ul>}
      {plan.data?.checks.length === 0 && <p className="text-[13px] text-rp-ink-muted">There is no check to read.</p>}
    </Section>
    <Section title="Run it again">
      <div className="flex flex-wrap items-center gap-3"><label htmlFor={ids.runs} className="text-[13px] text-rp-ink">How many times</label>
        <Select id={ids.runs} value={runs} onChange={event => change({ runs: Number(event.target.value) })} className="w-20 [@media(pointer:coarse)]:h-11">{Array.from({ length: FIX_CHECK_LIMITS.MAX_RUNS }, (_, index) => <option key={index} value={index + 1}>{index + 1}</option>)}</Select>
        <span className="text-xs text-rp-ink-muted">{runs === 1 ? "One good run does not prove a fix." : "Every run must pass."}</span></div>
      <p className="mt-3 text-[13px] leading-5 text-rp-ink-soft">It sends the same input to {plan.data?.agent ? <strong className="font-medium text-rp-ink">{plan.data.agent}</strong> : "your agent"}, with the code that is on disk now. If your agent is already running and does not reload changes by itself, restart it first.</p>
      {calls > 0 && <label className="mt-3 flex min-h-11 items-start gap-2.5 text-[13px] leading-5 text-rp-ink"><input id={ids.judge} type="checkbox" checked={judges} onChange={event => change({ agreedTo: event.target.checked ? question : undefined })} className="mt-0.5 size-4 shrink-0 accent-[color:var(--rp-blue)]" />
        <span>Send the input and answer of these runs to {question}</span></label>}
    </Section>
    <div className="sticky bottom-0 mt-auto border-t border-rp-line bg-rp-surface px-5 py-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:px-6">
      <p className="text-[13px] leading-5 text-rp-ink"><strong className="font-medium">This runs your agent {times(runs)}.</strong> It may call paid models and change real data.</p>
      <Button className="mt-3 w-full sm:w-auto [@media(pointer:coarse)]:min-h-11" disabled={!!reason || !request} loading={start.isPending} aria-describedby={reason ? ids.why : undefined} onClick={() => { if (request) start.mutate(request); }}>Run my agent {times(runs)}</Button>
      {reason && <p id={ids.why} role={blocked ? "status" : undefined} className={`mt-2 flex items-start gap-1.5 text-xs leading-5 ${blocked ? "text-rp-ink" : "text-rp-ink-muted"}`}>{blocked && <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-rp-warning" />}<span className="min-w-0 break-words">{reason}{busy && current && !plan.data!.problem && <> <button type="button" onClick={() => onShow(busy)} className="font-medium text-rp-blue hover:underline [@media(pointer:coarse)]:min-h-11">Open that check</button></>}</span></p>}
      {start.isError && <p role="alert" className="mt-2 text-xs leading-5 text-rp-danger">{errorText(start.error)}</p>}
    </div>
  </>;
}

function Choice({ name, checked, onChoose, title, detail }: { name: string; checked: boolean; onChoose: () => void; title: string; detail: string }) {
  return <label className="flex min-h-11 cursor-pointer items-start gap-2.5 rounded-control border border-transparent px-2 py-1.5 -mx-2 hover:bg-rp-row-hover has-[:checked]:border-rp-line has-[:checked]:bg-rp-canvas-blue">
    <input type="radio" name={name} checked={checked} onChange={onChoose} className="mt-1 size-3.5 shrink-0 accent-[color:var(--rp-blue)]" />
    <span className="min-w-0"><span className="block break-words text-[13px] font-medium leading-5 text-rp-ink">{title}</span><span className="block break-words text-xs leading-5 text-rp-ink-muted">{detail}</span></span></label>;
}
function useDelayed<T>(value: T, ms: number): T {
  const [held, setHeld] = useState(value);
  useEffect(() => { const timer = setTimeout(() => setHeld(value), ms); return () => clearTimeout(timer); }, [value, ms]);
  return ms ? held : value;
}
