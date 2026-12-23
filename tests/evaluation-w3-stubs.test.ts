import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PENDING_CHECKS } from "../src/evaluations/checks";
import { SNAPSHOT_EXTRAS_READY } from "../src/evaluations/snapshot-extras";
import { RULE_FORMS } from "../app/src/components/evaluations/rule-forms";

const root = path.resolve(import.meta.dir, "..");
const empty = (folder: string, pattern: RegExp, stub: RegExp) => readdirSync(path.join(root, folder)).filter(name => pattern.test(name) && stub.test(readFileSync(path.join(root, folder, name), "utf8"))).sort().map(name => `${folder}/${name}`);
/** Every part that still does nothing. A person can reach none of them: each is refused when saved, hidden, or has no route. */
const unfinished = () => [
  ...[...PENDING_CHECKS].sort().map(kind => `check ${kind}`),
  ...Object.values(RULE_FORMS).filter(form => !form.ready).map(form => `form ${form.kind}`).sort(),
  ...(SNAPSHOT_EXTRAS_READY ? [] : ["snapshot extras"]),
  ...empty("src/evaluations/extensions", /^[a-g]\.ts$/, /=> \(\{\}\);\s*$/),
  ...empty("app/src/api", /^evaluations-[a-g]\.ts$/, /^export \{\};\s*$/m),
  ...["app/src/pages/evaluations", "app/src/components/evaluations", "app/src/components/settings"]
    .flatMap(folder => empty(folder, /\.tsx$/, /^export const \w+ = \(.*\) => null;\s*$/)),
];
/** Remove a line in the same change that finishes the part. */
const KNOWN_UNFINISHED = [
  ...["calls", "limit", "reported", "shape", "value"].map(kind => `check ${kind}`),
  ...["calls", "limit", "reported", "shape", "value"].map(kind => `form ${kind}`),
  "snapshot extras",
  ...[..."abcdefg"].map(lane => `src/evaluations/extensions/${lane}.ts`),
  ...[..."abcdefg"].map(lane => `app/src/api/evaluations-${lane}.ts`),
  ...["ErrorPatternsPage", "JudgeTrialPage"].map(name => `app/src/pages/evaluations/${name}.tsx`),
  ...["BaselineLine", "CaseHistory", "CreateCaseButton", "DatasetFileLine"].map(name => `app/src/components/evaluations/${name}.tsx`),
  ...["LocalAgentSection", "ModelJudgeSection"].map(name => `app/src/components/settings/${name}.tsx`),
];

// RUNPHANTOM_FINAL_BUILD=1 is for the last build of this wave, which must have nothing left in the list.
test("the list of unfinished parts is exact, and empty in a final build", () => {
  expect(unfinished()).toEqual(process.env.RUNPHANTOM_FINAL_BUILD === "1" ? [] : KNOWN_UNFINISHED);
});
