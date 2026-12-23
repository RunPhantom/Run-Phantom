import { getDrizzleDb } from "../db";
import { loadSnapshot } from "./loader";
import { EVALUATION_LIMITS as L, type CheckPreview, type CheckPreviewRequest } from "./protocol";
import { evaluateRule } from "./rules";
import { parseRule } from "./validation";
import { array, fields, object, parseId } from "./validation-primitives";

export function parseCheckPreview(value: unknown): CheckPreviewRequest {
  const body = object(value, "check preview");
  fields(body, ["runId", "outputSpanId", "rules"], "check preview");
  return { runId: parseId(body.runId), ...(Object.hasOwn(body, "outputSpanId") ? { outputSpanId: parseId(body.outputSpanId) } : {}),
    rules: array(body.rules, "rules", L.MAX_RULES, 1).map(parseRule) };
}

/** Grades draft checks on a captured run with the evaluator an experiment uses. Stores nothing and calls no model. */
export function previewChecks(value: unknown): CheckPreview {
  const { runId, outputSpanId, rules } = parseCheckPreview(value), db = getDrizzleDb();
  return db.transaction(() => {
    const snapshot = loadSnapshot(runId, outputSpanId);
    const { updatedAt } = db.$client.query("SELECT last_updated_at AS updatedAt FROM runs WHERE id = ?").get(runId) as { updatedAt: number };
    return { runId, updatedAt, checks: rules.map(rule => evaluateRule(rule, snapshot)) };
  });
}
