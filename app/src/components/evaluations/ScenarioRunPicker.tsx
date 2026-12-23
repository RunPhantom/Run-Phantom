import { useId, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { listRunsPage } from "../../api/runs";
import { Button } from "../ui/button";
import { Field, Input, Select } from "../ui/input";
import { runOptionLabel } from "./EvaluationOverview";

export function ScenarioRunPicker({ value, onChange, onStart, busy, action }: {
  value: string; onChange: (value: string) => void; onStart: () => void; busy: boolean; action: ReactNode;
}) {
  const id = useId();
  const [manual, setManual] = useState(false);
  const recent = useQuery({
    queryKey: ["runs", "scenario-conversations"],
    queryFn: ({ signal }) => listRunsPage({ limit: "50", agentsOnly: "1" }, signal),
    gcTime: 0, retry: false,
  });
  const choices = recent.data?.runs.filter(run => run.convo_id?.trim()) ?? [];
  const typeId = manual || !!recent.error || (recent.isSuccess && !choices.length) || (!!value && !choices.some(run => run.id === value));
  return <div className="scenario-capture">
    <div className="scenario-source">
      <Field htmlFor={id} label={typeId ? "Run ID" : "Run in conversation"}>
        {typeId
          ? <Input id={id} placeholder="Paste an exact local run ID" value={value} autoComplete="off" spellCheck={false}
            maxLength={128} onChange={event => onChange(event.target.value)} />
          : <Select id={id} value={value} onChange={event => onChange(event.target.value)}>
            <option value="">{recent.isLoading ? "Loading runs…" : "Select any turn in a conversation"}</option>
            {choices.map(run => <option key={run.id} value={run.id}>{runOptionLabel(run)}…{run.id.slice(-4)}</option>)}
          </Select>}
      </Field>
      <Button variant="outline" size="icon" aria-label="Refresh recent runs" loading={recent.isFetching} onClick={() => void recent.refetch()}>
        {!recent.isFetching && <RefreshCw aria-hidden="true" />}
      </Button>
      {choices.length > 0 && !recent.error && <Button variant="ghost" size="sm" onClick={() => { onChange(""); setManual(!typeId); }}>
        {typeId ? "Choose recent" : "Enter run ID"}
      </Button>}
      <Button variant="outline" size="sm" disabled={!value.trim() || busy} onClick={onStart}>Start from messages</Button>
      {action}
    </div>
    {!typeId && value && <p className="evaluation-meta">Selected run <code>{value}</code></p>}
    <p className="evaluation-meta">
      {recent.error ? "Recent runs could not load. Enter an ID or refresh. " :
        recent.isSuccess && !choices.length ? "No conversation IDs in the last 50 runs. " : ""}
      One run selects its whole recorded conversation. Only the captured messages, calls and replies count.
    </p>
  </div>;
}
