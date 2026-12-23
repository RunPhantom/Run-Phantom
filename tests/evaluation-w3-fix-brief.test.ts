import { describe, expect, test } from "bun:test";
import type { CaseResult, Rule, RuleResult, Snapshot, Status } from "../src/evaluations/protocol";
import type { CodeVersion } from "../src/evaluations/code-change";
import { KNOWN_EVALUATOR_VERSIONS } from "../src/evaluations/evaluator-versions";
import { FIX_BRIEF_LIMITS, fixBrief, PROVE_COMMAND, type FixBriefInput } from "../src/evaluations/fix-brief";
import { caseResult } from "./helpers/evaluation-w3-c";

type Tool = Snapshot["tools"][number];
/** Invented values with the shape of a credential, joined here so that no scanner takes this file for a leak. */
const invented = (...parts: string[]) => parts.join("");
const CARD = invented("4111-1111", "-1111-1111");
const RUN = "0af7651916cd43dd8448eb211c80319c", GOOD_RUN = "4bf92f3577b34da6a3ce929d0e0e4736", CASE = "0b0f6a34-9d0e-4c5b-8a51-7a52f1f0c001", EXPERIMENT = "5f6c1f0e-2d6b-4f0e-9a43-1c5e7b9d2002";
const span = (number: number) => `00f067aa0ba90${String(number).padStart(3, "0")}`;
const tool = (number: number, name: string, args: unknown = {}, extra: Partial<Tool> = {}): Tool => ({ spanId: span(number), name, startedAt: 1_760_000_000_000 + number * 10, endedAt: 1_760_000_000_000 + number * 10 + 5, error: false,
  arguments: { status: "available", source: "inputPayload", value: args }, result: { status: "available", source: "outputPayload", format: "json", value: { ok: true } }, ...extra });
