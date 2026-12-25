import { expect, test } from "bun:test";
import { availableChecks } from "../src/evaluations/checks";
import type { Rule } from "../src/evaluations/protocol";
import { parseRule } from "../src/evaluations/validation";

test("an unknown kind of check is refused with the kinds that exist", () => {
  const refusal = (rule: unknown) => { try { parseRule(rule); return ""; } catch (error) { return error instanceof Error ? error.message : String(error); } };
  const listed = /Use one of: (.+)$/.exec(refusal({ kind: "contains", value: "ok" }))?.[1].split(", ") as Rule["kind"][];
  expect(listed).toEqual(expect.arrayContaining(["output", "toolCount", "rubric", ...availableChecks().map(check => check.kind)]));
  for (const kind of listed) expect(refusal({ kind })).not.toContain("unknown kind of check");
});
