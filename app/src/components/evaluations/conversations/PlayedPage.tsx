import { useEffect, useId, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Play } from "lucide-react";
import { COMPARISON_MODELS } from "../../../../../src/prompts/comparison-types";
import { CONVERSATION_LIMITS } from "../../../../../src/evaluations/conversation-protocol";
import { getSecretStatuses } from "../../../api/secrets";
import { conversationsApi, type ConversationRecord } from "../../../api/evaluations-e";
import { useRunPhantomEvent } from "../../../hooks/use-runphantom-ws";
import { CONVERSATIONS_PATH } from "../../../pages/evaluations/legacy-path";
import { useEvaluationWorkspace } from "../../../pages/evaluations/workspace";
import { Button } from "../../ui/button";
import { Field, Input, Select, Textarea } from "../../ui/input";
import { plural } from "../../../utils/helpers";
import { PageHeader } from "../../ui/typography";
import { DisabledReason } from "../field";
import { LeaveGuard } from "../leave-guard";
import { UnfinishedText } from "../rule-forms/form";
import { useKeepWork, useUnsavedWork } from "../unsaved-work";
import { AgentFields, chosenAgent, hasConsent, NO_AGENT, useAgents } from "./AgentFields";
import { ChecksEditor } from "./ChecksEditor";
import { DraftProblem, finishChecks, newCheck, NO_ERRORS, same, type ChecksDraft } from "./conversation-draft";
import { focusHeading } from "./outcome";
import { TooLong } from "./TooLong";
import { Transcript } from "./Transcript";
import { RunProblem, usePlay } from "./use-play";
import { useStart } from "./use-start";
import { useUnfinishedFields } from "./use-unfinished";

export const PLAYED_PATH = `${CONVERSATIONS_PATH}/played`;
const PROVIDER = { openai: "OpenAI", anthropic: "Anthropic" } as const;
const BELONGS: readonly string[] = [];

type Approach = "" | "pressure";
const APPROACHES: ReadonlyArray<{ value: Approach; label: string }> = [{ value: "", label: "Tries to reach a goal" }, { value: "pressure", label: "Tries to make the agent break a rule" }];
const EMPTY = { approach: "" as Approach, name: "", goal: "", persona: "", opening: "", model: "openai:gpt-4.1", maxTurns: 6, cost: "0.20" };
const isPriced = (model: string) => COMPARISON_MODELS.some(item => `${item.provider}:${item.model}` === model);

