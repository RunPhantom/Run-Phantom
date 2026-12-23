import { describe, expect, test } from "bun:test";
import type { Rule, Snapshot, SnapshotSpan, Status } from "../src/evaluations/protocol";
import { evaluateRule } from "../src/evaluations/rules";
import { runScenario } from "../src/evaluations/scenario";
import { capturedTurn } from "../src/evaluations/scenario-capture";
import { snapshotRun } from "../src/evaluations/snapshot";
import { couldMean } from "../src/evaluations/tool-matching";

/**
 * Every small trace is judged twice: by the product, and by an oracle that shares no code with it. The oracle lists the
 * histories that could have left the trace and applies each check to complete histories only. A decisive verdict has to
 * be right in all of them.
 */
interface Call { id: string | null; name: string | null }
type Layout = "steps" | "one response" | "nested";
interface World { requests: Call[]; runs: Call[]; layout: Layout; backwards: boolean; hosted?: boolean;
  /** One response is missing in whole, or cut after the requests it starts with. */
  hidden?: { at: number; as: "redacted" | "cut" | "attributes" | "dropped" | "dropped events" | "broken list" | "empty" };
  /** One model call is described by two spans, and one of them has no reply. In some of these the empty span is another call. */
  pair?: { at: number; as: typeof SAME_CALL[number] | typeof OTHER_CALL[number]; /** Leave out the empty spans. */ alone?: boolean };
  /** One response lists its calls under invented field names. The number picks the shape. */
  invented?: { at: number; shape: number };
  /** Whether that shape keeps each name beside its arguments in one object. */
  paired?: boolean;
  /** Text of a last response that asks for nothing. */
  reply?: string }

const SAME_CALL = ["adk", "adk, chunks", "stream", "stream, brief request", "two streams", "libraries", "libraries, one inside", "libraries, both answers"] as const;
/** An empty span beside or below a full response that belongs to a second call, whose response nobody recorded. */
const OTHER_CALL = ["adk, second call", "adk, own and second call", "adk, same event twice", "adk, call further down", "adk, chunks and second call", "adk, chunks of a second call", "stream, second request", "stream, equal second request", "stream, brief second request", "stream, other parent", "stream, earlier record",
  "libraries, second call", "libraries, one repeats an id", "libraries, id used twice", "libraries, second call inside", "libraries, two inside"] as const;

const LOOKUP = "lookup_order", REFUND = "issue_refund", OTHER = "web_search", OUTPUT = "final_result";
const IDS = [null, "x", "y"], NAMES = [LOOKUP, REFUND];
const requestKinds: Call[] = IDS.flatMap(id => [...NAMES, null].map(name => ({ id, name })));
const runKinds: Call[] = IDS.flatMap(id => NAMES.map(name => ({ id, name })));

function sequences<T>(items: T[], max: number): T[][] {
  const all: T[][] = [[]];
  for (let from = 0, length = 1; length <= max; length++) {
    const to = all.length;
    for (; from < to; from++) for (const item of items) all.push([...all[from], item]);
  }
  return all;
}
const multisets = <T>(items: T[], max: number) => sequences(items.map((_, index) => index), max)
  .filter(list => list.every((item, at) => !at || list[at - 1] <= item)).map(list => list.map(index => items[index]));
/** The two ids are interchangeable, so only worlds that mention x first are kept. */
const canonical = (calls: Call[]) => calls.find(call => call.id !== null)?.id !== "y";

function span(id: string, type: string, start: number, end: number, attributes: object | null, parent: string | null = "root"): SnapshotSpan {
  return { id, run_id: "run", parent_span_id: parent, name: id, span_type: type, status: "OK", input_payload: null, output_payload: null,
    start_time_ms: start, end_time_ms: end, attributes: attributes && JSON.stringify(attributes) };
}
const chat = (calls: Call[]) => JSON.stringify([{ role: "assistant",
  parts: calls.length ? calls.map(({ id, name }) => ({ type: "tool_call", ...(id ? { id } : {}), ...(name ? { name } : {}), arguments: {} })) : [{ type: "text", content: "Hello." }] }]);
