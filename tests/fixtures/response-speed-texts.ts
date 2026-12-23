import { EVALUATION_LIMITS, type SnapshotSpan } from "../../src/evaluations/protocol";
import { snapshotRun } from "../../src/evaluations/snapshot";
import { answerShares } from "../helpers/shared-work";

export const span = (id: string, type: string, attributes: string): SnapshotSpan => ({ id, run_id: "run", parent_span_id: id === "root" ? null : "root", name: id, span_type: type, status: "OK", input_payload: null, output_payload: null, start_time_ms: 1, end_time_ms: 9, attributes });
export const root = span("root", "AGENT_ROOT", "{}");
export const layouts: ((text: string) => object)[] = [
  text => ({ "openinference.span.kind": "LLM", "output.value": text }),
  text => ({ "gen_ai.operation.name": "chat", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: text }] }]) }),
  text => ({ "gen_ai.operation.name": "chat", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", content: [{ type: text, name: text, [text]: { a: text } }] }]) }),
  text => ({ "gen_ai.operation.name": "chat", "ai.response.toolCalls": text }),
  text => ({ "gen_ai.operation.name": "chat", [text]: "Done.", "gen_ai.completion": "Done." }),
];
/** Fill the attributes up to their limit, after escaping. */
function largest(layout: (text: string) => object, prefix: string, unit: string, suffix: string): string {
  let count = Math.floor(EVALUATION_LIMITS.MAX_PAYLOAD_BYTES / unit.length), made = "";
  do {
    made = JSON.stringify(layout(prefix + unit.repeat(count) + suffix));
    count = Math.min(count - 1, Math.floor(count * EVALUATION_LIMITS.MAX_PAYLOAD_BYTES / Buffer.byteLength(made)));
  } while (Buffer.byteLength(made) > EVALUATION_LIMITS.MAX_PAYLOAD_BYTES);
  return made;
}
const units = [" ", "\t", "\n", "*", "_", "-", ".", ":", "=", ",", "/", "a", "aA", "1", "1,", "<", "<a", "<|", "</", "'", '"', "`", "[", "]", "{", "}", "(", "a(", "[]", "{}", "\\", '\\"', "\\'", "a_", "a.", "a:", "a=", "x ", "* ", "\n ", ", ", ": ", '","', "','", "tool", "call", "tool_", "tool_call ", "to=functions.",
  "to=functions.a ", "Action:", "Action: a\n", "Action Input:", "<tool_name>", "<use_mcp_tool>", "<tool_call", 'invoke name="', '<invoke name="', "[TRUNCATED] ", "name:", "name='a', ", ' id="a"', " tool_calls=[", " tool_calls=[]", "content='", "[[1,"];
const starts = ["", "Action:", "Action: ", "Action: a", "Action: a\n", "Action: a\nAction Input", "**Action", "<tool", "<tool_", "<tool_call", "<tool_use ", "<function=", "<use_mcp_tool>", "<use_mcp_tool><tool_name>", " to=functions.", " to=functions.a", '<invoke name="', "<", "[TOOL_CALL", "content='", "content='Ok.' ", "content='Ok.' id=",
  "content='Ok.' tool_calls=[", "AIMessage(", "AIMessage(content='", "[", "{", '{"', '{"a":', '{"a":"', '"', '"[', "[1", "{'name': '", "tool_calls", "tool_calls:", "name", "name:", "None", "[REDACTED]", "issue_"];

/** Layout, prefix, repeated unit and end of every text. */
function* texts(): Generator<[layout: number, prefix: string, unit: string, suffix: string]> {
  for (const unit of units) for (const prefix of starts) yield [0, prefix, unit, "x"];
  for (const unit of units) for (const layout of [1, 2, 3, 4]) for (const prefix of ["", "Action: ", "<tool_", '{"a":"', "content='"]) yield [layout, prefix, unit, "!"];
  for (const between of [" ", "*", "_", "\t"]) for (const word of ["a", "Action Input"]) yield [0, `Action:${between.repeat(20_000)}${word}`, between, "x"];
}

export interface Slowest { listed: number; taken: number; slowest: { ms: number; text: string } }
answerShares(import.meta.main, (_question: "slowest", share): Slowest => {
  const mine = share(1);
  let slowest = { ms: 0, text: "" };
  for (const [layout, prefix, unit, suffix] of mine.of(texts())) {
    const generation = span("model", "LLM_GENERATION", largest(layouts[layout], prefix, unit, suffix)), started = performance.now(), before = process.cpuUsage();
    snapshotRun({ id: "run" }, [root, generation]);
    const { user, system } = process.cpuUsage(before);
    // Waiting for a core is not reading, and a slow pattern needs much of both.
    const ms = Math.min(performance.now() - started, (user + system) / 1000);
    if (ms > slowest.ms) slowest = { ms, text: JSON.stringify([layout, prefix, unit, suffix]) };
  }
  return { listed: mine.listed, taken: mine.taken, slowest };
});
