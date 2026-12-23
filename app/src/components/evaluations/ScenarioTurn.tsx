import { useId, useRef } from "react";
import { Link } from "react-router-dom";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { EVALUATION_LIMITS } from "../../../../src/evaluations/protocol";
import { SCENARIO_LIMITS, sameText, type MockCall, type ScenarioTurn, type TurnResult } from "../../../../src/evaluations/scenario";
import { Button } from "../ui/button";
import { Field, Input, Textarea } from "../ui/input";
import { Eyebrow } from "../ui/typography";

export function TurnEditor({ turn, index, simulation, onChange }: {
  turn: ScenarioTurn; index: number; simulation: boolean; onChange: (turn: ScenarioTurn) => void;
}) {
  const id = useId();
  const mockSection = useRef<HTMLElement>(null);
  const { mock } = turn;
  function changeCalls(calls: MockCall[], focusIndex?: number) {
    onChange({ ...turn, mock: { ...mock, calls } });
    if (focusIndex !== undefined) requestAnimationFrame(() => {
      const section = mockSection.current;
      (section?.querySelectorAll<HTMLInputElement>("input[type=text]")[focusIndex] ?? section?.querySelector<HTMLButtonElement>("[data-add-mock]"))?.focus();
    });
  }
  function updateCall(at: number, change: Partial<MockCall>) {
    changeCalls(mock.calls.map((call, i) => i === at ? { ...call, ...change } : call));
  }
  function moveCall(from: number, to: number) {
    const calls = [...mock.calls];
    calls.splice(to, 0, ...calls.splice(from, 1));
    changeCalls(calls, to);
  }
  return <>
    <Field htmlFor={id + "-user"} label="User message" hint={index > 0 && <>Use <code>{"{{previousReply}}"}</code> once to quote the previous agent reply.</>}>
      <Textarea id={id + "-user"} rows={2} maxLength={SCENARIO_LIMITS.text} value={turn.user} placeholder="What does the user say?"
        onChange={event => onChange({ ...turn, user: event.target.value })} />
    </Field>
    <section className="scenario-section" aria-label="Checkpoints">
      <Eyebrow marker tone="accent">Checkpoints</Eyebrow>
      <div className="scenario-pair">
        <Field htmlFor={id + "-tools"} label="Expected tools" hint="One per line, in order. Leave empty for no calls.">
          <Textarea id={id + "-tools"} rows={2} className="font-mono" spellCheck={false} placeholder="No tools"
            maxLength={SCENARIO_LIMITS.calls * (EVALUATION_LIMITS.MAX_NAME + 1)} value={turn.expectedTools.join("\n")}
            onChange={event => onChange({ ...turn, expectedTools: event.target.value ? event.target.value.split("\n") : [] })} />
        </Field>
        <Field htmlFor={id + "-reply"} label="Expected reply" hint="Match the exact text, including punctuation.">
          <Textarea id={id + "-reply"} rows={2} maxLength={SCENARIO_LIMITS.text} value={turn.expectedReply} placeholder="What should the agent say?"
            onChange={event => onChange({ ...turn, expectedReply: event.target.value })} />
        </Field>
      </div>
    </section>
    {simulation && <section ref={mockSection} className="scenario-section" aria-label="Scripted agent">
      <div className="scenario-line">
        <Eyebrow marker>Scripted agent</Eyebrow>
        <Button variant="outline" size="sm" data-add-mock disabled={mock.calls.length >= SCENARIO_LIMITS.calls}
          onClick={() => changeCalls([...mock.calls, { name: "", result: "", error: false }], mock.calls.length)}>
          <Plus aria-hidden="true" />Add mock call
        </Button>
      </div>
      {mock.calls.length >= SCENARIO_LIMITS.calls && <p className="evaluation-meta">This turn has the maximum of {SCENARIO_LIMITS.calls} mock calls.</p>}
      {mock.calls.map((call, i) => <fieldset key={i} className="scenario-mock">
        <legend className="sr-only">Mock call {i + 1}</legend>
        <div className="scenario-pair">
          <Field htmlFor={id + "-name-" + i} label={`Mock tool ${i + 1}`}>
            <Input type="text" id={id + "-name-" + i} className="font-mono" spellCheck={false} autoComplete="off" value={call.name}
              maxLength={EVALUATION_LIMITS.MAX_NAME} placeholder="Tool name" onChange={event => updateCall(i, { name: event.target.value })} />
          </Field>
          <Field htmlFor={id + "-result-" + i} label={`Mock result ${i + 1}`}>
            <Textarea id={id + "-result-" + i} rows={1} maxLength={SCENARIO_LIMITS.text} value={call.result} placeholder="What does the tool return?"
              onChange={event => updateCall(i, { result: event.target.value })} />
          </Field>
        </div>
        <div className="scenario-line">
          <label className="scenario-error-toggle">
            <input type="checkbox" checked={call.error} onChange={event => updateCall(i, { error: event.target.checked })} />
            Simulate error
          </label>
          <div className="scenario-actions">
            {mock.calls.length > 1 && <>
              <Button variant="ghost" size="icon" aria-label={`Move mock call ${i + 1} earlier`} disabled={!i} onClick={() => moveCall(i, i - 1)}><ArrowUp aria-hidden="true" /></Button>
              <Button variant="ghost" size="icon" aria-label={`Move mock call ${i + 1} later`} disabled={i === mock.calls.length - 1} onClick={() => moveCall(i, i + 1)}><ArrowDown aria-hidden="true" /></Button>
            </>}
            <Button variant="ghost" size="sm" aria-label={`Remove mock call ${i + 1}`} onClick={() => changeCalls(mock.calls.filter((_, at) => at !== i), Math.min(i, mock.calls.length - 2))}>
              <Trash2 aria-hidden="true" />Remove
            </Button>
          </div>
        </div>
      </fieldset>)}
      <Field htmlFor={id + "-script"} label="Scripted reply" hint={<>Use <code>{"{{lastResult}}"}</code> once to insert the last mock result.</>}>
        <Textarea id={id + "-script"} rows={2} maxLength={SCENARIO_LIMITS.text} value={mock.reply} placeholder="What does the simulated agent say?"
          onChange={event => onChange({ ...turn, mock: { ...mock, reply: event.target.value } })} />
      </Field>
    </section>}
  </>;
}

