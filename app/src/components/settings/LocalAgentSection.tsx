import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import type { PolicyFile } from "../../../../src/evaluations/execution-protocol";
import { executionApi } from "../../api/evaluations-d";
import { useAgents } from "../../hooks/use-agents";
import { CodeBlock } from "../connect/CodeBlock";
import { Field, Select } from "../evaluations/field";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { policyAgents, policyCommand } from "./agent-policy";

const STATES: Record<PolicyFile["state"], string> = { unsupported: "Not available", missing: "Not set up", refused: "File refused", invalid: "File not valid", disabled: "Turned off", ready: "Ready" };
const GUIDE = "https://github.com/RunPhantom/Run-Phantom/blob/main/docs/dataset-execution.md#register-a-test-endpoint";

/** Says whether dataset cases can be run from here and what is missing. It reads two local files and never contacts the agent. */
export function LocalAgentSection() {
  const { data, error, isFetching, refetch } = useQuery({ queryKey: ["evaluations", "execution-capabilities", "settings"], queryFn: ({ signal }) => executionApi.capabilities(signal), retry: false, gcTime: 0, staleTime: 0 });
  const file = data?.policyFile, usable = data?.endpoints.some(item => item.available) ?? false;
  const { agents } = useAgents(), choices = policyAgents(agents), [chosen, setChosen] = useState(""), agent = choices.find(item => item.name === chosen) ?? choices[0];
  return <section id="settings-local-agent" aria-labelledby="settings-local-agent-heading" className="scroll-mt-6 border-t border-rp-line pt-6">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h3 id="settings-local-agent-heading" className="rp-subsection-title">Local agent for dataset cases</h3>
      <Button type="button" variant="outline" size="sm" disabled={isFetching} onClick={() => void refetch()}><RefreshCw aria-hidden="true" />Check again</Button>
    </div>
    <p className="settings-description mt-2">Run and compare can send dataset cases to an agent on this machine. Only you can allow that, in a file that this page never changes. Checking sends nothing to your agent.</p>
    {!data && !error && <p className="settings-description mt-3">Checking the local agent…</p>}
    {error && <div role="alert" className="settings-feedback settings-error mt-3"><p>Could not check the local agent. {error.message}</p></div>}
    {file && <dl className="settings-local-agent">
      <div><dt>Status</dt><dd data-agent-status><Badge tone={usable ? "success" : file.state === "refused" || file.state === "invalid" ? "danger" : "neutral"}>{usable ? "Ready" : file.state === "ready" ? "No agent ready" : STATES[file.state]}</Badge></dd></div>
      <div><dt>Policy file</dt><dd><code>{file.path}</code><span>{file.detail}</span></dd></div>
      <div><dt>Required access</dt><dd>A regular file that belongs to you, with mode <code>0600</code>, in a directory that only you can change.</dd></div>
      {data.endpoints.length > 0 && <div><dt>Agents</dt><dd><ul>{data.endpoints.map(item => <li key={item.name}><strong>{item.name}</strong> {item.available ? "Ready. It must be running when you start." : item.reason}</li>)}</ul></dd></div>}
    </dl>}
    {file?.state === "missing" && agent && <div className="mt-4 space-y-3">
      <p className="settings-description">To allow {choices.length > 1 ? "an agent" : <strong>{agent.name}</strong>}, run this command in a terminal, then choose Check again. Run it only for an agent that calls no paid model: each case is sent to it, and it may change real data.</p>
      {choices.length > 1 && <Field label="Agent to allow"><Select value={agent.name} onChange={event => setChosen(event.target.value)}>{choices.map(item => <option key={item.name} value={item.name}>{item.name}</option>)}</Select></Field>}
      <CodeBlock code={policyCommand(agent, file.path)} label="Copy policy command" caption="Shell · macOS or Linux" />
    </div>}
    {file && !usable && file.state !== "unsupported" && !(file.state === "missing" && agent) && <ol className="settings-description mt-3 list-decimal space-y-1 pl-5">
      <li>Start a free agent you control on <code>127.0.0.1</code>, and add its name and URL to the endpoints above.</li>
      <li>Create the policy file with the same name and URL, and allow only you to read it: <code className="break-all">chmod 600 {file.path}</code></li>
      <li>Choose Check again.</li>
    </ol>}
    <p className="mt-3 text-13"><a className="font-medium text-rp-blue hover:underline" href={GUIDE} target="_blank" rel="noopener noreferrer">See an example policy and what your agent must send</a></p>
  </section>;
}
