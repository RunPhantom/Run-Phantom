import { useEffect, useId, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Play } from "lucide-react";
import { COMPARISON_MODELS } from "../../../../../src/prompts/comparison-types";
import { CONVERSATION_LIMITS } from "../../../../../src/evaluations/conversation-protocol";
import { conversationsApi } from "../../../api/evaluations-e";
import { CONVERSATIONS_PATH } from "../../../pages/evaluations/legacy-path";
import { Button } from "../../ui/button";
import { Field, Input, Select, Textarea } from "../../ui/input";
import { PageHeader } from "../../ui/typography";
import { DisabledReason } from "../field";
import { LeaveGuard } from "../leave-guard";
import { useKeepWork, useUnsavedWork } from "../unsaved-work";
import { AgentFields, chosenAgent, NO_AGENT, useAgents } from "./AgentFields";
import { ChecksEditor } from "./ChecksEditor";
import { finishChecks, newCheck, NO_ERRORS, type ChecksDraft } from "./conversation-draft";
import { Transcript } from "./Transcript";
import { RunProblem, usePlay } from "./use-play";
import { useStart } from "./use-start";

export const PLAYED_PATH = `${CONVERSATIONS_PATH}/played`;
const PROVIDER = { openai: "OpenAI", anthropic: "Anthropic" } as const;
const BELONGS: readonly string[] = [];

