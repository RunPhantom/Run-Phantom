import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { TriangleAlert } from "lucide-react";
import type { Rule } from "../../../../src/evaluations/protocol";
import { FIX_CHECK_LIMITS, TERMINAL_HINT, type CheckSource, type FixCheckRequest, type FixCheckSource, type FixCheckView } from "../../../../src/evaluations/fix-loop-protocol";
import { ApiError } from "../../api/request";
import { fixLoopApi } from "../../api/fix-loop";
import { expandRule, readCheck } from "../evaluations/check-text";
import { CodeBlock } from "../connect/CodeBlock";
import { Button } from "../ui/button";
import { Select } from "../ui/input";
import { Skeleton } from "../ui/skeleton";
import { CopyFixBrief } from "./CopyFixBrief";
import type { FailedCase } from "./answers";
import { JudgeAgreement, judgeCalls, judgeQuestion, type Agreement } from "./JudgeAgreement";
import { write, type SetupDraft, type Written } from "./draft";
import { OwnChecks } from "./OwnChecks";
import { CheckRow, Section } from "./parts";
import { operationKey, times } from "./words";
import { moment } from "../../utils/dates";

const NONE: Written[] = [];
/** Asks the question of a result again. What the person wrote meanwhile is kept, and never mixed with it. */
export function again(draft: SetupDraft, { source, checks, planned }: Pick<FixCheckView, "source" | "checks" | "planned">): SetupDraft {
  if (source.kind !== "rules") return { ...draft, runs: planned, chosen: keyOf(source) };
  return { runs: planned, chosen: OWN, written: checks.map(check => write(check.rule)), ...(draft.edited && draft.written?.length ? { aside: draft.written } : draft.aside ? { aside: draft.aside } : {}) };
}
const OWN = "own";
const keyOf = (source: CheckSource | Exclude<FixCheckSource, { kind: "rules" }>) => source.kind === "experiment" ? `experiment:${source.experimentId}:${source.caseId}` : `case:${source.datasetId}:${source.caseId}`;
const toSource = (source: CheckSource, runId: string): FixCheckSource => source.kind === "experiment" ? { kind: "experiment", experimentId: source.experimentId, caseId: source.caseId } : { kind: "case", runId, datasetId: source.datasetId, caseId: source.caseId };
/** The number of runs goes before the command of the person, because everything after the two hyphens belongs to it. */
const terminalCommand = (command: string, runs: number) => runs === FIX_CHECK_LIMITS.DEFAULT_RUNS ? command : command.replace(" -- ", ` --runs ${runs} -- `);
const errorText = (error: unknown) => error instanceof Error ? error.message : "Run Phantom did not answer.";

