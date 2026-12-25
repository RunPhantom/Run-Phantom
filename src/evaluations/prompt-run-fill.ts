import { COMPARISON_LIMITS } from "../prompts/comparison-protocol";
import { PROMPT_COMPILE_LIMITS } from "../prompts/compiler";
import { literalPromptCompilation, PromptRegistryError, type PromptRevision } from "../prompts/protocol";
import { selectPath } from "../verification/state-select";
import { parseUniqueJsonEvidence } from "./json-evidence";
import type { DatasetCase, PromptVariable } from "./protocol";
import { boundedText, error, fields, object } from "./validation-primitives";

export function parseVariables(value: unknown): Record<string, PromptVariable> {
  const source = object(value, "variables");
  if (Object.keys(source).length > PROMPT_COMPILE_LIMITS.variables) error("A prompt has at most 64 variables");
  return Object.fromEntries(Object.entries(source).map(([name, raw]): [string, PromptVariable] => {
    const item = object(raw, `variable ${name}`);
    switch (item.from) {
      case "input": fields(item, ["from"], `variable ${name}`); return [name, { from: "input" }];
      case "inputJson": fields(item, ["from", "path"], `variable ${name}`); return [name, { from: "inputJson", path: boundedText(item.path, `The path of ${name}`, 1024) }];
      case "text": fields(item, ["from", "text"], `variable ${name}`); return [name, { from: "text", text: boundedText(item.text, `The text of ${name}`, PROMPT_COMPILE_LIMITS.variableBytes, true) }];
      default: return error(`The variable ${name} needs a source: the case input, a field of it, or fixed text`);
    }
  }));
}
export function checkVariables({ variableNames }: PromptRevision, variables: Record<string, PromptVariable>): void {
  const missing = variableNames.filter(name => !Object.hasOwn(variables, name)), unused = Object.keys(variables).filter(name => !variableNames.includes(name));
  if (missing.length) error(`Choose a source for ${missing.join(", ")}`);
  if (unused.length) error(`This revision has no variable named ${unused.join(", ")}`);
}

const TOO_LONG = "The filled prompt is longer than 16 KB.";
class Refused extends Error {}
const refuse = (reason: string): never => { throw new Refused(reason); };
function variableText(name: string, input: string, variable: PromptVariable): string {
  if (variable.from === "text") return variable.text;
  if (variable.from === "input") return input;
  let json: unknown;
  try { json = parseUniqueJsonEvidence(input); } catch { return refuse("The input is not JSON that can be read exactly."); }
  const { found, value } = selectPath(json, variable.path);
  if (!found || value === null || value === undefined) return refuse(`The input has no value for ${name} at the chosen field.`);
  return typeof value === "string" ? value : JSON.stringify(value);
}
/** What the model was told in every case. Only the parts that come from a case keep their placeholder. Null when they are too long or look like a password. */
export function sharedInstructions(prompt: PromptRevision, variables: Record<string, PromptVariable>): string | null {
  try { return literalPromptCompilation(prompt.template, Object.fromEntries(prompt.variableNames.map(name => { const variable = variables[name]; return [name, variable.from === "text" ? variable.text : `{{${name}}}`]; }))); }
  catch (cause) { if (cause instanceof PromptRegistryError) return null; throw cause; }
}
export type FilledCase = { text: string; reason: null } | { text: null; reason: string };
/** Never shortens a value. A case that does not fit is refused, so that no answer is graded against half a question. */
export function fillPrompt(prompt: PromptRevision, item: DatasetCase, variables: Record<string, PromptVariable>): FilledCase {
  try {
    const { input } = item;
    if (input === null) return refuse("This case has no input.");
    const values = Object.fromEntries(prompt.variableNames.map(name => {
      const text = variableText(name, input, variables[name]);
      if (Buffer.byteLength(text) > PROMPT_COMPILE_LIMITS.variableBytes) refuse(`The value for ${name} is longer than 4 KB.`);
      return [name, text];
    }));
    // Counted first, because the compiler does not say that a prompt became too long.
    const size = Object.entries(values).reduce((sum, [name, text]) => sum + (prompt.template.split(`{{${name}}}`).length - 1) * Buffer.byteLength(text), 0);
    if (size > COMPARISON_LIMITS.inputBytes) return refuse(TOO_LONG);
    const text = literalPromptCompilation(prompt.template, values);
    if (!text.trim()) return refuse("The filled prompt is empty.");
    if (Buffer.byteLength(text) > COMPARISON_LIMITS.inputBytes) return refuse(TOO_LONG);
    return { text, reason: null };
  } catch (cause) {
    if (cause instanceof Refused) return { text: null, reason: cause.message };
    if (cause instanceof PromptRegistryError) return { text: null, reason: cause.code === "credentials" ? "The filled prompt looks like it contains a password or key." : "The filled prompt is not valid." };
    throw cause;
  }
}
