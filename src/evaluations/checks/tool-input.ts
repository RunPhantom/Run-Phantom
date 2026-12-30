import type { CheckModule, CheckOutcome, Snapshot, ToolInputRule } from "../protocol";
import { fields } from "../validation-primitives";
import { parseToolName, plural, shown } from "./parsing";
import { callsBeyondDoubt, cite, toolInventory } from "./tool-evidence";

function parse(value: Record<string, unknown>): ToolInputRule {
  fields(value, ["kind", "tool"], "tool input rule");
  return { kind: "toolInput", ...(Object.hasOwn(value, "tool") ? { tool: parseToolName(value.tool) } : {}) };
}

function evaluate({ tool }: ToolInputRule, snapshot: Snapshot): CheckOutcome {
  const inventory = toolInventory(snapshot, tool === undefined ? undefined : [tool]), expected = tool === undefined ? null : { tool };
  const calls = (inventory.calls ?? callsBeyondDoubt(snapshot)).filter(call => tool === undefined || call.name === tool);
  const called = (call: typeof calls[number]) => `${shown(call.name)} call ${calls.filter(({ name }) => name === call.name).indexOf(call) + 1}`;
  const wrong = calls.flatMap(call => call.declared?.fits === "no" ? [{ call, problems: call.declared.problems }] : []);
  // Other calls may be missing, but what a recorded one was given stays a fact.
  if (wrong.length) {
    const [{ call, problems }] = wrong, more = wrong.length - 1;
    return { status: "fail", reason: `${called(call)} does not fit its declared input: ${problems.join("; ")}.${more ? ` ${plural(more, "other call")} ${more === 1 ? "does" : "do"} not fit either.` : ""}`,
      actual: wrong.slice(0, 5).map(({ call, problems }) => ({ call: called(call), problems })), expected, spanIds: cite(wrong.map(({ call }) => call)) };
  }
  const others = (snapshot.otherRequests ?? []).filter(({ name }) => tool === undefined || name === tool);
  for (const { name, declared, spanId } of others) if (declared.fits === "no") {
    return { status: "fail", reason: `The model asked for ${shown(name)} with an input that does not fit its declaration: ${declared.problems.join("; ")}. No recorded step certainly belongs to this request.`, actual: { name, problems: declared.problems }, expected, spanIds: [spanId] };
  }
  if (inventory.gap !== null) return { status: "inconclusive", reason: inventory.gap, expected };
  const [unread] = others;
  if (unread?.declared.fits === "unknown") return { status: "inconclusive", expected, spanIds: [unread.spanId], reason: `A request for ${shown(unread.name)} could not be compared. ${unread.declared.reason}` };
  const open = calls.find(call => call.declared?.fits !== "yes");
  if (open) return { status: "inconclusive", expected, spanIds: [open.spanId], reason: open.declared?.fits === "unknown" ? `${called(open)} could not be compared. ${open.declared.reason}`
    : `This run was not compared with the input that ${shown(open.name)} declares. Capture the tool definitions of your model calls, then run this case once more.` };
  if (!calls.length) return { status: "pass", reason: tool === undefined ? "No tool was called." : `${shown(tool)} was never called.`, expected };
  return { status: "pass", reason: `${calls.length === 1 ? "The call fits its" : `All ${calls.length} calls fit their`} declared input.`, expected, spanIds: cite(calls) };
}

export const toolInputCheck: CheckModule<ToolInputRule> = {
  kind: "toolInput", version: "toolinput:1", parse, evaluate,
  label: ({ tool }) => `${tool ?? "Every tool"}: the input fits what the tool declares`,
  schema: { type: "object", required: ["kind"], additionalProperties: false, properties: {
    kind: { const: "toolInput" },
    tool: { type: "string", minLength: 1, maxLength: 128, description: "Leave out to look at every tool. The input is compared with the JSON Schema that the model calls of the run declare for the tool." },
  } },
};