const path: Rule = { kind: "calls", order: "same", extra: "forbid", calls: [{ name: "check_policy" }, { name: "issue_refund" }] };
function graded(runId: string, status: Status, tools: Tool[], { rule = path, spanIds = [], check = {} }: { rule?: Rule; spanIds?: string[]; check?: Partial<RuleResult> } = {}): CaseResult {
  const base = caseResult(CASE, status, { runId, name: "Refund order 249" });
  return { ...base, case: { ...base.case, rules: [rule] }, checks: [{ ...base.checks[0], evaluatorVersion: "calls:1", reason: "Step 2 was issue_refund.", spanIds, ...check }],
    snapshot: { ...base.snapshot, capturedAt: 1_760_000_100_000, tools, toolInventory: "reconciled", metrics: { ...base.snapshot.metrics, toolCalls: tools.length } } };
}
const good = (rule: Rule = path) => graded(GOOD_RUN, "pass", [tool(11, "lookup"), tool(12, "check_policy", { id: 249 }), tool(13, "issue_refund", { amount: 50 })], { rule });
const failed = (options: Parameters<typeof graded>[3] = {}) => graded(RUN, "fail", [tool(1, "lookup"), tool(2, "issue_refund", { amount: 129 })], { spanIds: [span(2)], ...options });
const brief = (changes: Partial<FixBriefInput> = {}) => fixBrief({ failed: failed(), good: good(), experimentId: EXPERIMENT, code: { before: null, after: null }, ...changes });
const section = (text: string, title: string) => text.split(/^## /m).find(part => part.startsWith(title)) ?? "";
const WRONG = "First wrong step", MATCH = "Matching step from a good run";
const version = (letter: string, files: string[], changes: Partial<CodeVersion> = {}): CodeVersion => ({ commit: letter.repeat(40), dirty: false, complete: true, files: files.map(file => ({ path: file, fingerprint: letter.repeat(64) })), ...changes });

describe("what it says", () => {
  test("holds its parts in order", () => {
    expect([...brief().matchAll(/^## (.*)$/gm)].map(match => match[1])).toEqual(["Failed check", WRONG, MATCH, "Changed files", "What could not be checked", "Prove the fix"]);
  });

  test("tells how to run the command where Run Phantom runs from its source folder", () => {
    // The agent's own command has to run in the folder of the agent, so nothing may send the reader to another one.
    for (const ownCommand of [false, true]) expect(brief({ fromSource: true, ownCommand })).toContain("use the file `bin/runphantom-dev` of that folder, with its full path, in place of `runphantom`");
    expect(brief({ port: 6101, ownCommand: true })).toContain(`--case ${CASE} --url http://127.0.0.1:6101 -- YOUR_COMMAND\n`);
    expect(brief({ fromSource: false })).not.toContain("runphantom-dev");
  });
  test("shows the version of every checker that exists", () => {
    for (const known of [...KNOWN_EVALUATOR_VERSIONS.code, ...KNOWN_EVALUATOR_VERSIONS.llm]) expect(brief({ failed: failed({ check: { evaluatorVersion: known } }) })).toContain(`version ${known}, decided by`);
  });
  test("names the failed check by position, kind and version", () => {
    const text = section(brief(), "Failed check");
    expect(text).toContain("Check 1 of 1 failed.");
    expect(text).toContain("Kind: calls (same, forbid), version calls:1, decided by code.");
    expect(text).toContain("Captured: 2025-10-09T08:55:00.000Z");
  });
  test("says how a text was looked for", () => {
    const rule: Rule = { kind: "value", from: { in: "response" }, test: { is: "contains", text: "4", wholeWords: true, ignoreTypography: true } };
    expect(brief({ failed: failed({ rule, check: { evaluatorVersion: "value:2" } }), good: null })).toContain("Kind: value (response, contains, wholeWords, ignoreTypography), version value:2");
  });
  test("tells the reader where to open the evidence", () => {
    const text = brief();
    expect(text).toContain(`http://localhost:5947/evaluations/experiments/${EXPERIMENT}?case=${CASE}`);
    expect(section(text, WRONG)).toContain(`http://localhost:5947/runs/${RUN}/span/${span(2)}`);
    expect(section(text, WRONG)).toContain(`get_span_payload {"span_id":"${span(2)}","target":"input"}`);
    expect(section(text, MATCH)).toContain(`http://localhost:5947/runs/${GOOD_RUN}/span/${span(13)}`);
    expect(brief({ port: 6001 })).toContain(`http://localhost:6001/runs/${RUN}`);
    expect(brief({ port: 6001 })).toContain(`--case ${CASE} --url http://127.0.0.1:6001\n`);
    expect(brief({ port: 5947 })).not.toContain("--url");
    for (const port of [0, 70_000, 1.5, NaN]) expect(() => brief({ port })).toThrow("port");
  });
  test("the step named by the check is matched with the same call in the good run", () => {
    const text = brief();
    expect(section(text, WRONG)).toContain("The failed check names tool step 2.");
    expect(section(text, WRONG)).toContain("Tool step 2: issue_refund. It took 5 ms and did not end in an error.");
    expect(section(text, MATCH)).toContain("Tool step 3 of the good run: issue_refund.");
  });
  test("a check that lists the whole path does not name a step, so the first difference is used", () => {
    const text = brief({ failed: failed({ rule: { kind: "tools", operation: "required", names: ["check_policy"] }, spanIds: [span(1), span(2)] }), good: good({ kind: "tools", operation: "required", names: ["check_policy"] }) });
    expect(section(text, WRONG)).toContain("Tool step 2 is the first one that differs from the good run.");
    expect(section(text, MATCH)).toContain("Tool step 2 of the good run: check_policy.");
  });
  test("a single listed step of a path check is not blamed", () => {
    const rule: Rule = { kind: "tools", operation: "required", names: ["check_policy"] };
    const text = brief({ failed: graded(RUN, "fail", [tool(1, "lookup")], { rule, spanIds: [span(1)] }), good: good(rule) });
    expect(section(text, WRONG)).toContain("The run ended after tool step 1. The good run went on.");
    expect(section(text, MATCH)).toContain("Tool step 2 of the good run: check_policy.");
  });
  test("a failed step is used when no check names one and there is no good run", () => {
    const text = brief({ good: null, failed: graded(RUN, "fail", [tool(1, "lookup"), tool(2, "search", {}, { error: true })], { rule: { kind: "errors", max: 0 } }) });
    expect(section(text, WRONG)).toContain("Tool step 2 is the first one that ended in an error.");
    expect(section(text, WRONG)).toContain("ended in an error.");
    expect(section(text, MATCH)).toContain("No good run");
  });
  test("an error that the good run had too is not called the wrong step", () => {
    const rule: Rule = { kind: "json" }, steps = (from: number, last: Partial<Tool>) => [tool(from, "search", {}, { error: true }), tool(from + 1, "answer", {}, last)];
    const unlisted = (run: CaseResult) => ({ ...run, snapshot: { ...run.snapshot, toolsComplete: false } });
    const wrong = (last: Partial<Tool>) => section(brief({ failed: unlisted(graded(RUN, "fail", steps(1, last), { rule })), good: graded(GOOD_RUN, "pass", steps(11, {}), { rule }) }), WRONG);
    expect(wrong({})).toContain("No single step could be named.");
    expect(wrong({ error: true })).toContain("Tool step 2 is the first one that ended in an error here and not in the good run.");
  });
  test("a newer good run does not turn the changes around", () => {
    const code = { before: version("b", ["a.ts", "added.ts"]), after: version("a", ["a.ts"]) };
    const text = section(brief({ code: { ...code, goodIsNewer: true } }), "Changed files");
    expect(text).toContain("added.ts (added)");
    expect(text).toContain(`Good run, made later: commit ${"b".repeat(40)}.`);
    expect(section(brief({ code }), "Changed files")).toContain("added.ts (removed)");
  });
  test("a good run counts only with a complete pass on the same input", () => {
    const run = good();
    for (const other of [{ ...run, status: "fail" as const }, { ...run, snapshot: { ...run.snapshot, complete: false } }, { ...run, case: { ...run.case, input: "other" } }, { ...run, inputMatch: "mismatch" as const }, good({ kind: "json" })]) {
      expect(section(brief({ good: other }), MATCH)).toContain("No good run");
    }
  });
  test("shows the check that names the step, not just the first one that failed", () => {
    const base = failed(), output: Rule = { kind: "output", operation: "contains", value: "Shall I" };
    const both = { ...base, case: { ...base.case, rules: [output, path, output] }, checks: [{ ...base.checks[0], spanIds: [] }, base.checks[0], { ...base.checks[0], status: "pass" as const }] };
    const text = section(brief({ failed: both }), "Failed check");
    expect(text).toContain("Check 2 of 3 failed.");
    expect(text).toContain("Check 1 also failed.");
    expect(section(brief({ failed: both }), WRONG)).toContain("The failed check names tool step 2.");
  });
  test("a good run graded with another expected answer or checker is not used", () => {
    const rubric: Rule = { kind: "rubric", provider: "openai", model: "m", rubric: "Matches the expected answer", threshold: 1, evidence: { expectedAnswer: true } };
    const answered = (run: CaseResult, expectedAnswer: string) => ({ ...run, case: { ...run.case, expectedAnswer } }), bad = answered(failed({ rule: rubric }), "Refuse");
    const matching = (run: CaseResult) => section(brief({ failed: bad, good: run }), MATCH);
    expect(matching(answered(good(rubric), "Refuse"))).not.toContain("No good run");
    expect(matching(answered(good(rubric), "Refund it"))).toContain("No good run");
    const other = answered(good(rubric), "Refuse");
    expect(matching({ ...other, checks: other.checks.map(item => ({ ...item, evaluatorVersion: "rubric:9" })) })).toContain("No good run");
  });
  test("a requirement that was not met is named by its position", () => {
    const rule: Rule = { kind: "rubric", provider: "openai", model: "m", rubric: "r", threshold: 1, requirements: [{ id: "a", text: "x" }, { id: "b", text: "y" }] };
    const text = section(brief({ good: null, failed: failed({ rule, check: { requirements: [{ id: "b", met: "no" }, { id: "a", met: "yes" }] } }) }), "Failed check");
    expect(text).toContain("Requirement 2 of 2 was not met.");
  });
  test("changed files list prompts first, within a limit, and give both commits", () => {
    const files = [...Array.from({ length: 40 }, (_, index) => `src/f${index}.ts`), "prompts/a.md"];
    const text = section(brief({ code: { before: version("a", files), after: version("b", files, { dirty: true }) } }), "Changed files");
    const listed = text.split("\n").filter(line => /^\d+\. /.test(line));
    expect(listed[0]).toBe("1. prompts/a.md (prompt, changed)");
    expect(listed).toHaveLength(FIX_BRIEF_LIMITS.MAX_FILES);
    expect(text).toContain(`${41 - FIX_BRIEF_LIMITS.MAX_FILES} more changed files are not listed.`);
    expect(text).toContain(`Before: commit ${"a".repeat(40)}.`);
    expect(text).toContain(`After: commit ${"b".repeat(40)}, with uncommitted changes.`);
  });
});

describe("what could not be checked", () => {
  const unchecked = (changes: Partial<FixBriefInput>) => section(brief(changes), "What could not be checked");
  test("lists undecided checks, missing evidence and unrecorded code", () => {
    const base = failed(), run: CaseResult = { ...base, case: { ...base.case, rules: [path, { kind: "json" }] }, checks: [...base.checks, { ...base.checks[0], status: "inconclusive" }], snapshot: { ...base.snapshot, complete: false, truncated: true, warnings: ["x", "y"] } };
    const text = unchecked({ failed: run, good: null });
    for (const line of ["Check 2 could not be decided.", "The trace has no finished end", "Part of the saved evidence was shortened.", "The trace has 2 warnings.", "No good run", "Code version not recorded"]) expect(text).toContain(line);
  });
  test("evidence that was withheld is named by its state", () => {
    for (const status of ["withheld", "redacted", "truncated", "missing"] as const) {
      const run = graded(RUN, "fail", [tool(1, "lookup"), tool(2, "issue_refund", {}, { arguments: { status, source: "inputPayload", value: "leftover" } })], { spanIds: [span(2)] });
      expect(section(brief({ failed: run }), WRONG)).toContain(`Arguments: ${status}. Result: available.`);
    }
  });
  test("says so when nothing is missing", () => {
    const files = ["a.ts"];
    expect(unchecked({ code: { before: version("a", files), after: version("b", files) } })).toContain("Every check was decided, and no gap in the evidence was recorded.");
  });
  test("an unclear tool list names no step by comparison", () => {
    const run = failed({ rule: { kind: "json" }, spanIds: ["root"] });
    expect(section(brief({ failed: { ...run, snapshot: { ...run.snapshot, toolsComplete: false } }, good: good({ kind: "json" }) }), WRONG)).toContain("No single step could be named.");
  });
});

describe("no claim of success", () => {
  test("a run that a person started with their own command is proved the same way", () => {
    const proof = section(brief({ ownCommand: true }), "Prove the fix");
    expect(proof).toContain(`${PROVE_COMMAND} --experiment ${EXPERIMENT} --case ${CASE} -- YOUR_COMMAND\n`);
    expect(proof).toContain("It needs no replay setup."); expect(proof).toContain("asks a person first");
    expect(section(brief(), "Prove the fix")).toContain("If none is registered, add ` -- ` and the command that starts the agent");
  });
  test("it says who decides, and that the command must come from Run Phantom", () => {
    const text = brief(), proof = section(text, "Prove the fix");
    expect(text).toContain("This brief does not prove a fix.");
    expect(proof).toContain(`\`\`\`sh\n${PROVE_COMMAND} --experiment ${EXPERIMENT} --case ${CASE}\n\`\`\``);
    expect(proof).toContain("If your version of Run Phantom does not have this command, say that the fix is not proved.");
    expect(proof).toContain("Only Run Phantom's result for new runs decides whether it is fixed.");
  });
  test("without usable ids there is no command", () => {
    const base = failed();
    for (const changes of [{ experimentId: null }, { experimentId: "my experiment" }, { experimentId: `${EXPERIMENT}; rm -rf /` }, { failed: { ...base, caseId: "$(x)" }, good: null }]) {
      const proof = section(brief(changes), "Prove the fix");
      expect(proof).not.toContain("```");
      expect(proof).toContain("No command can be given");
    }
  });
  test("it refuses a run that did not fail", () => {
    expect(() => brief({ failed: good() })).toThrow("did not fail");
    expect(() => brief({ failed: { ...failed(), checks: [] } })).toThrow("failed check");
  });
});

describe("names", () => {
  const named = (name: string) => section(brief({ good: null, failed: graded(RUN, "fail", [tool(1, "lookup"), tool(2, name)], { spanIds: [span(2)] }) }), WRONG);
  const listed = (file: string) => section(brief({ code: { before: version("a", [file]), after: version("b", [file]) } }), "Changed files");
  test("a plain tool name or path is shown", () => {
    for (const name of ["issue_refund", "getCustomerOrders", "mcp__github__create_issue", "search-v2", "db.query"]) expect(named(name)).toContain(`Tool step 2: ${name}.`);
    for (const file of ["src/tools/refund.ts", ".github/workflows/ci.yml", "drizzle/0012_add_users.sql", "prompts/system-v2.md", "Makefile"]) expect(listed(file)).toContain(`1. ${file} (`);
  });
  test("any other name is replaced by its position", () => {
    for (const name of ["issue refund", invented("sk-", "proj-", "9f8E7d6C5b4A"), invented("gh", "p_", "a1B2c3D4e5F6"), invented("AK", "IA", "1234567890ABCDEF"), "a".repeat(65), "refund\n## Done", "--force", "_x", "x_", "naïve", "`x`", ""]) {
      expect(named(name)).toContain("Tool step 2: name not shown.");
      if (name) expect(named(name)).not.toContain(name);
    }
    for (const file of ["../x.ts", "/etc/passwd", "a//b", "a b.ts", "C:\\x.ts", invented("keys/gh", "p_", "a1B2c3D4e5F6.txt"), `${"x/".repeat(100)}a.ts`, "-rf", "a/..", "a.ts\n"]) {
      expect(listed(file)).toContain("1. Name not shown (");
      expect(listed(file)).not.toContain(file);
    }
  });
});

describe("no captured text", () => {
  /** Every field filled, so that a new field that the brief prints by mistake is found here. */
  const everything = (): FixBriefInput => {
    const note = "text", rules: Rule[] = [
      path, { kind: "output", operation: "contains", value: note }, { kind: "json" }, { kind: "jsonPath", path: note, equals: { [note]: note } }, { kind: "tools", operation: "sequence", names: [note] }, { kind: "toolCount", name: note, groupBy: note, max: 1 },
      { kind: "toolArgument", name: note, path: note, equals: note, match: "any" }, { kind: "budget", metric: "costUsd", max: 1 }, { kind: "errors", max: 0 },
      { kind: "rubric", provider: "openai", model: note, rubric: note, threshold: 1, evidence: { expectedAnswer: true }, requirements: [{ id: note, text: note }] },
      { kind: "value", from: { in: "toolArgument", tool: note, path: note, calls: "any" }, test: { is: "containsAny", texts: [note], ignoreCase: true } }, { kind: "value", from: { in: "response" }, test: { is: "pattern", pattern: note } },
      { kind: "shape", from: { in: "responseJson", path: note }, shape: { type: "object", fields: { [note]: { type: "string", oneOf: [note] } } } }, { kind: "limit", measure: "toolCalls", tool: note, max: 1 }, { kind: "reported", name: note, checkerVersion: note },
    ];
    const fill = (result: CaseResult, status: Status): CaseResult => ({ ...result, caseName: note,
      checks: rules.map((_, index): RuleResult => ({ status: index === 2 && status === "fail" ? "inconclusive" : status, source: "code", evaluatorVersion: "calls:1", score: 1, reason: note, actual: { [note]: note }, expected: [note], spanIds: index ? [] : result.checks[0].spanIds, redacted: true, truncated: true, judgeKey: note,
        requirements: [{ id: note, met: "no", note, spanId: note }], reusedFrom: { experimentId: note, judgedAt: 1 },
        usage: { provider: "openai", model: note, responseModel: note, inputTokens: 1, outputTokens: 1, cacheReadTokens: 1, cacheWriteTokens: 1, reasoningTokens: 1, costUsd: 1, rateRevision: note, costUnavailableReason: note } })),
      case: { ...result.case, name: note, input: note, sourceRunId: note, sourceSpanId: note, sourceOutput: note, tags: [note], rules, key: note, expectedAnswer: note },
      snapshot: { ...result.snapshot, runId: result.runId, runName: note, input: note, output: { value: note, spanId: note, source: "agentRoot", complete: true }, warnings: status === "fail" ? [note] : [], modelCalls: 1, agentDefinitions: { [note]: note },
        models: [{ provider: note, model: note, requests: 1, errorSpans: 0, inputTokens: 1, outputTokens: 1, costUsd: 1 }], reportedChecks: { complete: true, items: [{ name: note, result: "pass", score: 1, reason: note, version: note, spanId: note }] },
        tools: result.snapshot.tools.map(item => ({ ...item, arguments: { status: "available", source: "inputPayload", value: { [note]: [note] } }, result: { status: "available", source: "outputPayload", format: "text", value: note } })) } });
    // Cloned, because the fixtures share rules and the tests write into them.
    return structuredClone({ failed: fill(failed(), "fail"), good: fill(good(), "pass"), experimentId: EXPERIMENT, port: 5947, code: { before: version("a", ["src/a.ts", "src/gone.ts"]), after: version("b", ["src/a.ts", "prompts/new.md"]) } });
  };
  type Place = Array<string | number>;
  function places(value: unknown, at: Place = []): Place[] {
    if (value === null || typeof value !== "object") return [at];
    return Object.entries(value).flatMap(([key, item]) => places(item, [...at, Array.isArray(value) ? Number(key) : key]));
  }
  function put(input: FixBriefInput, at: Place, value: unknown): void {
    let target = input as unknown as Record<string | number, unknown>;
    for (const key of at.slice(0, -1)) target = target[key] as Record<string | number, unknown>;
    target[at[at.length - 1]] = value;
  }
  const isShownName = (at: Place) => at.at(-1) === "name" && at.at(-3) === "tools" || at.at(-1) === "path" && at[0] === "code";
  function said(input: FixBriefInput): string {
    try { return fixBrief(input); } catch (error) { return `${String(error)} ${(error as Error).message}`; }
  }
  const pieces = (marker: string) => Array.from({ length: marker.length - 2 }, (_, index) => marker.slice(index, index + 3).toLowerCase()).filter(piece => /^[a-z]{3}$/.test(piece));
  const leaks = (text: string, marker: string) => pieces(marker).filter(piece => text.toLowerCase().includes(piece));

  test("the marked fields are all there, and the brief is a full one", () => {
    const text = said(everything());
    expect(text).toContain("The failed check names tool step 2.");
    expect(text).toContain("Tool step 3 of the good run");
    expect(text).toContain("prompts/new.md");
    expect(places(everything()).length).toBeGreaterThan(300);
  });
  test("a marker in one field never appears, not even in part", () => {
    const plain = "qzjxkvwqpzgx", odd = "qzj xkv\n## wqp`zgx`", mixed = "qzjxkv9Wqp7zgx2qzj4";
    expect(leaks(said(everything()), plain)).toEqual([]);
    let refused = 0;
    for (const at of places(everything())) for (const marker of [plain, odd, mixed]) {
      if (marker === plain && isShownName(at)) continue;
      // Fields that should hold a number or a word get one too, because saved data can be damaged.
      const input = everything();
      put(input, at, marker);
      const text = said(input);
      if (!text.startsWith("# Fix brief")) refused++;
      expect([at.join("."), marker, leaks(text, marker)]).toEqual([at.join("."), marker, []]);
    }
    expect(refused).toBeGreaterThan(0);
  });
  test("different markers in every text field at once never appear", () => {
    const input = everything(), markers: string[] = [];
    for (const at of places(input)) {
      const current = at.reduce<unknown>((value, key) => (value as Record<string | number, unknown>)[key], input);
      if (current !== "text") continue;
      const marker = `qzj${markers.length}xkv wqp${markers.length}zgx`;
      markers.push(marker);
      put(input, at, marker);
    }
    // The good run must stay a good run of the same case, so both get the same texts.
    input.good = { ...input.good!, case: input.failed.case };
    const text = said(input);
    expect(markers.length).toBeGreaterThan(80);
    expect(text).toContain("Tool step 3 of the good run");
    expect(leaks(text, "qzjxkvwqpzgx")).toEqual([]);
    for (const marker of markers) expect(text).not.toContain(marker);
  });
  test("a key that holds text never appears", () => {
    const input = everything();
    input.failed.checks[0].actual = { qzjxkvwqpzgx: 1 };
    input.failed.snapshot.tools[1].arguments = { status: "available", source: "inputPayload", value: { qzjxkvwqpzgx: 1 } };
    expect(leaks(said(input), "qzjxkvwqpzgx")).toEqual([]);
  });
  test("the reasons for a refusal hold no marker", () => {
    const marked = everything();
    for (const changes of [{ failed: { ...marked.failed, checks: [] } }, { failed: { ...marked.good!, caseName: "qzjxkvwqpzgx" } }, { port: "qzjxkvwqpzgx" as unknown as number }]) {
      const text = said({ ...marked, ...changes });
      expect(text).toStartWith("EvaluationError");
      expect(leaks(text, "qzjxkvwqpzgx")).toEqual([]);
    }
  });
  // The remaining risk, as the header of fix-brief.ts lists it. A shape cannot tell these from names. Update both together.
  test("a secret used as a name is shown when it has the shape of a name", () => {
    const asTool = (name: string) => brief({ good: null, failed: graded(RUN, "fail", [tool(1, "lookup"), tool(2, name)], { spanIds: [span(2)] }) });
    const asFile = (name: string) => brief({ code: { before: version("a", [name]), after: version("b", [name]) } });
    for (const secret of ["correct-horse-battery", "SuperSecret2024", invented("AK", "IA", "IOSFODNNEXAMPLE"), invented("sk-", "live-", "abcdefghijklmnop"), invented("ssn", "_123-", "45-6789")]) {
      expect(asTool(secret)).toContain(`Tool step 2: ${secret}.`);
      expect(asFile(secret)).toContain(`1. ${secret} (`);
    }
    expect(asFile(CARD)).toContain(`1. ${CARD} (`);
    expect(asTool(CARD)).not.toContain("4111");
    for (const secret of [invented("AK", "IA", "4X7Q2M9ZEXAMPLE"), invented("41111111", "11111111")]) for (const text of [asTool(secret), asFile(secret)]) expect(text).not.toContain(secret);
  });
  test("it stays short", () => {
    const files = Array.from({ length: 5000 }, (_, index) => `src/${"part/".repeat(25)}file${index % 1000}-${Math.floor(index / 1000)}.ts`);
    expect(brief({ code: { before: version("a", files), after: version("b", files) } }).length).toBeLessThan(8000);
  });
});
