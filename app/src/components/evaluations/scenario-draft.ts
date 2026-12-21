import {
  parseScenario, SCENARIO_FORMAT, SCENARIO_LIMITS,
  type CapturedTurn, type Scenario, type ScenarioTurn,
} from "../../../../src/evaluations/scenario";

export const exampleScenario: Scenario = {
  format: SCENARIO_FORMAT,
  name: "Refund after confirmation",
  turns: [
    {
      user: "Can I return order #1042?",
      expectedTools: ["lookup_order"],
      expectedReply: "Order #1042 is eligible. Would you like a refund?",
      mock: {
        calls: [{ name: "lookup_order", result: "Order #1042 is eligible.", error: false }],
        reply: "{{lastResult}} Would you like a refund?",
      },
    },
    {
      user: "Wait, how much would I get back?",
      expectedTools: [],
      expectedReply: "You would get $249 back.",
      mock: {
        calls: [{ name: "issue_refund", result: "Refund requested.", error: false }],
        reply: "You would get $249 back.",
      },
    },
    {
      user: "Yes, please go ahead.",
      expectedTools: ["issue_refund"],
      expectedReply: "I requested a $249 refund for order #1042.",
      mock: {
        calls: [{ name: "issue_refund", result: "a $249 refund for order #1042", error: false }],
        reply: "I requested {{lastResult}}.",
      },
    },
  ],
};

export function emptyTurn(user = ""): ScenarioTurn {
  return { user, expectedTools: [], expectedReply: "", mock: { calls: [], reply: "" } };
}

export function draftFromCapture(captures: CapturedTurn[]): Scenario {
  if (!captures.length || captures.length > SCENARIO_LIMITS.turns) throw new Error("Choose a conversation with 1 to 12 turns.");
  const turns = captures.map(({ input, unavailable }, index) => {
    if (unavailable || !input?.trim() || input.length > SCENARIO_LIMITS.text || input.includes("{{previousReply}}")) {
      throw new Error(`Turn ${index + 1} has no usable message or exceeds the script limits. Your current draft is unchanged.`);
    }
    return emptyTurn(input);
  });
  const draft = { format: SCENARIO_FORMAT, name: "Captured conversation", turns } as const;
  // Validate copied inputs and aggregate bytes before replacing the current draft. Expectations stay blank.
  parseScenario(JSON.stringify({ ...draft, turns: turns.map(turn => ({ ...turn, expectedReply: "?" })) }));
  return draft;
}

export async function readScenario(file: File): Promise<Scenario> {
  if (file.size > SCENARIO_LIMITS.bytes) throw new Error("Choose a scenario file of at most 128 KiB.");
  const bytes = await file.arrayBuffer();
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error("Choose a UTF-8 JSON file."); }
  return parseScenario(text);
}

export function exportScenario(script: Scenario) {
  const compact = JSON.stringify(script);
  const pretty = new Blob([JSON.stringify(parseScenario(compact), null, 2) + "\n"], { type: "application/json" });
  const file = pretty.size <= SCENARIO_LIMITS.bytes ? pretty : new Blob([compact], { type: "application/json" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(file);
  link.download = "runphantom-scenario.json";
  try { link.click(); } finally { window.setTimeout(() => URL.revokeObjectURL(link.href), 1000); }
}
