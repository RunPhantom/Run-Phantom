import { describe, expect, test } from "bun:test";
import { normalizeClaudeHook } from "../src/coding-hooks/claude";
import { evaluateRubric } from "../src/evaluations/judge";
import { planCheck } from "../src/evaluations/judge-estimate";
import { NOT_SENT } from "../src/evaluations/judge-request";
import { parseExternalEvidence } from "../src/evaluations/external-evidence";
import { captureOtlpEvidence, validateOtlpEvidence } from "../src/spans/otlp-evidence";
import { VerificationBridge } from "../src/verification/bridge";
import type { RubricRule, Snapshot } from "../src/evaluations/protocol";
import { redactNestedText, redactText } from "../src/verification/serialization";
import { answers, INPUT, openai, provider, rule, snapshot, tool } from "./helpers/evaluation-w3-b";

const SECRET = "hunter2-blue", MASK = "[REDACTED]";

describe("a secret on the first line below another key", () => {
  test.each([
    ["the first nested line", `db:\n  password: ${SECRET}\n`], ["a line between them", `db:\n  host: a\n  password: ${SECRET}\n`], ["deeper nesting", `prod:\n  db:\n    login:\n      password: ${SECRET}\n`],
    ["a list item", `users:\n  - password: ${SECRET}\n`], ["a key below a list item", `users:\n  - login:\n      password: ${SECRET}\n`], ["Windows line ends", `db:\r\n  password: ${SECRET}\r\n`], ["tabs", `db:\n\tpassword:\t${SECRET}\n`],
    ["a blank line", `db:\n\n  password: ${SECRET}\n`], ["a parent in quotes", `"db":\n  password: ${SECRET}\n`], ["a value in quotes", `db:\n  password: "${SECRET}"\n`], ["one line", `db: password: ${SECRET}`], ["a text in quotes", `db: "password: ${SECRET}"`],
    ["an equals sign", `env:\n  DB_PASSWORD=${SECRET}\n`], ["an empty line of .env before it", `HOST=\nDB_PASSWORD=${SECRET}\nPORT=1\n`], ["TOML", `[db]\npassword = "${SECRET}"\nport = 1\n`], ["TOML after an empty value", `host =\npassword = "${SECRET}"\n`],
    ["the value on its own line", `db:\n  password:\n    ${SECRET}\n`], ["a value that ends with a colon", `db:\n  password: ${SECRET}:\n`], ["a parent with a name of a secret above a group", `db:\n  secret:\n    password: ${SECRET}\n`],
  ])("%s", (_name, text) => { expect(redactNestedText(text)).toBe(text.replace(SECRET, MASK).replace(`${MASK}:`, MASK)); expect(redactNestedText(redactNestedText(text))).toBe(redactNestedText(text)); });
  test("a parent that is itself the name of a secret", () => { expect(redactNestedText(`secret:\n  password: ${SECRET}\n`)).toBe(`secret:\n  ${MASK} ${MASK}\n`); });
  test("a value that is a field itself does not end the search", () => {
    for (const text of [`a: secret= api_key=\n${SECRET}`, `a:\n  secret: password:\n  ${SECRET}`, `a: secret: token: ${SECRET}`]) expect(redactNestedText(text)).not.toContain(SECRET);
    expect(redactNestedText(`HOST= DB_PASSWORD=${SECRET} run`)).toBe(`HOST= DB_PASSWORD=${MASK} run`); expect(redactNestedText(`note = "password = ${SECRET}"`)).toBe(`note = "password = ${MASK}"`);
  });
  test("a rule that a caller gives also decides below a key", () => { expect(redactNestedText(`db:\n  shade: blue\n  password: ${SECRET}`, key => key === "shade")).toBe(`db:\n  shade: ${MASK}\n  password: ${SECRET}`); });
});

test("ordinary text below a key stays as it was", () => {
  for (const text of ["properties:\n  password:\n    type: string\n", "properties:\r\n  password:\r\n    type: string\r\n", "HOST=\nPASSWORD=\nPORT=1\n", "db:\n  password:\nport: 1\n", "fields:\n  token:\n    - a\n", "db:\n  user: mira\n  port: 1\n", "a: b: c", "url: /blob?page=1", "time: 10:30:00", "fields:\n  password\n  token\n",
    // Code, where the second name is a parameter, an operand, a type or another variable.
    "filter: token => token.ok", "const add =\n  token => 1", "end: token === 1", "valid = token == null", "exports.a = exports.nameToken = exports.b", "const out: SecretFile = {};", "b = a ? c : token = (x)", "token.state_ = Token::State::Invalid;",
    // A name whose quote closes right behind it, and a comment below a field without a value.
    'def output(self, header="Set-Cookie:"):', "ask(user, prompt='Password: ')", "db:\n  password:\n  # set by the operator\n", "x:\n  token:\n  :param int size: the size\n"]) expect(redactNestedText(text)).toBe(text);
});

test("time grows in step with the length of the text", () => {
  for (const text of ["a: ".repeat(400_000), "password: ".repeat(150_000), "a:\n  password: ".repeat(80_000), `a:${" ".repeat(1_000_000)}`, `a:${" \n".repeat(300_000)}password:${" \n".repeat(300_000)}`, "a: b".repeat(300_000), `a: ${"b".repeat(1_000_000)}`, "secret: token: ".repeat(80_000), `a: "${"b=".repeat(400_000)}`]) {
    const startedAt = performance.now(); redactNestedText(text);
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  }
});