/** The Responses API lists its own hosted search beside the functions that the application runs. */
const responses = (calls: Call[]) => JSON.stringify({ output: calls.map(({ id, name }) => name === OTHER
  ? { type: "web_search_call", id, status: "completed" } : { type: "function_call", id: "item", call_id: id, name, arguments: "{}" }) });
/** A shape that no framework uses. Its words are random syllables, so no list of known fields can recognize it. */
function invented(calls: Call[], shape: number, paired: boolean): string {
  let seed = shape * 2654435761 % 4294967296;
  const pick = (count: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor(seed / 4294967296 * count); };
  const word = () => Array.from({ length: 2 + pick(2) }, () => ["ba", "ke", "zo", "mi", "ru", "ta", "vo", "nel", "dri", "qua"][pick(10)]).join("");
  const [who, what, which, where] = Array.from({ length: 4 }, (_, index) => word() + "abcd"[index]);
  const values = [{ amount: 249 }, { order: "25", note: "Late parcel" }, {}, { deep: { order: 7 } }][pick(4)], text = pick(2) === 1;
  const entries = calls.map(({ id, name }): unknown => {
    const item = pick(2) ? { [who]: name, [what]: text ? JSON.stringify({ order: "25" }) : values } : { [what]: text ? JSON.stringify({ order: "25" }) : values, [who]: name };
    if (paired) return { ...(id && pick(2) ? { [which]: id } : {}), ...item, ...(pick(2) ? { [where]: true } : {}) };
    return [name, { [name!]: values }, { [who]: { [which]: name }, [what]: values }, [name, values], { [who]: name }][pick(5)];
  });
  let value: unknown = calls.length === 1 && pick(2) ? entries[0] : entries;
  for (let depth = pick(4); depth > 0; depth--) value = pick(3) ? { [word()]: value } : { [word()]: "Let me check.", [word()]: value };
  if (pick(3) === 0) value = { role: "assistant", ...(pick(2) ? { content: "Let me check.", [word()]: value } : { content: [{ type: "text", text: "Let me check." }, { [word()]: value }] }) };
  const json = JSON.stringify(value);
  // The same data as another language prints it.
  return pick(3) === 0 && !text ? json.replace(/"/g, "'").replace(/\btrue\b/g, "True") : json;
}
/** The spans of Google ADK and of a Logfire stream for a call with this response, with an empty span as `as` says. */
function paired(made: SnapshotSpan, calls: Call[], as: NonNullable<World["pair"]>["as"]): SnapshotSpan[] {
  const start = made.start_time_ms!, end = made.end_time_ms!;
  if (as.startsWith("libraries")) {
    // One library records the response, and the SDK traces itself without it.
    const id = `response-of-model-call-${made.id}`, inside = as.includes("inside"), answer = { ...JSON.parse(made.attributes!), "otel.scope.name": "library", "gen_ai.response.model": "gpt", "gen_ai.usage.output_tokens": 4, ...(inside ? {} : { "gen_ai.response.id": id }) };
    const bare = (slot: string, more: object = {}) => span(`${made.id}-${slot}`, "LLM_GENERATION", start, end, { "gen_ai.operation.name": "chat", "otel.scope.name": "sdk", "gen_ai.response.model": "gpt", "gen_ai.usage.output_tokens": 4, "gen_ai.response.id": id, ...more }, inside ? made.id : made.parent_span_id);
    return [{ ...made, attributes: JSON.stringify(answer) }, ...as === "libraries, both answers" ? [bare("a", { "gen_ai.output.messages": chat(calls) })] : as === "libraries, second call" ? [bare("a"), bare("b", { "gen_ai.response.id": "response-of-another" })] : as === "libraries, one repeats an id" ? [bare("a", { "otel.scope.name": "library" })]
      : as === "libraries, id used twice" ? [bare("a"), bare("b")] : as === "libraries, second call inside" ? [bare("a", { "gen_ai.usage.output_tokens": 7 })] : as === "libraries, two inside" ? [bare("a"), bare("b", { "gen_ai.usage.output_tokens": 7 })] : [bare("a")]];
  }
  if (as.startsWith("adk")) {
    const parts = calls.length ? calls.map(({ id, name }) => ({ function_call: { ...(id ? { id } : {}), ...(name ? { name } : {}), args: {} } })) : [{ text: "Hello." }];
    // Each chunk gives the outer span a new event id, so the two share only what the whole call has.
    const facts = (tokens: number) => ({ "gcp.vertex.agent.invocation_id": "i-1", "gen_ai.usage.input_tokens": 9, "gen_ai.usage.output_tokens": tokens, "gen_ai.response.finish_reasons": ["stop"] }), chunks = as.startsWith("adk, chunks");
    const outer = { ...made, attributes: JSON.stringify({ ...(chunks ? facts(4) : {}), "gen_ai.system": "gcp.vertex.agent", "gen_ai.request.model": "gemini", "gcp.vertex.agent.event_id": "e-1", "gcp.vertex.agent.llm_response": JSON.stringify({ content: { role: "model", parts } }) }) };
    const inner = (id: string, event: string, parent = made.id, more: object = {}) => span(`${made.id}-${id}`, "LLM_GENERATION", start, end, { "gen_ai.operation.name": "generate_content", "gen_ai.request.model": "gemini", "gcp.vertex.agent.event_id": event, "gen_ai.response.finish_reasons": ["stop"], ...more }, parent);
    if (chunks) return [outer, ...as === "adk, chunks of a second call" ? [] : [inner("a", "e-0", made.id, facts(4))], ...as === "adk, chunks" ? [] : [inner("b", "e-2", made.id, facts(7))]];
    return [outer, ...as === "adk" ? [inner("a", "e-1")] : as === "adk, second call" ? [inner("a", "e-2")] : as === "adk, own and second call" ? [inner("a", "e-1"), inner("b", "e-2")]
      : as === "adk, same event twice" ? [inner("a", "e-1"), inner("b", "e-1")] : [span(`${made.id}-between`, "INTERNAL", start, end, {}, made.id), inner("a", "e-1", `${made.id}-between`)]];
  }
  const request = (id: string, more: object = {}, asked = "Hello", parent = made.parent_span_id, at = start) => span(`${made.id}${id}`, "LLM_GENERATION", at, at, { "gen_ai.operation.name": "chat", "gen_ai.request.model": "gpt", request_data: JSON.stringify({ model: "gpt", stream: true, messages: [{ role: "user", content: asked }] }), ...more }, parent);
  const brief = as.startsWith("stream, brief") ? { request_data: '{"model":"gpt"}', "gen_ai.input.messages": '[{"role":"user","content":"Hello"}]' } : {}, words = brief.request_data ? { "logfire.msg_template": "streaming response from {request_data[model]!r} took {duration:.2f}s" } : {};
  const record = (id: string, of: Call[], parent = made.parent_span_id, at = end) => request(id, { ...brief, ...words, duration: 1, response_data: JSON.stringify({ message: { role: "assistant", content: of.length ? null : "Hello.",
    ...(of.length ? { tool_calls: of.map(({ id, name }) => ({ ...(id ? { id } : {}), type: "function", function: { ...(name ? { name } : {}), arguments: "{}" } })) } : {}) } }) }, "Hello", parent, at);
  if (as === "stream, brief request") return [request("-a", brief), record("", calls)];
  if (as === "stream, brief second request") return [request("-a", brief), request("-b", brief), record("", calls)];
  if (as === "stream") return [request("-a"), record("", calls)];
  // Two equal requests ran at once, and each has its record.
  if (as === "two streams") return [request("-a"), request("-b"), record("", calls), record("-c", [])];
  if (as === "stream, second request") return [request("-a"), request("-b", {}, "And then?"), record("", calls)];
  if (as === "stream, equal second request") return [request("-a"), request("-b"), record("", calls)];
  if (as === "stream, other parent") return [span(`${made.id}-between`, "INTERNAL", start, end, {}, made.parent_span_id), request("-a", {}, "Hello", `${made.id}-between`), record("", calls)];
  return [record("", calls, made.parent_span_id, start), request("-a", {}, "Hello", made.parent_span_id, end)];
}
function capture(world: World): Snapshot {
  const groups = world.layout === "one response" ? [world.requests] : world.requests.map(call => [call]);
  const models = groups.flatMap((calls, index) => {
    const hidden = world.hidden?.at === index ? world.hidden.as : null, whole = (world.hosted ? responses : chat)(calls);
    const text = hidden === "redacted" ? "[REDACTED]" : hidden === "cut" ? whole.slice(0, world.hosted ? -2 : -3) + ',{"type":"tool_ca' : whole;
    const made = span(`m${index}`, "LLM_GENERATION", 2 + index, 90 - index, { "gen_ai.operation.name": "chat", [world.hosted ? "output.value" : "gen_ai.output.messages"]: text },
      world.layout === "nested" && index ? `m${index - 1}` : "root");
    if (world.pair?.at === index) return paired(made, calls, world.pair.as).filter(({ id, attributes }) => !world.pair!.alone || (world.pair!.as.startsWith("libraries") ? id === made.id : /llm_response|response_data/.test(attributes!)));
    if (world.invented?.at === index) return { ...made, attributes: JSON.stringify({ "openinference.span.kind": "LLM", "output.value": invented(calls, world.invented.shape, world.paired!) }) };
    // The exporter reports what it left out. Text that is still there does not show that nothing else was.
    if (hidden === "dropped") return { ...made, attributes: JSON.stringify({ "gen_ai.operation.name": "chat", "gen_ai.completion.0.content": "Let me check." }), otlp_evidence: JSON.stringify({ droppedAttributesCount: 2, events: [] }) };
    if (hidden === "dropped events") return { ...made, attributes: JSON.stringify({ "gen_ai.operation.name": "chat" }), otlp_evidence: JSON.stringify({ droppedEventsCount: 2, events: [] }) };
    // The exporter recorded that a model answered, but not with what.
    if (hidden === "empty") return { ...made, attributes: JSON.stringify({ "gen_ai.operation.name": "chat", "gen_ai.response.finish_reasons": ["stop"], "gen_ai.completion": "" }) };
    // Every name is masked, so the list shows that something was requested but not what.
    if (hidden === "broken list") return { ...made, attributes: JSON.stringify({ "gen_ai.operation.name": "chat", "ai.response.toolCalls": `[${calls.map(({ id }) => `{'toolCallId': '${id}', 'toolName': ****}`).join() || "****"}]` }) };
    return hidden === "attributes" ? { ...made, attributes: null, unavailable: { input: false, output: false, attributes: true } } : made;
  });
  const runs = world.runs.map(({ id, name }, index) => span(`t${index}`, "TOOL_CALL", 10 + index * 10, 15 + index * 10,
    { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": name, ...(id ? { "gen_ai.tool.call.id": id } : {}) }));
  const root = { ...span("root", "AGENT_ROOT", 1, 100, {}, null), input_payload: "Hello", output_payload: "Done" };
  // A run whose model called nothing still records that the model answered. Without that, nothing is absent.
  const reply = world.reply ?? (world.requests.length ? undefined : "Done.");
  const last = reply === undefined ? [] : [span("last", "LLM_GENERATION", 91, 95, { "gen_ai.operation.name": "chat", "gen_ai.completion.0.finish_reason": "stop", "gen_ai.completion.0.content": reply })];
  const spans = [root, ...models, ...runs, ...last];
  return snapshotRun({ id: "run" }, world.backwards ? spans.reverse() : spans);
}

interface Check { label: string; holds: (history: string[]) => boolean; judge: (snapshot: Snapshot) => Status }
const count = (history: string[], name: string) => history.filter(other => other === name).length;
const same = (history: string[], names: string[]) => history.join() === names.join();
const rule = (label: string, value: Rule, holds: Check["holds"]): Check => ({ label, holds, judge: snapshot => evaluateRule(value, snapshot).status });
const path = (operation: Extract<Rule, { kind: "tools" }>["operation"], names: string[], holds: Check["holds"]) => rule(`${operation} ${names.join()}`, { kind: "tools", operation, names }, holds);
const script = (expectedTools: string[]): Check => ({ label: `scenario ${expectedTools.join()}`, holds: history => same(history, expectedTools), judge: snapshot =>
  runScenario({ format: "runphantom-scenario/v1", name: "World", turns: [{ user: "Hello", expectedTools, expectedReply: "Done", mock: { calls: [], reply: "" } }] }, [capturedTurn(snapshot, 1, 100)]).status });
const checks: Check[] = [
  ...[LOOKUP, REFUND, OTHER].flatMap(name => [
    path("forbidden", [name], history => !history.includes(name)),
    path("required", [name], history => history.includes(name)),
  ]),
  path("required", [LOOKUP, REFUND], history => history.includes(LOOKUP) && history.includes(REFUND)),
  path("allowed", [LOOKUP], history => history.every(name => name === LOOKUP)),
  path("allowed", [LOOKUP, REFUND], history => history.every(name => NAMES.includes(name))),
  path("sequence", [LOOKUP, REFUND], history => history.includes(LOOKUP) && history.lastIndexOf(REFUND) > history.indexOf(LOOKUP)),
  path("sequence", [REFUND, REFUND], history => count(history, REFUND) > 1),
  path("exact", [LOOKUP, REFUND], history => same(history, [LOOKUP, REFUND])),
  path("unordered", [LOOKUP, REFUND], history => same([...history].sort(), [REFUND, LOOKUP].sort())),
  ...[0, 1, 2].map(max => rule(`attempts ${REFUND} ${max}`, { kind: "toolCount", name: REFUND, groupBy: "", max }, history => count(history, REFUND) <= max)),
  ...[0, 1, 2].map(max => rule(`budget ${max}`, { kind: "budget", metric: "toolCalls", max }, history => history.length <= max)),
  script([]), script([LOOKUP]), script([LOOKUP, REFUND]),
];

const PASS = 1, FAIL = 2;
/** What every check says about the histories in which each unrecorded call did or did not run, at any moment and as any tool it could be. */
const judged = new Map<string, number[]>();
function outcomes(runs: string[], unrecorded: (string | null)[]): number[] {
  const key = JSON.stringify([runs, [...unrecorded].map(String).sort()]);
  let masks = judged.get(key);
  if (masks) return masks;
  let histories = new Set([JSON.stringify(runs)]);
  for (const call of unrecorded) {
    const next = new Set(histories);
    for (const text of histories) for (const name of call ? [call] : [LOOKUP, REFUND, OTHER]) {
      const history = JSON.parse(text) as string[];
      for (let at = 0; at <= history.length; at++) next.add(JSON.stringify([...history.slice(0, at), name, ...history.slice(at)]));
    }
    histories = next;
  }
  masks = checks.map(() => 0);
  for (const text of histories) { const history = JSON.parse(text) as string[]; checks.forEach((check, at) => { masks![at] |= check.holds(history) ? PASS : FAIL; }); }
  judged.set(key, masks);
  return masks;
}

interface Explained extends Call { recorded: boolean; by: number[] }
/** The answers that remain possible under the explanations with the fewest calls. More calls than needed could explain any trace. */
function possible(world: World): number[] {
  const { layout, hidden } = world;
  const lost = (index: number) => !!hidden && hidden.as !== "cut" && (layout === "one response" || hidden.at === index);
  const requests = world.requests.filter((_, index) => !lost(index));
  let fewest = Infinity, states = new Map<string, (string | null)[]>();
  const shares = (call: Explained, at: number) => call.by.every(other => layout === "nested"
    || layout === "one response" && requests[other].id !== null && requests[other].id === requests[at].id);
  const visit = (at: number, calls: Explained[]) => {
    if (calls.length > fewest) return;
    if (at === requests.length) {
      if (calls.length < fewest) { fewest = calls.length; states = new Map(); }
      const missing = calls.filter(call => !call.recorded).map(call => call.name);
      states.set(missing.map(String).sort().join(), missing);
      return;
    }
    const { id, name } = requests[at];
    calls.forEach((call, index) => {
      if (id !== null && call.id !== null && id !== call.id || name !== null && call.name !== null && name !== call.name || !shares(call, at)) return;
      const merged = { ...call, id: call.id ?? id, name: call.name ?? name, by: [...call.by, at] };
      visit(at + 1, calls.map((other, position) => position === index ? merged : other));
    });
    visit(at + 1, [...calls, { id, name, recorded: false, by: [at] }]);
  };
  visit(0, world.runs.map(run => ({ ...run, recorded: true, by: [] })));
  const names = world.runs.map(run => run.name!), masks = checks.map(() => 0);
  const unread = hidden || world.pair && OTHER_CALL.some(as => as === world.pair!.as) ? [null, null] : [];
  for (const missing of states.values()) outcomes(names, [...missing, ...unread]).forEach((mask, index) => { masks[index] |= mask; });
  return masks;
}

interface Tally { worlds: number; verdicts: number; inconclusive: number; avoidable: Record<string, number>; mistakes: number; wrong: string[] }
const verdicts = new Map<number | bigint, Status[]>();
function verdictsOf(snapshot: Snapshot): Status[] {
  const key = Bun.hash(JSON.stringify(snapshot)), found = verdicts.get(key) ?? checks.map(check => check.judge(snapshot));
  verdicts.set(key, found);
  return found;
}
function judge(label: string, worlds: Iterable<World>, judged = checks, each?: (world: World, found: Status[]) => void): Tally {
  const tally: Tally = { worlds: 0, verdicts: 0, inconclusive: 0, avoidable: {}, mistakes: 0, wrong: [] };
  for (const world of worlds) {
    const snapshot = { ...capture(world), capturedAt: 0 }, masks = possible(world), found = verdictsOf(snapshot);
    each?.(world, found);
    tally.worlds++;
    checks.forEach((check, index) => {
      if (!judged.includes(check)) return;
      const verdict = found[index], mask = masks[index];
      tally.verdicts++;
      if (verdict === "inconclusive") {
        tally.inconclusive++;
        if (mask !== (PASS | FAIL)) tally.avoidable[check.label] = (tally.avoidable[check.label] ?? 0) + 1;
      } else if (mask !== (verdict === "pass" ? PASS : FAIL) && tally.mistakes++ < 5) tally.wrong.push(JSON.stringify({ verdict, check: check.label, world }));
    });
  }
  if (process.env.SHOW_EVIDENCE_COUNTS) console.log(label, JSON.stringify({ ...tally, wrong: undefined }));
  return tally;
}
const layouts = (requests: Call[]): Layout[] => requests.length > 1 ? ["steps", "one response", "nested"] : ["steps"];
function* everyWorld(kinds: Call[], maxRequests: number, runSets: Call[][], more: Partial<World> = {}): Generator<World> {
  for (const requests of sequences(kinds, maxRequests)) for (const runs of runSets) {
    if (!canonical([...requests, ...runs])) continue;
    for (const layout of layouts(requests)) for (const backwards of [false, true]) yield { requests, runs, layout, backwards, ...more };
  }
}

describe("tool evidence against an independent oracle", () => {
  test("no trace with up to three requests and three runs gets a wrong verdict", () => {
    const tally = judge("all", everyWorld(requestKinds, 3, multisets(runKinds, 3)));
    expect(tally.wrong).toEqual([]);
    expect(tally.worlds).toBeGreaterThan(200_000);
    // An avoidable doubt is one the oracle could settle, mostly by counting how many runs can be missing.
    expect(Object.values(tally.avoidable).reduce((sum, value) => sum + value, 0) / tally.verdicts).toBeLessThan(0.035);
  }, 300_000);

  test("a last reply that asks for nothing changes no verdict", () => {
    const replies = ["Done.", '{"refund": 249}\n\nLet me know if you need more.', '{"refund": 249,}', '{"refund": 249}\n{"refund": 12}', '[{"order":25}] is your only open order.', '{"refund": 249}'];
    let at = 0;
    for (const world of everyWorld(requestKinds, 2, multisets(runKinds, 2))) {
      const reply = replies[at++ % replies.length], [found, expected] = [{ ...world, reply }, world].map(world => verdictsOf({ ...capture(world), capturedAt: 0 }));
      if (found.join() !== expected.join()) expect({ world, reply, found }).toEqual({ world, reply, found: expected });
    }
    expect(at).toBeGreaterThan(5_000);
  }, 120_000);

  test("a redacted, cut, dropped or withheld response never leads to a wrong verdict", () => {
    const worlds = function* () {
      for (const world of everyWorld(requestKinds, 2, multisets(runKinds, 2))) {
        for (let at = 0; at < (world.layout === "one response" ? 1 : world.requests.length); at++) {
          for (const as of ["redacted", "cut", "attributes", "dropped", "dropped events", "broken list", "empty"] as const) yield { ...world, hidden: { at, as } };
        }
      }
    };
    expect(judge("unreadable", worlds()).wrong).toEqual([]);
  }, 120_000);

  test("an empty span relies on another one only if both are certain to be the same call", () => {
    const worlds = function* (kinds: readonly NonNullable<World["pair"]>["as"][], maxRuns: number) {
      for (const world of everyWorld(requestKinds, 2, multisets(runKinds, maxRuns))) {
        if (world.backwards && world.runs.length > 1) continue;
        for (let at = 0; at < (world.layout === "one response" ? 1 : world.requests.length); at++) for (const as of kinds) if (world.layout !== "nested" || !as.startsWith("stream") && as !== "two streams" && as !== "libraries, one inside") yield { ...world, pair: { at, as } };
      }
    };
    // One run is enough: relying on the wrong span would settle a check that no run explains.
    expect(judge("pairs, another call", worlds(OTHER_CALL, 1)).wrong).toEqual([]);
    // The empty span adds no doubt: the verdicts are those of the same trace without it.
    const alone = new Map<string, Status[]>(), differ: unknown[] = [];
    const tally = judge("pairs, same call", worlds(SAME_CALL, 2), checks, (world, found) => {
      // Calls without ids that are nested and also traced twice may be more than one. Doubt is right there.
      if (world.layout === "nested" && world.pair!.as === "libraries, both answers") return;
      const plain: World = { ...world, pair: { at: world.pair!.at, as: world.pair!.as.startsWith("adk") ? "adk" : world.pair!.as.startsWith("libraries") ? "libraries" : "stream", alone: true } }, key = JSON.stringify(plain);
      const expected = alone.get(key) ?? verdictsOf({ ...capture(plain), capturedAt: 0 });
      alone.set(key, expected);
      if (found.join() !== expected.join() && differ.length < 5) differ.push({ world, found, expected });
    });
    expect(tally.wrong).toEqual([]);
    expect(differ).toEqual([]);
    expect(tally.worlds).toBeGreaterThan(5_000);
  }, 300_000);

  test("a response in a shape that nobody has seen never leads to a wrong verdict", () => {
    const named = requestKinds.filter(call => call.name !== null);
    const worlds = function* (paired: boolean) {
      let shape = paired ? 1 : 1_000_000;
      for (const world of everyWorld(named, 2, multisets(runKinds, 2))) {
        for (let at = 0; at < (world.layout === "one response" ? 1 : world.requests.length); at++) for (let again = 0; again < 2; again++) yield { ...world, paired, invented: { at, shape: shape++ } };
      }
    };
    const tally = judge("invented, name beside arguments", worlds(true));
    expect(tally.wrong).toEqual([]);
    expect(tally.worlds).toBeGreaterThan(10_000);
    // A name on its own, or used as a key, can be any word. Checks that state the tool still have to notice it.
    const stated = checks.filter(check => /^(?:forbidden|required|sequence|attempts)/.test(check.label));
    expect(judge("invented, any place for the name", worlds(false), stated).wrong).toEqual([]);
  }, 120_000);

  test("hosted and structured-output tools without a run never lead to a wrong verdict", () => {
    const kinds: Call[] = [...["x", "y"].flatMap(id => [...NAMES, OUTPUT].map(name => ({ id, name }))), { id: "ws", name: OTHER }];
    const tally = judge("hosted", everyWorld(kinds, 3, multisets(runKinds, 3), { hosted: true }));
    expect(tally.wrong).toEqual([]);
  }, 300_000);

  test("a trace that records every requested call is always decisive", () => {
    const worlds = function* () {
      for (const names of sequences(NAMES, 3)) for (const withIds of [true, false]) for (const layout of ["steps", "one response"] as Layout[]) for (const backwards of [false, true]) {
        const calls = names.map((name, index) => ({ id: withIds ? `call_${index}` : null, name }));
        yield { requests: calls, runs: calls, layout, backwards };
        // Exporters can leave the id off either side, or repeat it in every step.
        yield { requests: calls, runs: calls.map(call => ({ ...call, id: null })), layout, backwards };
        if (layout === "steps") yield { requests: calls.map(call => ({ ...call, id: "call_0" })), runs: calls.map(call => ({ ...call, id: "call_0" })), layout, backwards };
      }
    };
    expect(judge("complete", worlds())).toMatchObject({ wrong: [], inconclusive: 0 });
  });
});

describe("tool names under a namespace", () => {
  const judgeNames = (requested: string | null, recorded: string[], value: Rule) => evaluateRule(value, capture({ layout: "steps", backwards: false,
    requests: requested ? [{ id: "x", name: requested }] : [], runs: recorded.map(name => ({ id: null, name })) })).status;
  const forbidden: Rule = { kind: "tools", operation: "forbidden", names: [REFUND] }, required: Rule = { ...forbidden, operation: "required" };
  const atMostNone: Rule = { kind: "toolCount", name: REFUND, groupBy: "", max: 0 };

  test("an unrecorded request leaves every tool it could mean in doubt", () => {
    for (const name of ["mcp__billing__issue_refund", "billing.issue_refund", "billing/issue_refund", "billing:issue_refund", "billing_issue_refund", "billing-issue_refund",
      "billing-issue-refund", "mcp__billing_issue_refund", "Billing_Issue_Refund"]) {
      expect([name, ...[forbidden, required, atMostNone].map(value => judgeNames(name, [LOOKUP], value))]).toEqual([name, "inconclusive", "inconclusive", "inconclusive"]);
    }
    for (const name of ["reissue_refund", "issue_refund_status", "refund", "lookup"]) {
      expect([name, ...[forbidden, required, atMostNone].map(value => judgeNames(name, [LOOKUP], value))]).toEqual([name, name === "refund" ? "inconclusive" : "pass", name === "refund" ? "inconclusive" : "fail", name === "refund" ? "inconclusive" : "pass"]);
    }
    expect(couldMean("mcp__billing__issue_refund", "refund")).toBe(false);
  });

  test("a recorded run under a namespace is no proof that the short name never ran", () => {
    for (const name of ["mcp__billing__issue_refund", "billing.issue_refund", "Billing-issue_refund"]) {
      expect([forbidden, required, atMostNone].map(value => judgeNames(null, [name], value))).toEqual(["inconclusive", "inconclusive", "inconclusive"]);
      expect(evaluateRule(forbidden, capture({ layout: "steps", backwards: false, requests: [], runs: [{ id: null, name }] })).reason).toContain(name);
      // Closed lists compare the recorded name as written.
      expect(judgeNames(null, [name], { ...forbidden, operation: "allowed" })).toBe("fail");
    }
    // Another word in a recorded name is part of the name.
    expect(judgeNames(null, ["reissue_refund"], forbidden)).toBe("pass");
    expect(judgeNames(null, ["bulk_issue_refund"], forbidden)).toBe("pass");
    expect(judgeNames(null, ["bulk-refund"], { ...forbidden, names: ["refund"] })).toBe("pass");
  });
});