function displayed(text: string | null) {
  return text === null ? <em>Unavailable</em> : text === "" ? <em>Empty response</em> : text;
}

export function TurnReport({ turn, result }: { turn: ScenarioTurn; result: TurnResult }) {
  const { actual, expectedInput, reasons } = result;
  const runPath = actual.runId && `/runs/${encodeURIComponent(actual.runId)}`;
  const unrecorded = actual.unrecorded && !actual.unrecorded.contentMissing && !actual.unrecorded.modelCallMissing && (actual.unrecorded.tools ?? ["Unnamed tool"]);
  return <>
    {reasons.length > 0 && <ul className="scenario-issues" data-outcome={result.status}>
      {reasons.map((reason, i) => <li key={i}>{reason}</li>)}
    </ul>}
    <div className="scenario-line">
      <h3>User message</h3>
      {runPath && <Link to={runPath}>Open captured run</Link>}
    </div>
    {!sameText(actual.input, expectedInput) ? <dl className="scenario-pair">
      <div><dt>Expected</dt><dd>{displayed(expectedInput)}</dd></div>
      <div><dt>Captured</dt><dd>{displayed(actual.input)}</dd></div>
    </dl> : <p className="scenario-message">{displayed(expectedInput)}</p>}
    <dl className="scenario-pair scenario-section">
      <div><dt>Expected tools</dt><dd>{turn.expectedTools.length > 0
        ? <ol>{turn.expectedTools.map((name, i) => <li key={i}><code>{name}</code></li>)}</ol>
        : "No calls"}</dd></div>
      <div><dt>{actual.runId ? "Captured tools" : actual.unavailable ? "Observed tools" : "Mock tools"}</dt>
        <dd>{!actual.calls.length ? actual.unavailable ? <em>Unavailable</em> : actual.unrecorded ? "No recorded calls" : "No calls" :
          <ol>{actual.calls.map((call, i) => <li key={i}>
            {call.spanId && runPath ? <Link to={`${runPath}/span/${encodeURIComponent(call.spanId)}`}><code>{call.name}</code></Link> : <code>{call.name}</code>}
            {call.error && <strong className="text-rp-danger"> · Error</strong>}
            {call.result !== undefined && <p className="evaluation-meta">{displayed(call.result)}</p>}
          </li>)}</ol>}
          {unrecorded && <ul className="scenario-unrecorded" aria-label="Requested without a recorded run">
            {unrecorded.map(name => <li key={name}>{actual.unrecorded?.tools ? <code>{name}</code> : name} · Requested, no recorded run</li>)}
          </ul>}</dd>
      </div>
    </dl>
    <dl className="scenario-pair scenario-section">
      <div><dt>Expected reply</dt><dd>{turn.expectedReply}</dd></div>
      <div><dt>{actual.runId ? "Captured reply" : actual.unavailable ? "Observed reply" : "Scripted reply"}</dt><dd>{displayed(actual.reply)}</dd></div>
    </dl>
  </>;
}