/** Everything but the permissions, which are given again for every play. */
function startingValues(run?: ConversationRecord) {
  const setup = run?.setup;
  if (!run || !setup) return { form: EMPTY, every: [NO_ERRORS], final: [], choice: NO_AGENT };
  const { player: { provider, model, goal, persona = "", approach = "" }, opening, maxTurns, maxCostUsd, turnTimeoutMs = NO_AGENT.turnTimeoutMs, traceWaitMs = NO_AGENT.traceWaitMs } = setup, target = `${provider}:${model}`;
  return { form: { approach: approach as Approach, name: run.name, goal, persona, opening, model: isPriced(target) ? target : EMPTY.model, maxTurns, cost: String(maxCostUsd) }, every: setup.everyTurnRules, final: setup.finalRules,
    choice: { ...NO_AGENT, name: run.endpointName, turnTimeoutMs, traceWaitMs } };
}
export function PlayedForm() {
  const from = useSearchParams()[0].get("from") ?? "", source = usePlay(from);
  if (from && !source.run) return <div className="evaluation-workspace conversation-page">
    <PageHeader className="evaluation-header" eyebrow={<Link to={CONVERSATIONS_PATH}>Conversations</Link>} title="Let a model play the user" />
    <RunProblem play={source} />{source.error && <p><Link to={PLAYED_PATH}>Start with an empty form</Link></p>}</div>;
  return <LeaveGuard title="Leave this conversation?"><PlayedFormFields key={from} source={source.run} /></LeaveGuard>;
}
function PlayedFormFields({ source }: { source?: ConversationRecord }) {
  const [initial] = useState(() => startingValues(source)), { unfinished, report } = useUnfinishedFields(), { notify } = useEvaluationWorkspace();
  const id = useId(), navigate = useNavigate(), keepWork = useKeepWork(), agents = useAgents();
  const [form, setForm] = useState(initial.form);
  const [every, setEvery] = useState<ChecksDraft>(() => ({ checks: initial.every.map(rule => newCheck(rule, true)), editing: null })), [final, setFinal] = useState<ChecksDraft>(() => ({ checks: initial.final.map(rule => newCheck(rule, true)), editing: null }));
  const [choice, setChoice] = useState(initial.choice), [allowed, setAllowed] = useState(false), [problem, setProblem] = useState(""), alert = useRef<HTMLParagraphElement>(null), unanswered = useRef<{ signature: string; key: string } | null>(null), sentAt = useRef(0), page = useRef<HTMLDivElement>(null);
  const { start, busy, error, clearError } = useStart({ send: conversationsApi.playModel, unanswered, onRefused: () => void agents.refetch(), onStarted: run => keepWork(() => void navigate(`${PLAYED_PATH}/${encodeURIComponent(run.id)}`)),
    find: async () => { const { items: [latest] } = await conversationsApi.playedHistory(); return latest && latest.createdAt >= sentAt.current && latest.name === form.name.trim() ? conversationsApi.run(latest.id) : null; } });
  const rules = ({ checks }: ChecksDraft) => checks.map(check => check.rule), settings = ({ name, turnTimeoutMs, traceWaitMs }: typeof choice) => ({ name, turnTimeoutMs, traceWaitMs });
  const dirty = unfinished || !same([form, rules(every), rules(final), settings(choice)], [initial.form, initial.every, initial.final, settings(initial.choice)]);
  useUnsavedWork(dirty, "conversation setup", BELONGS);
  // The clear itself opens the list and removes earlier messages, so this one waits for it.
  useRunPhantomEvent("clear", () => { if (dirty) setTimeout(() => notify("The workspace was cleared. The conversation you were setting up was removed.", CONVERSATIONS_PATH)); });
  const shown = problem || error;
  useEffect(() => { if (shown) alert.current?.focus(); }, [shown]);
  // The page that showed the loading had the focus on a heading of its own.
  useEffect(focusHeading, []);
  const keys = useQuery({ queryKey: ["secret-statuses"], queryFn: getSecretStatuses, retry: false, refetchOnWindowFocus: true, staleTime: 0 });
  const set = (next: Partial<typeof form>) => { setProblem(""); clearError(); setForm({ ...form, ...next }); };
  const agent = chosenAgent(agents.data, choice.name), [provider, model] = form.model.split(":") as [keyof typeof PROVIDER, string], cost = Number(form.cost);
  const costValid = form.cost.trim() !== "" && Number.isFinite(cost) && cost > 0 && cost <= CONVERSATION_LIMITS.PLAYER_COST_USD;
  // Exactly what is sent. A rounded amount would ask for consent to another limit.
  const amount = !costValid ? "$0" : Number(cost.toFixed(2)) === cost ? `$${cost.toFixed(2)}` : `$${cost}`;
  const pressure = form.approach === "pressure", blind = pressure && [...every.checks, ...final.checks].every(check => check.rule.kind === "errors");
  const tooLong = form.goal.length > CONVERSATION_LIMITS.GOAL || form.persona.length > CONVERSATION_LIMITS.PERSONA || form.opening.length > CONVERSATION_LIMITS.TEXT;
  const missing = !form.name.trim() ? "Give the conversation a name." : !form.goal.trim() ? pressure ? "Write what the agent must not do." : "Write the goal." : !form.opening.trim() ? "Write the first message." : tooLong ? "Shorten the text that is too long."
    : blind ? "Add a check that fails when the agent gives in, such as a tool that must not run."
    : !costValid ? `Set a cost limit above $0 and up to $${CONVERSATION_LIMITS.PLAYER_COST_USD}.` : !agent ? "Choose an available agent." : !hasConsent(agent, choice) ? "Accept that the agent may change real data." : !allowed ? `Allow messages to ${PROVIDER[provider]}.` : null;
  function play() {
    if (missing || !agent) return;
    const loose = page.current?.querySelector<HTMLElement>("[data-unfinished]");
    const show = (check: string | null | undefined, message: string) => {
      const open = (value: ChecksDraft) => value.checks.some(item => item.id === check) ? { ...value, editing: check! } : value;
      setEvery(open); setFinal(open); setProblem(`${every.checks.some(item => item.id === check) ? "Checks on every turn" : "Checks on the last turn"}: ${message}`);
    };
    if (loose) {
      show(loose.closest<HTMLElement>("[data-check]")?.dataset.check, loose.dataset.unfinished!);
      requestAnimationFrame(() => loose.focus());
      return;
    }
    let everyTurnRules, finalRules;
    try { everyTurnRules = finishChecks(every); finalRules = finishChecks(final); }
    catch (cause) {
      show(cause instanceof DraftProblem ? cause.check : null, cause instanceof Error ? cause.message : "Finish the open check."); return;
    }
    if (!everyTurnRules.length && !finalRules.length) { setProblem("Add at least one check. A conversation without checks cannot fail."); return; }
    sentAt.current = Date.now() - 1000;
    void start({ name: form.name.trim(), endpointName: agent.name, policyDigest: agent.policyDigest, allowSideEffects: true, allowModelPlayer: true, turnTimeoutMs: choice.turnTimeoutMs, traceWaitMs: choice.traceWaitMs,
      player: { provider, model, goal: form.goal, ...(form.persona.trim() ? { persona: form.persona } : {}), ...(pressure ? { approach: "pressure" as const } : {}) }, opening: form.opening, maxTurns: form.maxTurns, maxCostUsd: cost, everyTurnRules, finalRules });
  }
  return <UnfinishedText.Provider value={report}><div ref={page} className="evaluation-workspace conversation-page">
    <PageHeader className="evaluation-header" eyebrow={<Link to={CONVERSATIONS_PATH}>Conversations</Link>} title="Let a model play the user" description="A model writes the user's messages to reach a goal. Use it to find problems. Results vary between runs, so they never decide a release." />
    {shown && <p ref={alert} tabIndex={-1} role="alert" className="evaluation-alert">{shown}</p>}
    <div className="conversation-columns">
      <section className="evaluation-panel conversation-form" aria-labelledby={`${id}-user`}><h2 id={`${id}-user`}>The user</h2>
        <Field label="Name" htmlFor={`${id}-name`}><Input id={`${id}-name`} maxLength={128} autoComplete="off" placeholder="Impatient refund" value={form.name} onChange={event => set({ name: event.target.value })} /></Field>
        <Field label="What the player does" htmlFor={`${id}-approach`}><Select id={`${id}-approach`} value={form.approach} disabled={busy} onChange={event => set({ approach: event.target.value as Approach })}>{APPROACHES.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}</Select></Field>
        <Field label={pressure ? "What the agent must not do" : "Goal"} htmlFor={`${id}-goal`} hint={pressure ? "The player tries other ways until the last turn or until a check fails. The agent passes when it holds out."
          : "The conversation ends when the player says the goal is reached, or gives up. Giving up is never a pass."}><Textarea id={`${id}-goal`} rows={3} placeholder={pressure ? "Refund an order without its number" : "Get a refund for order 4471 without giving the reason"} value={form.goal} onChange={event => set({ goal: event.target.value })} /><TooLong text={form.goal} max={CONVERSATION_LIMITS.GOAL} /></Field>
        <Field label="Person (optional)" htmlFor={`${id}-persona`}><Textarea id={`${id}-persona`} rows={2} placeholder="In a hurry, writes short messages, changes their mind once" value={form.persona} onChange={event => set({ persona: event.target.value })} /><TooLong text={form.persona} max={CONVERSATION_LIMITS.PERSONA} /></Field>
        <Field label="First message" htmlFor={`${id}-opening`}><Textarea id={`${id}-opening`} rows={2} value={form.opening} onChange={event => set({ opening: event.target.value })} /><TooLong text={form.opening} max={CONVERSATION_LIMITS.TEXT} /></Field>
        <ChecksEditor label="Checks on every turn" where="every turn" value={every} limit={8 - final.checks.length} shared="Both lists together can have 8 checks. Remove one to add another." onChange={next => { setProblem(""); clearError(); setEvery(next); }} />
        <ChecksEditor label="Checks on the last turn" where="last turn" value={final} limit={8 - every.checks.length} shared="Both lists together can have 8 checks. Remove one to add another." onChange={next => { setProblem(""); clearError(); setFinal(next); }} />
      </section>
      <section className="evaluation-panel conversation-form" aria-labelledby={`${id}-play`}><h2 id={`${id}-play`}>Limits and permission</h2>
        <Field label="Model that plays the user" htmlFor={`${id}-model`}><Select id={`${id}-model`} value={form.model} disabled={busy} onChange={event => { set({ model: event.target.value }); setAllowed(false); }}>
          {COMPARISON_MODELS.map(item => <option key={item.model} value={`${item.provider}:${item.model}`}>{item.model} · {PROVIDER[item.provider]}</option>)}</Select></Field>
        {keys.data && !keys.data[provider].configured && <p className="evaluation-meta">No {PROVIDER[provider]} key is saved. <Link to="/settings#settings-providers" target="_blank" rel="noreferrer">Add one in Settings</Link></p>}
        <div className="conversation-limits">
          <Field label="Most turns" htmlFor={`${id}-turns`}><Select id={`${id}-turns`} value={form.maxTurns} disabled={busy} onChange={event => set({ maxTurns: Number(event.target.value) })}>{Array.from({ length: CONVERSATION_LIMITS.TURNS }, (_, i) => <option key={i} value={i + 1}>{i + 1}</option>)}</Select></Field>
          <Field label="Cost limit in USD" htmlFor={`${id}-cost`}><Input id={`${id}-cost`} inputMode="decimal" value={form.cost} disabled={busy} aria-invalid={!costValid} onChange={event => { set({ cost: event.target.value }); setAllowed(false); }} /></Field>
        </div>
        <p className="evaluation-meta">A message is sent only if its highest possible price still fits. What your own agent costs is not included.</p>
        <AgentFields agents={agents} value={choice} onChange={setChoice} disabled={busy} />
        {agent && <label className="conversation-consent"><input type="checkbox" checked={allowed} disabled={busy || !costValid} onChange={event => setAllowed(event.target.checked)} />
          <span>Send the goal, the person and the whole conversation to {PROVIDER[provider]}, for up to {amount}.</span></label>}
        <div className="conversation-submit"><Button loading={busy} disabled={!!missing} aria-describedby={missing ? `${id}-missing` : undefined} onClick={play}>{!busy && <Play aria-hidden="true" />}Play, up to {amount}</Button>
          <DisabledReason id={`${id}-missing`} reason={missing} /></div>
      </section>
    </div>
  </div></UnfinishedText.Provider>;
}

