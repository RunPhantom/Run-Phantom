import { strictEvidenceJson } from "./evidence-reader/json";
import { readerLimits } from "./evidence-reader/limits";
import { EVALUATION_LIMITS, UNAVAILABLE_EVIDENCE, type Status } from "./protocol";
import { doubtReason, mayHaveMoreRuns } from "./tool-evidence";
import { inOrder } from "./tool-matching";
import { boundedText, EvaluationError, fields, object } from "./validation";
import { redactText, sanitizeWithReport } from "../verification/serialization";

export const SCENARIO_FORMAT = "runphantom-scenario/v1";
export const SCENARIO_LIMITS = { turns: 12, calls: 8, bytes: 128 * 1024, text: 4096 } as const;
export interface MockCall { name: string; result: string; error: boolean }
export interface ScenarioTurn {
  user: string;
  expectedTools: string[];
  expectedReply: string;
  mock: { calls: MockCall[]; reply: string };
}
export interface Scenario { format: typeof SCENARIO_FORMAT; name: string; turns: ScenarioTurn[] }
export interface CapturedTurn {
  runId: string;
  input: string | null;
  reply: string | null;
  calls: { name: string; error: boolean; spanId: string }[];
  /** Requested tools without a recorded run of their own. Null `tools` means that any tool may be missing. */
  unrecorded: { tools: string[] | null; reason: string; contentMissing?: true; modelCallMissing?: true } | null;
  /** Names that a response states outside any request that could be read. */
  mentioned?: readonly string[];
  /** Why the turn cannot pass. Any listed calls are still certain. */
  unavailable: string | null;
  errors: number | null;
}
export interface TurnResult {
  status: Status;
  reasons: string[];
  expectedInput: string | null;
  actual: Omit<CapturedTurn, "runId" | "calls"> & {
    runId: string | null;
    calls: { name: string; error: boolean; spanId?: string; result?: string }[];
  };
}
export interface ScenarioResult {
  mode: "simulation" | "captured";
  status: Status;
  turns: TurnResult[];
}

function safeText(value: unknown, label: string, max: number = SCENARIO_LIMITS.text, allowEmpty = false): string {
  if (!allowEmpty && typeof value === "string" && !value.trim()) throw new EvaluationError(`${label} is empty. Fill it in.`);
  const text = boundedText(value, label, max, allowEmpty);
  if (/[\uD800-\uDFFF]/u.test(text)) throw new EvaluationError(`${label} contains invalid Unicode.`);
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { /* Plain text is valid. */ }
  const checked = parsed === undefined ? null : sanitizeWithReport(parsed);
  if (redactText(text) !== text || UNAVAILABLE_EVIDENCE.test(text) || checked?.redacted || checked?.truncation) {
    throw new EvaluationError(`${label} contains credentials or unavailable evidence.`);
  }
  return text;
}
/** Editor fields cannot hold a carriage return, so exact text is compared after converting Windows line endings. */
export function sameText(left: string | null, right: string | null): boolean {
  return left?.replace(/\r\n/g, "\n") === right?.replace(/\r\n/g, "\n");
}
function toolName(value: unknown, label: string): string {
  const name = safeText(value, label, EVALUATION_LIMITS.MAX_NAME);
  if (name !== name.trim() || /[\r\n]/.test(name)) throw new EvaluationError(`${label} must be one name without surrounding spaces.`);
  return name;
}
function callList(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value) || value.length > SCENARIO_LIMITS.calls) throw new EvaluationError(`${label} must be a list of up to ${SCENARIO_LIMITS.calls} calls.`);
  return value;
}

/** The same closed, versioned format is used by imports, the editor and replay. */
export function parseScenario(text: string): Scenario {
  if (text.length > SCENARIO_LIMITS.bytes || new TextEncoder().encode(text).byteLength > SCENARIO_LIMITS.bytes) {
    throw new EvaluationError("Scenario exceeds 128 KiB.", 413);
  }
  let parsed: unknown;
  try { parsed = strictEvidenceJson(text, readerLimits({ maxDepth: 8 })); }
  catch { throw new EvaluationError("Use valid scenario JSON with unique keys and no nested scripts."); }
  const data = object(parsed, "Scenario");
  fields(data, ["format", "name", "turns"], "Scenario");
  if (data.format !== SCENARIO_FORMAT) throw new EvaluationError(`Expected ${SCENARIO_FORMAT} JSON.`);
  if (!Array.isArray(data.turns) || !data.turns.length || data.turns.length > SCENARIO_LIMITS.turns) {
    throw new EvaluationError(`A scenario needs 1 to ${SCENARIO_LIMITS.turns} turns.`);
  }
  const name = safeText(data.name, "Scenario name", EVALUATION_LIMITS.MAX_NAME);
  if (/[\r\n]/.test(name)) throw new EvaluationError("Scenario name must fit on one line.");
  const turns = data.turns.map((raw, index) => {
    const label = `Turn ${index + 1}`;
    const turn = object(raw, label);
    fields(turn, ["user", "expectedReply", "expectedTools", "mock"], label);
    const user = safeText(turn.user, `${label} user message`);
    const expectedReply = safeText(turn.expectedReply, `${label} expected reply`);
    const expectedTools = callList(turn.expectedTools, `${label} expected tools`).map(value => toolName(value, `${label} expected tool`));
    const mock = object(turn.mock, `${label} mock`);
    fields(mock, ["calls", "reply"], `${label} mock`);
    const calls = callList(mock.calls, `${label} mocks`).map(value => {
      const call = object(value, `${label} mock call`);
      fields(call, ["name", "result", "error"], `${label} mock call`);
      if (typeof call.error !== "boolean") throw new EvaluationError(`${label} mock error must be true or false.`);
      return { name: toolName(call.name, `${label} mock tool`), result: safeText(call.result, `${label} mock result`, SCENARIO_LIMITS.text, true), error: call.error };
    });
    const reply = safeText(mock.reply, `${label} scripted reply`, SCENARIO_LIMITS.text, true);
    if (user.split("{{previousReply}}").length > (index === 0 ? 1 : 2)) throw new EvaluationError(`${label} can use a previous reply once and only after turn 1.`);
    if (reply.split("{{lastResult}}").length > (calls.length ? 2 : 1)) throw new EvaluationError(`${label} needs a mock call before using {{lastResult}} once.`);
    return { user, expectedTools, expectedReply, mock: { calls, reply } };
  });
  return { format: SCENARIO_FORMAT, name, turns };
}

