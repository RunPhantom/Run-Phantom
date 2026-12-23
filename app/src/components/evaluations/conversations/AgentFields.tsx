import { useId } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import type { ExecutionCapabilities } from "../../../../../src/evaluations/execution-protocol";
import { CONVERSATION_LIMITS } from "../../../../../src/evaluations/conversation-protocol";
import { datasetExecutionApi } from "../../../api/dataset-execution";
import { Button } from "../../ui/button";
import { Field, Select } from "../../ui/input";

/** `accepted` is the policy that the person agreed to, so another one has to be accepted again. */
export interface AgentChoice { name: string; accepted: string; turnTimeoutMs: number; traceWaitMs: number }
export const NO_AGENT: AgentChoice = { name: "", accepted: "", turnTimeoutMs: CONVERSATION_LIMITS.TURN_MS, traceWaitMs: CONVERSATION_LIMITS.WAIT_MS };
/** Reading this sends nothing to an agent. */
export function useAgents() {
  return useQuery({ queryKey: ["evaluations", "conversation-agents"], queryFn: ({ signal }) => datasetExecutionApi.capabilities(signal), staleTime: 0, gcTime: 0, retry: false });
}
export const readyAgents = (data: ExecutionCapabilities | undefined) => data?.enabled ? data.endpoints.filter(item => item.available) : [];
/** The only ready agent is chosen without asking. */
export const chosenAgent = (data: ExecutionCapabilities | undefined, name: string) => {
  const ready = readyAgents(data);
  return ready.find(item => item.name === name) ?? (ready.length === 1 ? ready[0] : undefined);
};
export const hasConsent = (agent: ReturnType<typeof chosenAgent>, { accepted }: AgentChoice) => !!agent && accepted === agent.policyDigest;

const TURN_LIMITS = [10_000, 30_000, 60_000, 120_000], TRACE_LIMITS = [5000, 10_000, 30_000];
/** An earlier play can have been started with a limit that is not in the list. */
function Limits({ from, value }: { from: readonly number[]; value: number }) {
  return [...new Set([...from, value])].sort((a, b) => a - b).map(ms => <option key={ms} value={ms}>{ms === 120_000 ? "2 minutes" : `${ms / 1000} ${ms === 1000 ? "second" : "seconds"}`}</option>);
}

export function AgentFields({ agents, value, onChange, disabled }: { agents: ReturnType<typeof useAgents>; value: AgentChoice; onChange: (value: AgentChoice) => void; disabled: boolean }) {
  const id = useId(), ready = readyAgents(agents.data), agent = chosenAgent(agents.data, value.name);
  if (agents.isLoading) return <p role="status" className="evaluation-meta">Looking for local agents…</p>;
  if (!ready.length) {
    const reasons = [agents.error?.message ?? agents.data?.reason, ...(agents.data?.endpoints ?? []).map(item => `${item.name}: ${item.reason}`)].filter(reason => reason && reason !== "Dataset execution is disabled by the local policy.");
    return <div className="evaluation-empty-note space-y-2">
      <p className="font-medium text-rp-ink">Connect a local agent to play this conversation.</p>
      {reasons.map(reason => <p key={reason}>{reason}</p>)}
      <p>Run Phantom only calls an agent that you list in <code>~/.runphantom/<wbr />agents.json</code> and allow in <code>~/.runphantom/<wbr />dataset-execution-policy.json</code>.</p>
      <div className="flex flex-wrap items-center gap-3">
        <Link to="/settings#settings-local-agent">See what is missing in Settings</Link>
        <Button size="sm" variant="outline" loading={agents.isFetching} onClick={() => void agents.refetch()}>Check again</Button>
        <a href="https://github.com/RunPhantom/Run-Phantom/blob/main/docs/dataset-execution.md#register-a-test-endpoint" target="_blank" rel="noopener noreferrer">How to connect an agent</a>
      </div>
    </div>;
  }
  return <div className="grid gap-4">
    {ready.length > 1 ? <Field label="Agent" htmlFor={`${id}-agent`}><Select id={`${id}-agent`} disabled={disabled} value={value.name} onChange={event => onChange({ ...value, name: event.target.value, accepted: "" })}>
      <option value="">Choose an agent</option>{ready.map(item => <option key={item.name}>{item.name}</option>)}
    </Select></Field> : <p><span className="rp-field-label">Agent</span> <strong>{agent!.name}</strong></p>}
    <details><summary>Time limits</summary><div className="conversation-limits">
      <Field label="Time for each turn" htmlFor={`${id}-turn`}><Select id={`${id}-turn`} disabled={disabled} value={value.turnTimeoutMs} onChange={event => onChange({ ...value, turnTimeoutMs: Number(event.target.value) })}>
        <Limits from={TURN_LIMITS} value={value.turnTimeoutMs} /></Select></Field>
      <Field label="Wait for the trace" htmlFor={`${id}-trace`}><Select id={`${id}-trace`} disabled={disabled} value={value.traceWaitMs} onChange={event => onChange({ ...value, traceWaitMs: Number(event.target.value) })}>
        <Limits from={TRACE_LIMITS} value={value.traceWaitMs} /></Select></Field>
    </div></details>
    <label className="conversation-consent"><input type="checkbox" checked={hasConsent(agent, value)} disabled={disabled || !agent} onChange={event => onChange({ ...value, accepted: event.target.checked ? agent!.policyDigest : "" })} />
      <span>My agent may change real data during this conversation. I accept that.</span></label>
  </div>;
}