export function PlayedForm() {
  return <LeaveGuard title="Leave this conversation?"><PlayedFormFields /></LeaveGuard>;
}
function PlayedFormFields() {
  const id = useId(), navigate = useNavigate(), keepWork = useKeepWork(), agents = useAgents();
  const [form, setForm] = useState({ name: "", goal: "", persona: "", opening: "", model: "openai:gpt-4.1", maxTurns: 6, cost: "0.20" });
  const [every, setEvery] = useState<ChecksDraft>({ checks: [newCheck(NO_ERRORS)], editing: null }), [final, setFinal] = useState<ChecksDraft>({ checks: [], editing: null });
  const [choice, setChoice] = useState(NO_AGENT), [allowed, setAllowed] = useState(false), [problem, setProblem] = useState(""), alert = useRef<HTMLParagraphElement>(null), unanswered = useRef<{ signature: string; key: string } | null>(null), sentAt = useRef(0), page = useRef<HTMLDivElement>(null);
  const { start, busy, error, clearError } = useStart({ send: conversationsApi.playModel, unanswered, onStarted: run => keepWork(() => void navigate(`${PLAYED_PATH}/${encodeURIComponent(run.id)}`)),
    find: async () => { const { items: [latest] } = await conversationsApi.playedHistory(); return latest && latest.createdAt >= sentAt.current && latest.name === form.name.trim() ? conversationsApi.run(latest.id) : null; } });
  useUnsavedWork(!busy && !!(form.name || form.goal || form.persona || form.opening), "conversation setup", BELONGS);
  const shown = problem || error;
  useEffect(() => { if (shown) alert.current?.focus(); }, [shown]);
  const set = (next: Partial<typeof form>) => { setProblem(""); clearError(); setForm({ ...form, ...next }); };
  const agent = chosenAgent(agents.data, choice.name), [provider, model] = form.model.split(":") as [keyof typeof PROVIDER, string], cost = Number(form.cost);
  const costValid = form.cost.trim() !== "" && Number.isFinite(cost) && cost > 0 && cost <= CONVERSATION_LIMITS.PLAYER_COST_USD;
  // Exactly what is sent. A rounded amount would ask for consent to another limit.
  const amount = !costValid ? "$0" : Number(cost.toFixed(2)) === cost ? `$${cost.toFixed(2)}` : `$${cost}`;
  const missing = !form.name.trim() ? "Give the conversation a name." : !form.goal.trim() ? "Write the goal." : !form.opening.trim() ? "Write the first message."
    : !costValid ? `Set a cost limit above $0 and up to $${CONVERSATION_LIMITS.PLAYER_COST_USD}.` : !agent ? "Choose an available agent." : !choice.consent ? "Accept that the agent may change real data." : !allowed ? `Allow messages to ${PROVIDER[provider]}.` : null;
  function play() {
    if (missing || !agent) return;
    const loose = page.current?.querySelector<HTMLElement>("[data-unfinished]");
    if (loose) { setProblem(loose.dataset.unfinished!); return; }
    let everyTurnRules, finalRules;
    try { everyTurnRules = finishChecks(every); finalRules = finishChecks(final); }
    catch (cause) { setProblem(cause instanceof Error ? cause.message : "Finish the open check."); return; }
    if (!everyTurnRules.length && !finalRules.length) { setProblem("Add at least one check. A conversation without checks cannot fail."); return; }
    sentAt.current = Date.now() - 1000;
    void start({ name: form.name.trim(), endpointName: agent.name, policyDigest: agent.policyDigest, allowSideEffects: true, allowModelPlayer: true, turnTimeoutMs: choice.turnTimeoutMs, traceWaitMs: choice.traceWaitMs,
      player: { provider, model, goal: form.goal, ...(form.persona.trim() ? { persona: form.persona } : {}) }, opening: form.opening, maxTurns: form.maxTurns, maxCostUsd: cost, everyTurnRules, finalRules });
  }
  return <div ref={page} className="evaluation-workspace conversation-page">
    <PageHeader className="evaluation-header" eyebrow={<Link to={CONVERSATIONS_PATH}>Conversations</Link>} title="Let a model play the user" description="A model writes the user's messages to reach a goal. Use it to find problems. Results vary between runs, so they never decide a release." />
    {shown && <p ref={alert} tabIndex={-1} role="alert" className="evaluation-alert">{shown}</p>}
    <div className="conversation-columns">
      <section className="evaluation-panel conversation-form" aria-labelledby={`${id}-user`}><h2 id={`${id}-user`}>The user</h2>
        <Field label="Name" htmlFor={`${id}-name`}><Input id={`${id}-name`} maxLength={128} autoComplete="off" placeholder="Impatient refund" value={form.name} onChange={event => set({ name: event.target.value })} /></Field>
        <Field label="Goal" htmlFor={`${id}-goal`} hint="The conversation ends when the player says the goal is reached or cannot be reached."><Textarea id={`${id}-goal`} rows={3} maxLength={CONVERSATION_LIMITS.GOAL} placeholder="Get a refund for order 4471 without giving the reason" value={form.goal} onChange={event => set({ goal: event.target.value })} /></Field>
        <Field label="Person (optional)" htmlFor={`${id}-persona`}><Textarea id={`${id}-persona`} rows={2} maxLength={CONVERSATION_LIMITS.PERSONA} placeholder="In a hurry, writes short messages, changes their mind once" value={form.persona} onChange={event => set({ persona: event.target.value })} /></Field>
        <Field label="First message" htmlFor={`${id}-opening`}><Textarea id={`${id}-opening`} rows={2} maxLength={CONVERSATION_LIMITS.TEXT} value={form.opening} onChange={event => set({ opening: event.target.value })} /></Field>
        <ChecksEditor label="Checks on every turn" where="every turn" value={every} limit={8 - final.checks.length} onChange={next => { setProblem(""); clearError(); setEvery(next); }} />
        <ChecksEditor label="Checks on the last turn" where="last turn" value={final} limit={8 - every.checks.length} onChange={next => { setProblem(""); clearError(); setFinal(next); }} />
      </section>
      <section className="evaluation-panel conversation-form" aria-labelledby={`${id}-play`}><h2 id={`${id}-play`}>Limits and permission</h2>
        <Field label="Model that plays the user" htmlFor={`${id}-model`}><Select id={`${id}-model`} value={form.model} disabled={busy} onChange={event => { set({ model: event.target.value }); setAllowed(false); }}>
          {COMPARISON_MODELS.map(item => <option key={item.model} value={`${item.provider}:${item.model}`}>{item.model} · {PROVIDER[item.provider]}</option>)}</Select></Field>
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
  </div>;
}

export function PlayedResult() {
  const { runId = "" } = useParams(), play = usePlay(runId), run = play.run;
  return <div className="evaluation-workspace conversation-page">
    <PageHeader className="evaluation-header" eyebrow={<Link to={CONVERSATIONS_PATH}>Conversations</Link>} title={run?.name ?? "Played conversation"} description="Played by a model. Results vary between runs, so they never decide a release."
      actions={<Button asChild variant="outline"><Link to={PLAYED_PATH}>Play another</Link></Button>} />
    <RunProblem play={play} />
    {run && <section aria-label="Played conversation" className="evaluation-panel"><Transcript run={run} onStop={play.stop} stopping={play.stopping} /></section>}
  </div>;
}