function checkTools(scenario: Scenario, index: number, actual: TurnResult["actual"], seen: Set<string>): string[] {
  const expected = scenario.turns[index].expectedTools;
  const reasons: string[] = [];
  const remaining = [...expected];
  for (const { name, error } of actual.calls) {
    if (error) reasons.push(`${name} reported an error.`);
    const position = remaining.indexOf(name);
    if (position >= 0) remaining.splice(position, 1);
    else if (seen.has(name)) reasons.push(`Duplicate call to ${name}.`);
    else {
      const first = scenario.turns.findIndex(turn => turn.expectedTools.includes(name));
      reasons.push(first > index ? `${name} ran early. It first belongs on turn ${first + 1}.` : `Unexpected call to ${name}.`);
    }
    seen.add(name);
  }
  const evidence = { recorded: actual.calls.map(call => call.name), unrecorded: actual.unrecorded ? actual.unrecorded.tools : [], mentioned: actual.mentioned };
  const missing = remaining.filter(name => !mayHaveMoreRuns(evidence, name));
  if (missing.length) reasons.push(`Missing calls to ${missing.join(", ")}.`);
  if (!reasons.length && !actual.unavailable && !inOrder(actual.calls.map(call => call.name), expected)) reasons.push("The tools ran in a different order.");
  if (actual.errors && !actual.calls.some(call => call.error)) reasons.push("The captured run contains an error.");
  return reasons;
}

/** Captured and scripted evidence never fill gaps in each other. Replacements are literal, single-pass data. */
export function runScenario(scenario: Scenario, captures?: readonly CapturedTurn[]): ScenarioResult {
  if (!scenario.turns.length || scenario.turns.length > SCENARIO_LIMITS.turns) {
    throw new EvaluationError(`A scenario needs 1 to ${SCENARIO_LIMITS.turns} turns.`);
  }
  const turns: TurnResult[] = [];
  const seen = new Set<string>();
  let previous: string | null = null;
  const mismatch = captures && captures.length !== scenario.turns.length
    ? `Expected ${scenario.turns.length} turns but found ${captures.length}. Check the conversation before comparing.`
    : captures && new Set(captures.map(turn => turn.runId)).size !== captures.length ? "Every turn needs a distinct run." : null;
  for (const [index, turn] of scenario.turns.entries()) {
    const expectedInput: string | null = turn.user.includes("{{previousReply}}") && previous === null
      ? null : turn.user.replace("{{previousReply}}", () => previous ?? "");
    let actual: TurnResult["actual"];
    if (captures) {
      actual = captures[index] ?? { runId: null, input: null, reply: null, calls: [], unrecorded: null, unavailable: "Missing capture.", errors: null };
    } else {
      const { calls, reply } = turn.mock;
      actual = { runId: null, input: expectedInput, reply: reply.replace("{{lastResult}}", () => calls[calls.length - 1].result),
        calls, unrecorded: null, unavailable: null, errors: calls.filter(call => call.error).length };
    }
    // Calls count against the script only if they answer its message.
    const issue: string | null = mismatch ?? (expectedInput === null || actual.input === null ? actual.unavailable ?? "The input is unavailable."
      : !sameText(actual.input, expectedInput) ? "The captured input differs from the scripted user message." : null);
    const withheld = actual.unavailable ?? (actual.reply === null || actual.errors === null ? "The completed reply or error count is unavailable." : null);
    previous = issue || withheld ? null : actual.reply;
    const reasons = issue ? [issue] : checkTools(scenario, index, actual, seen);
    if (!issue && !withheld && !sameText(actual.reply, turn.expectedReply)) reasons.push("The reply differs from the expected text.");
    const failed = !issue && reasons.length > 0;
    if (!issue && withheld) reasons.push(withheld);
    else if (!issue && !failed && actual.unrecorded) reasons.push(actual.unrecorded.reason);
    // Every recorded call matched, so a step that is still open is one that a response only names.
    else if (!issue && !failed && actual.calls.length < turn.expectedTools.length) {
      reasons.push(`${doubtReason({ recorded: [], unrecorded: [], mentioned: actual.mentioned }, turn.expectedTools)}.`);
    }
    turns.push({ expectedInput, actual, status: failed ? "fail" : reasons.length ? "inconclusive" : "pass", reasons });
  }
  const status = turns.some(turn => turn.status === "fail") ? "fail"
    : turns.some(turn => turn.status === "inconclusive") ? "inconclusive" : "pass";
  return { mode: captures ? "captured" : "simulation", status, turns };
}
