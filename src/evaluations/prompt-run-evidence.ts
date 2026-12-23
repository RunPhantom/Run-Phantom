import type { Snapshot } from "./protocol";

export const PROMPT_RUN_ATTRIBUTE = "runphantom.prompt_run.id";
const MARKS = [PROMPT_RUN_ATTRIBUTE, "runphantom.playground"];
/** True for a row of `runs` that Run Phantom made by sending a prompt itself. It has no size limit, because a long answer would otherwise hide the mark. */
export const promptOnlySql = (runs: string) => `EXISTS(SELECT 1 FROM spans WHERE run_id=${runs}.id AND parent_span_id IS NULL
  AND (${MARKS.map(mark => `CASE WHEN instr(attributes,'"${mark}"') AND json_valid(attributes) THEN json_type(attributes,'$."${mark}"') IS NOT NULL ELSE 0 END`).join(" OR ")}))`;
export const PROMPT_ONLY_SQL = promptOnlySql("runs");
/** Every other reason means that the text may stop in the middle. */
const FINISHED = new Set(["stop", "end_turn", "stop_sequence", "tool_calls", "tool_use", "function_call"]);

function reasons(value: unknown): unknown[] {
  let list = value;
  if (typeof list === "string") try { list = JSON.parse(list); } catch { /* A single plain reason. */ }
  return Array.isArray(list) ? list : [list];
}

type Attributes = Readonly<Record<string, unknown>>;
export const isPromptRun = (spans: readonly Attributes[]): boolean => spans.some(attributes => MARKS.some(mark => Object.hasOwn(attributes, mark)));

/** A prompt that Run Phantom sent by itself never ran the agent, and an answer that was cut proves nothing about the rest. */
export function markPromptRun(snapshot: Snapshot, spans: readonly Attributes[], promptOnly: boolean): void {
  if (!promptOnly && !isPromptRun(spans)) return;
  snapshot.origin = "promptRun";
  const given = spans.flatMap(attributes => Object.hasOwn(attributes, "gen_ai.response.finish_reasons") ? reasons(attributes["gen_ai.response.finish_reasons"]) : []);
  if (given.length && given.every(reason => typeof reason === "string" && FINISHED.has(reason.toLowerCase()))) return;
  snapshot.output.complete = false;
  if (snapshot.warnings.length < 20) snapshot.warnings.push("The model did not finish this answer, so checks on it cannot be decided.");
}
