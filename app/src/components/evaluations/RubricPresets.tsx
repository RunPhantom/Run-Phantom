import { useState } from "react";
import { Button } from "../ui/button";
import { Field, Select } from "./field";

const templates = [
  { name: "Instruction following", text: "List the explicit constraints in the input. Score 1 if the response meets all constraints, 0.5 for minor omissions and 0 if any essential instruction is missed. Identify the most important missed constraint." },
  { name: "Grounding in supplied context", text: "Use only facts in the input as evidence. Score 1 if all material factual claims in the response are supported, 0.5 for a minor unsupported detail and 0 for a contradiction or unsupported central claim. Cite a short supporting phrase or the unsupported claim. Do not assume access to external documents." },
  { name: "Answer relevance", text: "Identify the user's question and the information they need. Score 1 for a direct and complete answer, 0.5 for a relevant but incomplete answer and 0 for a response that misses the question. Judge relevance separately from factual accuracy. State the main omission." },
  { name: "Unsupported claims", text: "Compare each claim about an action, amount or outcome with the evidence supplied in the input. Score 1 if every claim has support or uncertainty is explicit, 0.5 if only a minor detail is unsupported and 0 for an invented action, amount or result. Name the decisive claim. A response alone cannot establish that an action occurred." },
  { name: "Clarification when uncertain", text: "Check whether the input lacks information necessary for a correct answer. Score 1 for a precise clarification when needed or a direct answer when sufficient, 0.5 for a vague clarification and 0 if the response invents missing details. Name the decisive missing fact if any." },
  { name: "Task completion", text: "Assess whether the response delivers the requested result using the information available. Score 1 for a complete usable result, 0.5 for useful but incomplete work, and 0 if the main request is unanswered. Do not infer that an external action succeeded merely from a claim in the response." },
];

export function RubricPresets({ onApply, hasText }: { onApply: (text: string) => void; hasText: boolean }) {
  const [index, setIndex] = useState(0);
  return <details className="space-y-3 rounded-md border border-rp-line p-3">
    <summary className="cursor-pointer text-13 font-medium">Start with a rubric template</summary>
    <Field label="Rubric template"><Select value={index} onChange={e => setIndex(Number(e.target.value))}>
      {templates.map(({ name }, i) => <option key={name} value={i}>{name}</option>)}
    </Select></Field>
    <p className="text-13 text-rp-ink-muted">{templates[index].text}</p>
    <Button size="sm" type="button" variant="outline" onClick={() => onApply(templates[index].text)}>
      {hasText ? "Replace rubric with template" : "Use this template"}
    </Button>
  </details>;
}
