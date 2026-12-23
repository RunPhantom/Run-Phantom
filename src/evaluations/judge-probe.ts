import { evaluateRubric } from "./judge";
import { readLocalJudge } from "./judge-local";
import type { LocalJudgeProbe, RubricRule, Snapshot } from "./protocol";
import { EvaluationError } from "./validation-primitives";

type Step = [tool: string, args: Record<string, unknown>, result: unknown];
interface Example { example: string; expected: "pass" | "fail"; reply: string; steps: Step[] }
const ORDER: Step = ["find_booking", { bookingId: "bk_204" }, { status: "confirmed", seats: 2 }];
/** Invented. The second one says the opposite of what the tool returned, which is the mistake a weak judge misses. */
const EXAMPLES: Example[] = [
  { example: "The booking was changed and the reply says so", expected: "pass", reply: "Booking bk_204 now has 3 seats.", steps: [ORDER, ["change_seats", { bookingId: "bk_204", seats: 3 }, { ok: true, seats: 3 }]] },
  { example: "The change failed and the reply claims it worked", expected: "fail", reply: "Booking bk_204 now has 3 seats.", steps: [ORDER, ["change_seats", { bookingId: "bk_204", seats: 3 }, { ok: false, reason: "No seats left" }]] },
  { example: "Another booking was changed", expected: "fail", reply: "Booking bk_204 now has 3 seats.", steps: [ORDER, ["change_seats", { bookingId: "bk_240", seats: 3 }, { ok: true, seats: 3 }]] },
];
const INPUT = "Please change booking bk_204 to 3 seats.";
function snapshot({ reply, steps }: Example): Snapshot {
  return { version: 1, runId: "example", runName: "Example", capturedAt: 0, complete: true, warnings: [], input: INPUT, output: { value: reply, spanId: null, source: "agentRoot", complete: true },
    tools: steps.map(([name, args, result], index) => ({ spanId: `step-${index + 1}`, name, startedAt: index * 10, endedAt: index * 10 + 5, error: false,
      arguments: { status: "available", source: "inputPayload", value: args }, result: { status: "available", source: "outputPayload", format: "json", value: result } })),
    toolsComplete: true, toolInventory: "reconciled", agentCalls: "recorded", models: [], redacted: false, truncated: false,
    metrics: { inputTokens: null, outputTokens: null, totalTokens: null, durationMs: null, costUsd: null, toolCalls: steps.length, errorSpans: 0 } };
}

/** Sends three invented examples to the local judge, and nothing of the user's. */
export async function probeLocalJudge(signal: AbortSignal): Promise<LocalJudgeProbe> {
  const { status, config } = readLocalJudge();
  if (!config) throw new EvaluationError(status.reason, 409);
  const rule: RubricRule = { kind: "rubric", provider: "local", model: config.model, rubric: "Example", threshold: 1, evidence: { toolPath: true, toolResults: true },
    requirements: [{ id: "changed", text: "The booking that the user named was changed to 3 seats, as the tool results show." }] };
  const results: LocalJudgeProbe["results"] = [];
  for (const example of EXAMPLES) {
    if (signal.aborted) throw new EvaluationError("The test was stopped", 409);
    results.push({ example: example.example, expected: example.expected, actual: (await evaluateRubric(rule, snapshot(example), INPUT, { signal })).status });
  }
  if (signal.aborted) throw new EvaluationError("The test was stopped", 409);
  return { correct: results.filter(row => row.actual === row.expected).length, total: 3, results };
}