export function FixCheckSetup({ runId, sources, draft, onDraft, onStarted, onShow, onIdle, first }: { /** Called when a check that was running elsewhere has ended. */ onIdle: () => void; /** The failed result to start with. */ first?: FailedCase; runId: string; sources: CheckSource[]; draft: SetupDraft; onDraft: (change: (draft: SetupDraft) => SetupDraft) => void; onStarted: (view: FixCheckView) => void; onShow: (id: string) => void }) {
  const written = draft.written ?? NONE, { runs } = draft, [loose, setLoose] = useState(false);
  const change = (values: Partial<SetupDraft>) => onDraft(current => ({ ...current, ...values })), setWritten = (next: (list: Written[]) => Written[]) => onDraft(current => ({ ...current, edited: true, written: next(current.written ?? NONE) }));
  const suggest = useCallback((rules: Rule[]) => onDraft(current => current.written ? current : { ...current, written: rules.map(write) }), [onDraft]);
  const wanted = first && sources.map(keyOf).find(key => key === keyOf({ kind: "experiment", ...first }));
  const chosen = draft.chosen !== undefined && (draft.chosen === OWN || sources.some(item => keyOf(item) === draft.chosen)) ? draft.chosen : wanted ?? (sources[0] ? keyOf(sources[0]) : OWN);
  const ids = { runs: useId(), why: useId(), group: useId() };

  const reads = useMemo(() => written.map(item => readCheck(expandRule(item.rule))), [written]);
  const built = useMemo(() => {
    const open = reads.find(read => !read.ok);
    return open && !open.ok ? { rules: null, problem: open.problem } : { rules: reads.flatMap(read => read.ok ? [read.rule] : []), problem: !reads.length ? "Add at least one check." : loose ? "You typed text that was not added to its check. Add it or clear it." : null };
  }, [reads, loose]);
  const saved = sources.find(item => keyOf(item) === chosen), own = !saved;
  const source = useMemo<FixCheckSource | null>(() => saved ? toSource(saved, runId) : built.rules?.length ? { kind: "rules", runId, rules: built.rules } : null, [saved, built, runId]);
  // Typing in a check would otherwise grade every letter.
  const settled = useDelayed(source, own ? 350 : 0);
  const plan = useQuery({ queryKey: ["fix-loop", "plan", settled], queryFn: ({ signal }) => fixLoopApi.plan(settled!, signal), enabled: !!settled, retry: false, gcTime: 0, staleTime: 0, placeholderData: previous => previous,
    refetchInterval: query => query.state.data?.busy ? 2000 : false });
  const current = !!plan.data && !plan.isPlaceholderData && settled === source;
  const calls = plan.data ? judgeCalls(plan.data.judge, runs) : 0, question = calls ? judgeQuestion(plan.data!, runs) : "";
  const [answer, setAnswer] = useState<{ question: string; value: Agreement | null }>({ question: "", value: null }), agreed = answer.question === question ? answer.value : null, busy = plan.data?.busy ?? null;
  const wasBusy = useRef(false);
  useEffect(() => { if (!current) return; if (wasBusy.current && !busy) onIdle(); wasBusy.current = !!busy; });
  // One key per question that the person agreed to, so a repeated press or a lost answer cannot run the agent twice.
  const request = useMemo<FixCheckRequest | null>(() => source ? { source, runs, operationKey: operationKey(), allowSideEffects: true, ...(agreed === "unlimited" ? { allowModelJudges: true as const } : agreed ? { judgeConsent: agreed } : {}) } : null, [source, runs, agreed]);
  const start = useMutation({ mutationFn: (value: FixCheckRequest) => fixLoopApi.start(value), retry: (count, error) => count < 1 && !(error instanceof ApiError), onSuccess: onStarted });
  const reason = own && built.problem ? built.problem : plan.isError ? errorText(plan.error) : !current ? "Reading the original run." : plan.data!.problem ?? (busy ? `A fix check of “${busy.runName}” is running. Only one can run at a time.` : calls && !agreed ? "Agree to the model judge first." : null);

  /** Run Phantom cannot start this agent, but the person can. */
  const terminal = current && plan.data!.problem ? plan.data!.terminal : null;
  // Nothing on this page says when the command in the terminal has ended.
  const idle = useRef(onIdle), waiting = !!terminal;
  useEffect(() => { idle.current = onIdle; });
  useEffect(() => { if (!waiting) return; const timer = setInterval(() => idle.current(), 3000); return () => clearInterval(timer); }, [waiting]);
  const blocked = plan.isError || current && (!!plan.data?.problem || !!busy);
  return <>
    <Section title="What must pass">
      {sources.length > 0 ? <div role="radiogroup" aria-label="Which checks decide" className="space-y-1">
        {sources.map(item => <Choice key={keyOf(item)} name={ids.group} checked={chosen === keyOf(item)} onChoose={() => change({ chosen: keyOf(item) })} title={item.caseName}
          detail={item.kind === "experiment" ? `Failed in ${item.experimentName}, ${moment(item.createdAt)}` : `As it is saved now in ${item.datasetName}`} />)}
        <Choice name={ids.group} checked={own} onChoose={() => change({ chosen: OWN })} title="Other checks" detail="Write them here for this run" />
      </div> : <p className="text-[13px] leading-5 text-rp-ink-soft">This run has no checks yet.</p>}
      {own && draft.aside && <p className="mt-3 text-xs leading-5 text-rp-ink-soft">The checks that you wrote before were put aside. <button type="button" onClick={() => onDraft(({ aside, written: shown, ...rest }) => ({ ...rest, edited: true, written: aside, aside: shown }))} className="font-medium text-rp-blue hover:underline [@media(pointer:coarse)]:block [@media(pointer:coarse)]:min-h-11">Swap them back</button></p>}
      {own && <OwnChecks runId={runId} checks={written} reads={reads} graded={current ? plan.data!.checks : null} onChange={setWritten} onSuggested={suggest} suggested={draft.written !== undefined} onUnfinished={setLoose} />}
    </Section>
    {!own && <Section title="On the original run" aside={saved?.kind === "experiment" && <CopyFixBrief experimentId={saved.experimentId} caseId={saved.caseId} />}>
      {!plan.data && (plan.isError ? <p className="text-[13px] text-rp-ink-muted">These checks could not be read on this run.</p>
        : <div className="space-y-2" aria-hidden="true"><Skeleton className="h-5 w-3/4" /><Skeleton className="h-4 w-1/2" /></div>)}
      {plan.data && <ul className={`-my-2 divide-y divide-rp-line-muted transition-opacity duration-200 ${current ? "" : "opacity-60"}`}>{plan.data.checks.map((check, index) => <CheckRow key={index} rule={check.rule} check={check} judgeWaiting={check.judge && check.status === "inconclusive" && plan.data!.judge.original > 0} />)}</ul>}
    </Section>}
    <Section title="Run it again">
      <div className="flex flex-wrap items-center gap-3"><label htmlFor={ids.runs} className="text-[13px] text-rp-ink">How many times</label>
        <Select id={ids.runs} value={runs} onChange={event => change({ runs: Number(event.target.value) })} className="w-20 [@media(pointer:coarse)]:h-11">{Array.from({ length: FIX_CHECK_LIMITS.MAX_RUNS }, (_, index) => <option key={index} value={index + 1}>{index + 1}</option>)}</Select>
        <span className="text-xs text-rp-ink-muted">{runs === 1 ? "One good run does not prove a fix." : "Every run must pass."}</span></div>
      <p className="mt-3 text-[13px] leading-5 text-rp-ink-soft [overflow-wrap:anywhere]">It sends the same input to {plan.data?.agent && !terminal ? <strong className="font-medium text-rp-ink">{plan.data.agent}</strong> : "your agent"}, with the code that is on disk now. If your agent is already running and does not reload changes by itself, restart it first.</p>
      {calls > 0 && !plan.data!.problem && <JudgeAgreement key={question} plan={plan.data!} runs={runs} agreed={!!agreed} onChange={value => setAnswer({ question, value })} />}
    </Section>
    <div className="sticky bottom-0 mt-auto border-t border-rp-line bg-rp-surface px-5 py-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:px-6">
      {terminal ? <div role="group" aria-label="From your terminal" className="space-y-2 text-[13px] leading-5 text-rp-ink">
        <p>{plan.data!.problem}</p>
        <CodeBlock inline code={terminalCommand(terminal.command, runs)} label="Copy command" caption="Command that checks the fix" />
        <p className="text-xs leading-5 text-rp-ink-soft">{TERMINAL_HINT[terminal.own ? "own" : "other"]} It asks before it runs your agent {times(runs)}. The answer then appears here as well.</p>
      </div> : <>
      <p className="text-[13px] leading-5 text-rp-ink"><strong className="font-medium">This runs your agent {times(runs)}.</strong> It may call paid models and change real data.</p>
      <Button className="mt-3 w-full sm:w-auto [@media(pointer:coarse)]:min-h-11" disabled={!!reason || !request} loading={start.isPending} aria-describedby={reason ? ids.why : undefined} onClick={() => { if (request) start.mutate(request); }}>Run my agent {times(runs)}</Button>
      {reason && <p id={ids.why} role={blocked ? "status" : undefined} className={`mt-2 flex items-start gap-1.5 text-xs leading-5 ${blocked ? "text-rp-ink" : "text-rp-ink-muted"}`}>{blocked && <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-rp-warning" />}<span className="min-w-0 break-words">{reason}{busy && current && !plan.data!.problem && <> <button type="button" onClick={() => onShow(busy.id)} className="block font-medium text-rp-blue hover:underline [@media(pointer:coarse)]:min-h-11">Open that check</button></>}</span></p>}
      {start.isError && <p role="alert" className="mt-2 text-xs leading-5 text-rp-danger">{errorText(start.error)}</p>}</>}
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
