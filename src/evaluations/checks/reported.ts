import type { CheckModule, CheckOutcome, ReportedCheck, ReportedRule, Snapshot } from "../protocol";
import { expectation, fields, isToolName, number } from "../validation-primitives";
import { plural, refuse, shown } from "./parsing";

const MAX_VERSION_CHARACTERS = 64;

function parse(value: Record<string, unknown>): ReportedRule {
  fields(value, ["kind", "name", "minScore", "checkerVersion"], "reported check rule");
  if (!isToolName(value.name)) return refuse("The name of a reported check must be a nonempty, unpadded single line of at most 128 UTF-8 bytes");
  expectation(value.name);
  const rule: ReportedRule = { kind: "reported", name: value.name };
  if (Object.hasOwn(value, "minScore")) {
    rule.minScore = number(value.minScore, "minScore");
    if (rule.minScore > 1) return refuse("minScore must be between 0 and 1");
  }
  if (Object.hasOwn(value, "checkerVersion")) {
    const version = value.checkerVersion;
    if (typeof version !== "string" || !version.trim() || version.length > MAX_VERSION_CHARACTERS) return refuse(`checkerVersion must be text of at most ${MAX_VERSION_CHARACTERS} characters`);
    expectation(version);
    rule.checkerVersion = version;
  }
  return rule;
}

function evaluate(rule: ReportedRule, snapshot: Snapshot): CheckOutcome {
  const { kind: _kind, name: _name, ...options } = rule, expected = { result: "pass", ...options }, name = shown(rule.name);
  const unknown = (reason: string, reports: readonly ReportedCheck[] = []): CheckOutcome =>
    ({ status: "inconclusive", reason, expected, ...(reports.length === 1 ? { actual: seen(reports[0]) } : {}), spanIds: [...new Set(reports.map(item => item.spanId))].slice(0, 5) });
  if (snapshot.origin === "promptRun") return unknown("A prompt run never ran your code, so it has no reported checks.");
  if (!snapshot.complete) return unknown("The trace has no finished end, so later reports may be missing.");
  if (!snapshot.reportedChecks) return unknown("Saved before Run Phantom read checks from your code. Run this case once more.");
  const reports = snapshot.reportedChecks.items.filter(item => item.name === rule.name), [report] = reports;
  if (!snapshot.reportedChecks.complete) return unknown("Some reports from your code were dropped or could not be read, so this one may be incomplete.", reports);
  if (!report) return unknown(`${name} was not reported in this run.`);
  // Reporting again until it passes must not turn a failure into a pass.
  if (reports.length > 1) return unknown(`${name} was reported ${plural(reports.length, "time")}. Report it once in a run.`, reports);
  if (rule.checkerVersion !== undefined && report.version !== rule.checkerVersion) {
    return unknown(report.version === null ? `${name} was reported without a checker version.` : `${name} was reported by another checker version.`, reports);
  }
  const decided = (status: "pass" | "fail", reason: string): CheckOutcome => ({ status, reason, actual: seen(report), expected, spanIds: [report.spanId] });
  if (report.result === "inconclusive") return unknown(`${name} was reported without a clear result.`, reports);
  if (report.result === "fail") return decided("fail", `Your check ${name} reported a failure.`);
  if (rule.minScore === undefined) return decided("pass", `Your check ${name} reported a pass.`);
  if (report.score === null) return unknown(`${name} was reported without a score.`, reports);
  return report.score < rule.minScore ? decided("fail", `Your check ${name} scored below the minimum of ${rule.minScore}.`) : decided("pass", `Your check ${name} reported a pass with a high enough score.`);
}
/** Text from the user's own code belongs here and never in a reason, because reports copy reasons into CI files. */
function seen({ result, score, reason, version }: ReportedCheck) {
  return { result, ...(score === null ? {} : { score }), ...(reason === null ? {} : { reason }), ...(version === null ? {} : { version }) };
}

export const reportedCheck: CheckModule<ReportedRule> = {
  kind: "reported", version: "reported:1", parse, evaluate,
  label: ({ name, minScore, checkerVersion }) => `Reported by your code: ${name}${minScore === undefined ? "" : `, score at least ${minScore}`}${checkerVersion === undefined ? "" : `, version ${checkerVersion}`}`,
  schema: { type: "object", required: ["kind", "name"], additionalProperties: false, properties: {
    kind: { const: "reported" },
    name: { type: "string", minLength: 1, maxLength: 128, description: "The runphantom.check.name of a runphantom.check span event that your code adds to the run. It must be reported exactly once." },
    minScore: { type: "number", minimum: 0, maximum: 1, description: "Fails a lower score. A report without a score is inconclusive." },
    checkerVersion: { type: "string", minLength: 1, maxLength: MAX_VERSION_CHARACTERS, description: "A report from any other version is inconclusive." },
  } },
};