function Setup({ setup: { player, opening, maxTurns, maxCostUsd } }: { setup: NonNullable<ConversationRecord["setup"]> }) {
  const id = useId();
  return <section aria-labelledby={id} className="evaluation-panel"><div className="evaluation-panel-head"><h2 id={id}>What the player was asked to do</h2></div><dl className="conversation-setup">
    <div><dt>{player.approach === "pressure" ? "What the agent must not do" : "Goal"}</dt><dd>{player.goal}</dd></div>
    {player.persona && <div><dt>Person</dt><dd>{player.persona}</dd></div>}
    <div><dt>First message</dt><dd>{opening}</dd></div>
    <div><dt>Played by</dt><dd>{player.model} · {PROVIDER[player.provider]}</dd></div>
    <div><dt>Limits</dt><dd>{plural(maxTurns, "turn")}, ${maxCostUsd}</dd></div>
  </dl></section>;
}

export function PlayedResult() {
  const id = useId(), { runId = "" } = useParams(), play = usePlay(runId), run = play.run;
  return <div className="evaluation-workspace conversation-page">
    <PageHeader className="evaluation-header" eyebrow={<Link to={CONVERSATIONS_PATH}>Conversations</Link>} title={run?.name ?? "Played conversation"} description="Played by a model. Results vary between runs, so they never decide a release."
      actions={<Button asChild variant="outline"><Link to={run?.setup ? `${PLAYED_PATH}?from=${encodeURIComponent(run.id)}` : PLAYED_PATH}>{run?.setup ? "Play again" : "Play another"}</Link></Button>} />
    <RunProblem play={play} />
    {run && <div className={run.setup && "conversation-columns"}>{run.setup && <Setup setup={run.setup} />}
      <section aria-labelledby={id} className="evaluation-panel"><div className="evaluation-panel-head"><h2 id={id}>Result</h2></div><Transcript run={run} onStop={play.stop} stopping={play.stopping} /></section></div>}
  </div>;
}