describe("new text is cleaned where it comes in or goes out to a model", () => {
  const NESTED = `db:\n  password: ${SECRET}`, CLEAN = `db:\n  password: ${MASK}`;
  test("a step", () => {
    const evidence = captureOtlpEvidence({ attributes: [{ key: "note", value: { stringValue: NESTED } }] }, {}, {});
    expect(evidence.attributes).toEqual([{ key: "note", value: { stringValue: CLEAN } }]); expect(evidence.capture.redactedValues).toBe(1); validateOtlpEvidence(evidence);
  });
  test("a test report", () => {
    const report = JSON.stringify(parseExternalEvidence(new TextEncoder().encode(`<testsuite tests="1" failures="1"><testcase name="a"><failure>${NESTED}</failure></testcase></testsuite>`), "junit-xml/v1", "unit"));
    expect(report).toContain(MASK); expect(report).not.toContain(SECRET);
  });
  test("a finding", () => {
    const report = JSON.stringify(parseExternalEvidence(new TextEncoder().encode(JSON.stringify({ format: "runphantom-findings/v1", repositoryId: "r", sourceSnapshot: "s", checker: { id: "c", version: "1", rulesSha256: "a".repeat(64), configurationSha256: "b".repeat(64) },
      declaredScope: ["a.ts"], reportedExecution: { status: "completed", files: [{ path: "a.ts", status: "completed" }] }, findings: [{ id: "o1", path: "a.ts", ruleId: "R1", message: NESTED, severity: "warning", startLine: 1, endLine: null }] })), "runphantom-findings-json/v1", "unit"));
    expect(report).toContain(MASK); expect(report).not.toContain(SECRET);
  });
  test("a coding session", () => {
    const hook = { session_id: "11111111-1111-4111-8111-111111111111", hook_event_name: "UserPromptSubmit", transcript_path: "/private/fixture/a.jsonl", cwd: "/private/fixture", prompt: NESTED };
    const result = JSON.stringify(normalizeClaudeHook(JSON.stringify(hook), { sourceKey: "a".repeat(64), captureMode: "full" } as Parameters<typeof normalizeClaudeHook>[1], null));
    expect(result).toContain(MASK); expect(result).not.toContain(SECRET);
  });
  test("what an application reports", () => {
    const { value, redacted } = VerificationBridge.prototype.sanitize.call({} as VerificationBridge, { secrets: new Set() } as never, { text: NESTED });
    expect({ value, redacted }).toEqual({ value: { text: CLEAN }, redacted: true });
  });
  test("a judge is asked nothing about a run with such a value, because the reply may repeat it", async () => {
    const key = process.env.OPENAI_API_KEY; process.env.OPENAI_API_KEY = "synthetic-key";
    try {
      const said = { value: `Saved. The value is ${SECRET}.` }, general = rule();
      const runs: Array<[string, RubricRule, Snapshot, string]> = [
        ["a tool result", rule({ evidence: { toolPath: true, toolResults: true } }), snapshot("run", { tools: [tool("t1", "read_file", 1, {}, NESTED)], output: { ...snapshot().output, ...said } }), "The results of read_file were redacted"],
        ["arguments", rule({ evidence: { toolPath: true } }), snapshot("run", { tools: [tool("t1", "write_file", 1, { content: `secret:\n  password: ${SECRET}` }, "ok")], output: { ...snapshot().output, ...said } }), "The arguments of write_file were redacted"],
        ["the reply", general, snapshot("run", { output: { ...snapshot().output, value: NESTED } }), NOT_SENT],
        ["the reply, with a score", { kind: "rubric", provider: "openai", model: "gpt-4.1-mini", rubric: "Is it right?", threshold: 0.5 }, snapshot("run", { output: { ...snapshot().output, value: NESTED } }), NOT_SENT],
      ];
      for (const [name, check, run, reason] of runs) {
        const { sent, fetch } = provider(() => openai(answers("yes", "yes"))), result = await evaluateRubric(check, run, INPUT, { fetch });
        expect({ name, sent: sent.length, reason: result.reason }).toEqual({ name, sent: 0, reason });
        expect(planCheck(check, { snapshot: run, case: { input: INPUT }, inputMatch: "match" } as unknown as Parameters<typeof planCheck>[1])).toEqual({ gap: reason });
      }
      const { sent, fetch } = provider(() => openai(answers("yes", "yes"))); await evaluateRubric(general, snapshot(), INPUT, { fetch }); expect(sent).toHaveLength(1);
    } finally { if (key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = key; }
  });
});

test("the check for saved text stays as it was, and accepts everything that is cleaned now", () => {
  expect(redactText(`db:\n  password: ${SECRET}`)).toContain(SECRET);
  expect(redactText(`db:\n  host: a\n  password: ${SECRET}`)).not.toContain(SECRET);
  for (const text of [`db:\n  password: ${SECRET}\n`, `secret:\n  password: ${SECRET}\n`, `a: secret= api_key=\n${SECRET}`, `db: "password: ${SECRET}"`, `HOST= DB_PASSWORD=${SECRET} run`]) expect(redactText(redactNestedText(text))).toBe(redactNestedText(text));
});
