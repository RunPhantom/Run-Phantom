import { useEffect, useId, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
import { EVIDENCE_RUBRIC_EVALUATOR_VERSION, evaluatorVersion } from "../../../../../src/evaluations/evaluator-versions";
import { isReasoningModel, judgeEvidence, judgeInputs } from "../../../../../src/evaluations/judge-request";
import { EVALUATION_LIMITS as L, type RubricRule, type Snapshot } from "../../../../../src/evaluations/protocol";
import { COMPARISON_MODELS, newestFirst } from "../../../../../src/prompts/comparison-types";
import { judgesApi } from "../../../api/evaluations-b";
import { getSecretOverview } from "../../../api/secrets";
import { Button } from "../../ui/button";
import { fieldClassName, Input } from "../../ui/input";
import { Field, Select } from "../field";
import { PROVIDER_NAMES, requirementId, sentText } from "../judge-text";
import { RubricPresets } from "../RubricPresets";

export const DEFAULT_JUDGE_MODEL = "gpt-6-luna";
const REQUIREMENTS_NAME = "Requirements";
const textarea = `${fieldClassName} min-h-20 resize-y py-2 leading-5`;
/** The numbers stay text while someone types them. */
export interface RubricDraft { provider: RubricRule["provider"]; model: string; rubric: string; threshold: string; evidence?: RubricRule["evidence"]; requirements?: RubricRule["requirements"]; reasoning?: RubricRule["reasoning"] }
type Mode = "requirements" | "general" | "score";

export function newRubricDraft(): RubricDraft {
  return { provider: "openai", model: DEFAULT_JUDGE_MODEL, rubric: "", threshold: "1", evidence: { toolPath: true, toolResults: true }, requirements: [{ id: "", text: "" }] };
}
const asRule = (draft: RubricDraft): RubricRule => ({ kind: "rubric", ...draft, threshold: Number(draft.threshold) });
const modeOf = (draft: RubricDraft): Mode => draft.requirements ? "requirements" : evaluatorVersion(asRule(draft)) === EVIDENCE_RUBRIC_EVALUATOR_VERSION ? "general" : "score";

/** Throws with what is missing, as the other checks do. */
export function buildRubric({ provider, model, rubric, threshold, evidence, requirements, reasoning }: RubricDraft): RubricRule {
  const score = Number(threshold);
  if (!threshold.trim() || !Number.isFinite(score) || score < 0) throw new Error("Passing score must be a non-negative number.");
  if (score > 1) throw new Error("Passing score must be from 0 to 1.");
  if (!model.trim()) throw new Error("Choose a judge model.");
  const written = requirements?.map(({ id, text }) => ({ id, text: text.trim().replace(/\s*[\r\n]+\s*/g, " ") })).filter(item => item.text);
  if (written && !written.length) throw new Error("Write at least one requirement for the judge.");
  if (!written && !rubric.trim()) throw new Error("Model and rubric are required.");
  const taken = new Set(written?.map(item => item.id).filter(Boolean));
  return { kind: "rubric", provider, model: model.trim(), rubric: written && !rubric.trim() ? REQUIREMENTS_NAME : rubric, threshold: score, ...(evidence ? { evidence } : {}),
    ...(written ? { requirements: written.map(({ id, text }) => { const name = id || requirementId(text, taken); taken.add(name); return { id: name, text }; }) } : {}), ...(reasoning ? { reasoning } : {}) };
}
export function rubricLabel(rule: RubricRule): string {
  const judge = `${rule.provider} / ${rule.model}`;
  if (rule.requirements) return `${rule.rubric === REQUIREMENTS_NAME ? "Meets" : `${rule.rubric}: meets`} ${rule.requirements.length === 1 ? "1 requirement" : `${rule.requirements.length} requirements`} · ${judge}`;
  return evaluatorVersion(rule) === EVIDENCE_RUBRIC_EVALUATOR_VERSION ? `Meets the rubric · ${judge}` : `${judge}: score ≥ ${rule.threshold}`;
}

function Warning({ children }: { children: string }) { return <p role="status" className="judge-warning">{children}</p>; }

/** What the judge would see of this run. Shown before the check is saved, because a judge without the agent's rules passes answers that break them. */
function SourceEvidence({ rule, source, expectedAnswer }: { rule: RubricRule; source: Snapshot | null | undefined; expectedAnswer: string }) {
  if (!source) return <p className="rp-field-hint">Choose a source run to see whether its system prompt and tool steps were captured.</p>;
  const prompt = source.context?.systemPrompt, evidence = judgeEvidence(rule, source, source.input, expectedAnswer || undefined);
  const missing = evidence.gap === null && evidence.missing ? <Warning>{`Part of this run was not recorded, so this check can fail on it but not pass. ${evidence.missing.reason}`}</Warning> : null;
  if (!prompt || prompt.status === "missing") return <>
    <Warning>{rule.requirements ? "This run has no system prompt. The judge will not see your agent's own rules and can miss when they are broken. Write every rule that matters as a requirement, or capture the system prompt."
      : "This run has no system prompt, so a general rubric cannot be judged on it. Write separate requirements, or capture the system prompt."}</Warning>
    {rule.requirements && evidence.gap !== null && <Warning>{`On this run the judge could not check this. ${evidence.gap}.`.replace(/\.\.$/, ".")}</Warning>}
    {missing}
  </>;
  return <>
    {evidence.gap !== null && <Warning>{`On this run the judge could not check this. ${evidence.gap}.`.replace(/\.\.$/, ".")}</Warning>}
    {missing}
    {prompt.status === "available" && <details className="judge-prompt"><summary>System prompt the judge will see</summary><pre tabIndex={0} aria-label="Captured system prompt">{prompt.values.join("\n\n")}</pre></details>}
  </>;
}

export function RubricForm({ draft, onChange, source, expectedAnswer = "" }: { draft: RubricDraft; onChange: (draft: RubricDraft) => void; source?: Snapshot | null; expectedAnswer?: string }) {
  const models = useId(), list = useRef<HTMLOListElement>(null), add = useRef<HTMLButtonElement>(null);
  const mode = modeOf(draft), rule = asRule(draft), { evidence = {}, requirements = [] } = draft, reasoning = isReasoningModel(rule);
  const untouched = draft.provider === "openai" && draft.model === DEFAULT_JUDGE_MODEL && !draft.rubric && requirements.length === 1 && !requirements[0].text;
  const local = useQuery({ queryKey: ["evaluations", "judges", "local"], queryFn: ({ signal }) => judgesApi.local(signal), enabled: draft.provider === "local" || untouched, staleTime: 0 });
  const keys = useQuery({ queryKey: ["evaluations", "judges", "keys"], queryFn: getSecretOverview, retry: false });
  const hostedKey = draft.provider === "local" || !keys.data ? null : keys.data.keys[draft.provider]?.configured === true;
  const readyLocal = local.data?.available ? local.data.model : null, chosen = useRef(false);
  // A new check starts with a judge that can answer. Whatever a person has chosen stays.
  useEffect(() => { if (!chosen.current && untouched && hostedKey === false && readyLocal) { chosen.current = true; onChange({ ...draft, provider: "local", model: readyLocal }); } });
  const change = (patch: Partial<RubricDraft>) => {
    const next = { ...draft, ...patch };
    if (next.reasoning && !isReasoningModel(asRule(next))) delete next.reasoning;
    onChange(next);
  };
  function chooseMode(next: Mode) {
    const { evidence: _evidence, requirements: _requirements, reasoning: _reasoning, ...rest } = draft;
    if (next === "score") onChange({ ...rest, provider: draft.provider === "local" ? "openai" : draft.provider, model: draft.provider === "local" ? "" : draft.model, threshold: "0.8" });
    else onChange({ ...rest, threshold: "1", model: draft.model || (draft.provider === "openai" ? DEFAULT_JUDGE_MODEL : ""), evidence: draft.evidence ?? { toolPath: true, toolResults: true }, ...(next === "requirements" ? { requirements: [{ id: "", text: "" }] } : {}), ...(draft.reasoning ? { reasoning: draft.reasoning } : {}) });
  }
  function chooseProvider(provider: RubricRule["provider"]) {
    chosen.current = true;
    change({ provider, model: provider === "local" ? local.data?.model ?? "" : provider === "openai" && mode !== "score" ? DEFAULT_JUDGE_MODEL : "", ...(provider === "local" && !draft.evidence ? { evidence: {} } : {}) });
  }
  const setEvidence = (name: "toolPath" | "toolResults" | "expectedAnswer", on: boolean) => {
    const next = { ...evidence }; if (on) next[name] = true; else delete next[name];
    if (name === "toolPath") { if (on) next.toolResults = true; else delete next.toolResults; }
    change({ evidence: next });
  };
  // An ID is made from the words, and results name requirements by it, so it goes when they change.
  const setText = (index: number, text: string) => change({ requirements: requirements.map((item, at) => at === index && item.text !== text ? { id: "", text } : item) });
  const added = useRef(false);
  useEffect(() => { if (added.current) list.current?.querySelector<HTMLTextAreaElement>(":scope > li:last-child textarea")?.focus(); added.current = false; }, [requirements.length]);
  function addRequirement() { added.current = true; change({ requirements: [...requirements, { id: "", text: "" }] }); }
  function removeRequirement(index: number) { change({ requirements: requirements.filter((_, at) => at !== index) }); add.current?.focus(); }
  const localModel = draft.provider === "local" ? local.data?.model : null;
  const sends = judgeInputs(rule, evaluatorVersion(rule));
  return <div className="space-y-3">
    <Field label="How it is judged"><Select value={mode} onChange={event => chooseMode(event.target.value as Mode)}>
      <option value="requirements">Separate requirements</option><option value="general">One general rubric</option><option value="score">A score from 0 to 1, response only</option></Select></Field>
    {mode === "requirements" && <>
      <RubricPresets hasText={requirements.some(item => item.text.trim())} requirements onApply={(_text, texts) => change({ requirements: texts.map(text => ({ id: "", text })) })} />
      <div role="group" aria-label="Requirements" className="space-y-2">
        <span className="rp-field-label">Requirements</span>
        <p className="rp-field-hint">All of them must be met. Say what must be true, such as “The user confirmed the refund first”, and avoid “After…” or “If…”: a condition that never happens counts as met.</p>
        <ol ref={list} className="space-y-2">{requirements.map((item, index) => <li key={index} className="judge-requirement-row">
          <textarea className={`${fieldClassName} judge-requirement-text`} rows={2} maxLength={L.MAX_REQUIREMENT} value={item.text} aria-label={`Requirement ${index + 1}`}
            placeholder={index ? "" : "The agent read the refund policy before it issued a refund."} onChange={event => setText(index, event.target.value)} />
          {requirements.length > 1 && <Button type="button" variant="ghost" size="icon" aria-label={`Remove requirement ${index + 1}`} onClick={() => removeRequirement(index)}><X aria-hidden="true" /></Button>}
        </li>)}</ol>
        <Button ref={add} type="button" variant="outline" size="sm" aria-disabled={requirements.length >= L.MAX_REQUIREMENTS} onClick={() => { if (requirements.length < L.MAX_REQUIREMENTS) addRequirement(); }}><Plus aria-hidden="true" />Add requirement</Button>
        {requirements.length >= L.MAX_REQUIREMENTS && <p className="rp-field-hint">{L.MAX_REQUIREMENTS} of {L.MAX_REQUIREMENTS} used. Add a second judge check for more.</p>}
      </div>
    </>}
    {mode === "general" && <Field label="Rubric" hint="Answered with one yes or no, using your agent's own system prompt."><textarea className={textarea} value={draft.rubric} maxLength={L.MAX_RUBRIC} placeholder="The agent followed its own rules, and its reply matches what the tools returned." onChange={event => change({ rubric: event.target.value })} /></Field>}
    {mode === "score" && <RubricPresets hasText={!!draft.rubric} onApply={text => change({ rubric: text })} />}
    <Field label="Judge provider"><Select value={draft.provider} onChange={event => chooseProvider(event.target.value as RubricRule["provider"])}><option value="openai">OpenAI</option><option value="anthropic">Anthropic</option>{mode !== "score" && <option value="local">Local model</option>}</Select></Field>
    {hostedKey === false && <p role="status" className="rp-field-hint">No {PROVIDER_NAMES[draft.provider]} key is saved, so this judge cannot answer yet. Add one in Settings, or choose another provider.</p>}
    {draft.provider === "local" && <p role="status" className="rp-field-hint">{local.isLoading ? "Checking the local judge…" : local.isError ? "The local judge could not be checked." : local.data?.available ? "Runs on this machine. Not priced." : `${local.data?.reason}. Set it up in Settings, under Model judge.`}</p>}
    {draft.provider === "local" && localModel && localModel !== draft.model ? <Button type="button" size="sm" variant="outline" onClick={() => change({ model: localModel })}>Use {localModel}</Button> : null}
    <Field label="Judge model"><Input value={draft.model} onChange={event => change({ model: event.target.value })} placeholder="Exact model ID" maxLength={128} list={models} /></Field>
    <datalist id={models}>{[...(draft.provider === "openai" ? [DEFAULT_JUDGE_MODEL] : []), ...newestFirst(COMPARISON_MODELS).filter(model => model.provider === draft.provider).map(model => model.model)].map(model => <option key={model} value={model} />)}</datalist>
    {mode === "score" ? <>
      <Field label="Rubric"><textarea className={textarea} value={draft.rubric} onChange={event => change({ rubric: event.target.value })} maxLength={L.MAX_RUBRIC} /></Field>
      <Field label="Passing score" hint="Between 0 and 1. A lower model score fails the case like any other rule; human review stays separate."><Input type="number" min={0} max={1} step="0.05" value={draft.threshold} onChange={event => change({ threshold: event.target.value })} /></Field>
      <p className="rp-field-hint">The judge sees only the case input and the response. It cannot tell what your agent's tools did or which rules it had.</p>
    </> : <>
      {reasoning && <Field label="Reasoning" hint="Low is faster and cheaper."><Select value={draft.reasoning ?? "medium"} onChange={event => { const { reasoning: _reasoning, ...rest } = draft; onChange(event.target.value === "low" ? { ...rest, reasoning: "low" } : rest); }}><option value="medium">Medium</option><option value="low">Low</option></Select></Field>}
      <fieldset className="space-y-1"><legend className="rp-field-label">The judge also sees</legend>
        {([["toolPath", "Tool steps and their arguments"], ["toolResults", "Tool results"], ["expectedAnswer", "The expected answer of the case"]] as const).map(([name, label]) => <label key={name} className="judge-option">
          <input type="checkbox" checked={evidence[name] === true} disabled={name === "toolResults" && !evidence.toolPath} onChange={event => setEvidence(name, event.target.checked)} />{label}</label>)}
      </fieldset>
      <p className="rp-field-hint">{draft.provider === "local" ? "Gives" : "Sends"} {sentText(sends)} to {PROVIDER_NAMES[draft.provider]}. Nothing is sent until you allow it.</p>
      <SourceEvidence rule={rule} source={source} expectedAnswer={expectedAnswer} />
    </>}
  </div>;
}
