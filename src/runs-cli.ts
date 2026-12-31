import { Daemon, EVALUATIONS, plural, Stop } from "./evaluations/cli";
import type { ReviewArea, RunReview } from "./evaluations/run-review/types";
import { localDate } from "./local-date";
import type { ComparisonField, RunComparison } from "./run-comparison-protocol";
import { RUN_STATUS_FILTER_VALUES } from "./run-status";
import type { RunSearchResult } from "./run-search";
import { ERROR_KEYS, errorMessage } from "./stats/run-facts";
import type { RunListRow } from "./stats/runs-list";
import { PROGRAM, PROGRAM_IN_PROJECT, programWithPort } from "./source-paths";

const HELP = `runphantom runs: read captured runs in the terminal.

USAGE
    ${PROGRAM} runs [--failed] [--status S] [--agent NAME] [--model NAME]
        [--since 30m|12h|7d] [--search TEXT] [--limit N] [--json]
    ${PROGRAM} runs show RUN [--step STEP] [--json]
    ${PROGRAM} runs review RUN [--json]
    ${PROGRAM} runs compare RUN RUN [--json]

RUN is a run id, the start of one, last or last-failed.
STEP is a step id or the start of one, as show prints it.

    --failed    Runs that failed, stopped before their end, or finished with a failed step.
    --search    Text in names, prompts, replies, tool results and errors.
    --json      The same data as JSON, for scripts and coding agents.

review looks for known problems in a run and says what it could not check. It asks no model.
A problem that it finds does not change the exit code.

A cost that starts with ~ is an estimate from list prices. A + means at least this much, because
some model calls did not report it. A dash means that nothing is known.
Exit codes: 0 done, 1 not found or daemon not reachable, 64 wrong usage.
`;

const LIMIT = { list: 20, most: 100, steps: 200, failures: 5, payload: 8000, rows: 50, entries: 50 } as const;

class UsageError extends Error {}

interface OutlineStep { id: string; parent_id: string | null; name: string; span_type: string | null; status: string; duration_ms: number | null; model: string | null }
interface Outline { spans: OutlineStep[] }
interface Payload { value: unknown; total_chars: number; truncated: boolean }

/** Captured text can hold escape sequences that move the cursor, set the title or reorder what is on screen. */
export function plainText(value: unknown): string {
  return String(value ?? "")
    // Titles and links go with their text, but only if they end on the same line. Otherwise the text after them is evidence.
    // eslint-disable-next-line no-control-regex
    .replace(/(?:\u001b\]|\u009d)[^\u0007\u001b\u009c\r\n]*(?:\u0007|\u001b\\|\u009c)|(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|\u001b[ -/]*[0-~]/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
}

const cells = (text: string) => Bun.stringWidth(text);

/** Cuts to a number of terminal cells. A Chinese character takes two of them. */
function clip(text: string, width: number): string {
  if (cells(text) <= width) return text;
  let used = 0, result = "";
  for (const character of text) { used += cells(character); if (used > width - 1) break; result += character; }
  return `${result}…`;
}

const flat = (value: unknown) => plainText(value).replace(/\s+/g, " ").trim();
const line = (value: unknown, width: number) => clip(flat(value), width);

export function duration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return "-";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)} s`;
  const seconds = Math.round(ms / 1000), minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} min ${seconds % 60} s` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** Two times that would look the same are shown in milliseconds. */
function times(first: number, second: number): [string, string] {
  const pair: [string, string] = [duration(first), duration(second)];
  return pair[0] === pair[1] ? [`${first} ms`, `${second} ms`] : pair;
}

type Priced = Pick<RunListRow, "known_cost_usd" | "known_cost_source" | "cost_unknown_calls">;
/** As in the app, a sum that leaves out calls without a price is a lower bound. */
export function cost({ known_cost_usd: usd, known_cost_source: source, cost_unknown_calls: missing }: Priced): string {
  if (usd === null) return "-";
  const amount = usd === 0 ? "$0" : usd < 0.0001 ? "<$0.0001" : `$${usd.toFixed(usd < 1 ? 4 : 2)}`;
  return `${source === "reported" ? "" : "~"}${amount}${missing ? "+" : ""}`;
}

function tokens(run: RunListRow): string {
  if (run.known_input_tokens === null && run.known_output_tokens === null) return "-";
  return `${((run.known_input_tokens ?? 0) + (run.known_output_tokens ?? 0)).toLocaleString("en-US")}${run.token_unknown_calls ? "+" : ""}`;
}

const STATUS: Record<string, string> = { live: "running", quiet: "quiet", complete: "ok", completed_with_errors: "ok, step failed", failed: "failed", cancelled: "cancelled", interrupted: "interrupted", unknown: "unknown" };
const statusText = (run: RunListRow) => STATUS[run.run_status] ?? run.run_status;

function started(at: number): string {
  const date = new Date(at), two = (value: number) => String(value).padStart(2, "0");
  return `${localDate(at)} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

function table(rows: string[][], right: ReadonlySet<number>): string[] {
  const widths = rows[0].map((_, column) => Math.max(...rows.map(row => cells(row[column]))));
  return rows.map(row => row.map((cell, column) => {
    const space = " ".repeat(widths[column] - cells(cell));
    return column === row.length - 1 ? cell : right.has(column) ? space + cell : cell + space;
  }).join("  ").trimEnd());
}

interface Flags { words: string[]; values: Map<string, string>; json: boolean; failed: boolean }

function parse(args: readonly string[], allowed: readonly string[], switches: readonly string[]): Flags {
  const flags: Flags = { words: [], values: new Map(), json: false, failed: false };
  for (let at = 0; at < args.length; at++) {
    const arg = args[at];
    if (!/^-./.test(arg)) { flags.words.push(arg); continue; }
    const [, name, given] = /^-(?:-([^=]*))?(?:=?([\s\S]*))$/.exec(arg)!.map((part, index) => index === 2 && !arg.includes("=") ? undefined : part) as [string, string, string | undefined];
    if (switches.includes(name) && given === undefined) { if (name === "json") flags.json = true; else flags.failed = true; continue; }
    if (!allowed.includes(name)) throw new UsageError(`unknown flag: ${arg}`);
    const value = given ?? args[++at];
    if (!value || given === undefined && value.startsWith("-")) throw new UsageError(`--${name} needs a value`);
    if (flags.values.has(name)) throw new UsageError(`--${name} was given twice`);
    flags.values.set(name, value);
  }
  return flags;
}

function since(value: string, now: number): number {
  const match = /^(\d{1,5})(m|h|d)$/.exec(value);
  if (!match || Number(match[1]) === 0) throw new UsageError("--since needs a time such as 30m, 12h or 7d");
  return now - Number(match[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as "m" | "h" | "d"];
}

interface Page { runs: RunListRow[]; total: number }
const list = (daemon: Daemon, query: Record<string, string>) => daemon.read<Page>(`/api/runs?${new URLSearchParams({ ...query, envelope: "1" })}`);

const FAILED = "failed,completed_with_errors,interrupted";
const count = (value: number) => value.toLocaleString("en-US");
/** An id has to work when it is copied, so it is never shortened with an ellipsis. */
const idText = (id: string) => plainText(id);
const argument = (id: string) => /^[\w.:/@-]+$/.test(id) ? id : `'${plainText(id).replaceAll("'", "'\\''")}'`;

async function findRun(daemon: Daemon, reference: string): Promise<RunListRow> {
  if (!reference) throw new UsageError("a run cannot be empty");
  if (reference === "last" || reference === "last-failed") {
    const { runs } = await list(daemon, { limit: "1", sort: "started_at", ...(reference === "last-failed" ? { status: FAILED } : {}) });
    if (!runs.length) throw new Stop(reference === "last" ? "No runs have been captured yet." : "No captured run failed.");
    return runs[0];
  }
  const exact = await list(daemon, { ids: reference });
  if (exact.runs.length) return exact.runs[0];
  const all = await list(daemon, {}), matches = all.runs.filter(run => run.id.startsWith(reference));
  if (matches.length === 1) return matches[0];
  if (!matches.length) throw new Stop(all.total > all.runs.length ? `None of the newest ${count(all.runs.length)} runs starts with ${line(reference, 80)}. Give the whole id for an older one.` : `No run starts with ${line(reference, 80)}.`);
  throw new Stop(`${matches.length} runs start with ${line(reference, 80)}: ${matches.slice(0, 4).map(run => idText(run.id)).join(", ")}${matches.length > 4 ? ", …" : ""}. Give more of the id.`);
}

/** The shortest start of each id, at least eight characters, that no other listed id shares. */
function shortIds(ids: readonly string[]): string[] {
  for (let length = 8; ; length += 4) {
    const short = ids.map(id => id.slice(0, length));
    if (new Set(short).size === new Set(ids).size) return short;
  }
}

async function listRuns(args: readonly string[], daemon: Daemon, now: number, width: number): Promise<string> {
  const flags = parse(args, ["status", "agent", "model", "since", "search", "limit"], ["failed", "json"]);
  const [word] = flags.words;
  if (word === "show" || word === "review" || word === "compare") throw new UsageError(`write ${word} directly after runs`);
  if (word !== undefined) throw new UsageError(`unknown subcommand: runs ${word}`);
  const { values } = flags, limit = Number(values.get("limit") ?? LIMIT.list);
  if (!Number.isInteger(limit) || limit < 1 || limit > LIMIT.most) throw new UsageError(`--limit needs a whole number from 1 to ${LIMIT.most}`);
  if (flags.failed && values.has("status")) throw new UsageError("use --failed or --status, not both");
  const status = flags.failed ? FAILED : values.get("status");
  if (status !== undefined && status !== "all" && status.split(",").some(item => !RUN_STATUS_FILTER_VALUES.includes(item))) throw new UsageError(`--status needs all, or some of ${RUN_STATUS_FILTER_VALUES.join(", ")}`);
  const query: Record<string, string> = { limit: String(limit), sort: "started_at", ...(status ? { status } : {}) };
  for (const name of ["agent", "model"]) if (values.has(name)) query[name] = values.get(name)!;
  if (values.has("since")) query.since = String(since(values.get("since")!, now));
  let page: Page, searched: number | null = null;
  if (values.has("search")) {
    // Search looks at the newest matches only, and the other filters then apply to those.
    const found = await daemon.read<RunSearchResult>(`/api/runs/search?${new URLSearchParams({ q: values.get("search")!, limit: String(LIMIT.most) })}`);
    if (found.nextCursor) searched = found.runs.length;
    const ids = new URLSearchParams({ ...query, envelope: "1" });
    for (const { id } of found.runs) ids.append("ids", id);
    page = found.runs.length ? await daemon.read<Page>(`/api/runs?${ids}`) : { runs: [], total: 0 };
  } else page = await list(daemon, query);
  const { runs, total } = page;
  if (flags.json) return json({ runs, total, ...(searched === null ? {} : { searched_first: searched }) });
  const note = searched === null ? "" : ` Only the best ${searched} matches of the search were looked at.`;
  if (!runs.length && !values.size && !flags.failed) return `No runs yet. Connect an agent with \`${programWithPort(PROGRAM_IN_PROJECT)} connect\`, then run it.\n`;
  if (!runs.length) return `No runs match.${note}\n`;
  const ids = shortIds(runs.map(run => run.id));
  const rows = [["RUN", "STARTED", "STATUS", "AGENT", "TIME", "TOKENS", "COST", "INPUT"],
    ...runs.map((run, at) => [idText(ids[at]), started(run.started_at), statusText(run), line(run.agent ?? "-", 24), duration(run.duration_ms), tokens(run), cost(run), line(run.input_preview ?? "", 200)])];
  const more = total > runs.length || note ? `\n${runs.length} of ${total} runs.${note}\n` : "";
  return `${table(rows, new Set([4, 5, 6])).map(text => clip(text, width)).join("\n")}\n${more}`;
}

const KIND: Record<string, string> = { LLM_GENERATION: "model", TOOL_CALL: "tool", AGENT_ROOT: "agent", RETRIEVAL: "retrieval", EMBEDDING: "embedding" };

/** Steps below their parents. A step whose parent was not captured, or that is its own ancestor, starts at the left. */
export function stepTree<T extends { id: string; parent_id: string | null }>(steps: readonly T[]): { step: T; depth: number }[] {
  const known = new Set(steps.map(step => step.id)), children = new Map<string, T[]>(), result: { step: T; depth: number }[] = [], seen = new Set<string>();
  for (const step of steps) if (step.parent_id && known.has(step.parent_id)) children.set(step.parent_id, [...children.get(step.parent_id) ?? [], step]);
  const visit = (first: T) => {
    const waiting = [{ step: first, depth: 0 }];
    while (waiting.length) {
      const next = waiting.pop()!;
      if (seen.has(next.step.id)) continue;
      seen.add(next.step.id); result.push(next);
      for (const child of [...children.get(next.step.id) ?? []].reverse()) waiting.push({ step: child, depth: next.depth + 1 });
    }
  };
  for (const step of steps) if (!step.parent_id || !known.has(step.parent_id)) visit(step);
  for (const step of steps) if (!seen.has(step.id)) visit(step);
  return result;
}

const payload = (daemon: Daemon, run: RunListRow, id: string, target: "input" | "output") =>
  daemon.read<Payload>(`/api/spans/${encodeURIComponent(id)}/payload?${new URLSearchParams({ target, run_id: run.id, max_chars: String(LIMIT.payload), format: "text" })}`);

/** The text of a tool result that is a list of blocks, as MCP servers return it. */
function resultText(value: unknown): string {
  try {
    const { content } = JSON.parse(String(value)) as { content?: unknown };
    return Array.isArray(content) ? content.map(block => (block as { text?: unknown } | null)?.text).filter(text => typeof text === "string").join("\n") : "";
  } catch { return ""; }
}

/** The recorded reason, whole if the step reported one, or else what Home says. */
async function reason(daemon: Daemon, run: RunListRow, id: string): Promise<string> {
  const step = await daemon.read<{ attributes: string | null }>(`/api/spans/${encodeURIComponent(id)}?${new URLSearchParams({ run_id: run.id })}`);
  let attributes: Record<string, unknown> | null = null;
  try { attributes = JSON.parse(step.attributes ?? "null") as Record<string, unknown> | null; } catch { /* Without readable attributes the output may still say why. */ }
  const reported = ERROR_KEYS.map(key => attributes?.[key]).find(value => typeof value === "string" && value.trim());
  if (reported !== undefined) return flat(reported);
  // Many tools say why only in their output. Half of a long JSON output cannot be read, and then the output itself has to be.
  const output = await payload(daemon, run, id, "output"), why = errorMessage({ attributes: step.attributes, output_payload: typeof output.value === "string" ? output.value : null });
  const said = flat(why) || flat(resultText(output.value));
  return said || (output.total_chars > 0 ? `the output starts with ${line(typeof output.value === "string" ? output.value : JSON.stringify(output.value), 200)}` : "no reason was recorded");
}

/** Failed steps without a failed step inside them. A parent usually fails because of what is inside it. */
export function innermostFailures(steps: readonly OutlineStep[]): OutlineStep[] {
  const byId = new Map(steps.map(step => [step.id, step])), around = new Set<string>(), failed = steps.filter(step => step.status === "ERROR");
  for (const step of failed) for (let up = step.parent_id; up && up !== step.id && !around.has(up); up = byId.get(up)?.parent_id ?? null) around.add(up);
  const inner = failed.filter(step => !around.has(step.id));
  return inner.length ? inner : failed;
}

const stepStatus = (step: OutlineStep) => step.status === "ERROR" ? "failed" : step.status === "OK" ? "ok" : "open";

async function showRun(args: readonly string[], daemon: Daemon, width: number): Promise<string> {
  const flags = parse(args, ["step"], ["json"]);
  if (flags.words.length !== 1) throw new UsageError("runs show needs one run");
  const run = await findRun(daemon, flags.words[0]);
  const outline = await daemon.read<Outline>(`/api/runs/${encodeURIComponent(run.id)}/outline?payload_preview_chars=200`);
  const wanted = flags.values.get("step");
  if (wanted !== undefined) return showStep(daemon, run, outline, wanted, flags.json);
  const failures = innermostFailures(outline.spans), reasons: string[] = [];
  // The last failure stays in view: retries fail early and recover, and a run that broke off did so at its end.
  const shown = failures.length > LIMIT.failures ? [...failures.slice(0, LIMIT.failures - 1), failures[failures.length - 1]] : failures;
  for (const step of flags.json ? failures : shown) reasons.push(await reason(daemon, run, step.id));
  if (flags.json) return json({ run, steps: outline.spans, failed_steps: failures.map((step, at) => ({ id: step.id, name: step.name, reason: reasons[at] })) });
  const out = [`${line(run.agent ?? run.name ?? run.id, 80)}: ${statusText(run)}`,
    `${idText(run.id)}, started ${started(run.started_at)}`,
    `Time ${duration(run.duration_ms)}, tokens ${tokens(run)}, cost ${cost(run)}${run.primary_model ? `, model ${line(run.primary_model, 80)}` : ""}`];
  if (run.input_preview) out.push(`Input: ${line(run.input_preview, Math.max(20, width - 7))}`);
  const ids = shortIds(outline.spans.map(step => step.id)), short = new Map(outline.spans.map((step, at) => [step.id, ids[at]]));
  if (shown.length) {
    out.push("", failures.length === 1 ? "Failed step" : `Failed steps: ${count(failures.length)}`);
    shown.forEach((step, at) => {
      if (at === shown.length - 1 && failures.length > shown.length) out.push(`  ... ${count(failures.length - shown.length)} more, and last`);
      out.push(clip(`  ${idText(short.get(step.id)!)}  ${line(step.name, 40)}: ${reasons[at]}`, Math.max(width, 200)));
    });
  }
  if (outline.spans.length) {
    const tree = stepTree(outline.spans);
    const rows = [["STEP", "STATUS", "TIME", "NAME"], ...tree.slice(0, LIMIT.steps).map(({ step, depth }) => {
      const kind = KIND[step.span_type ?? ""], status = stepStatus(step);
      return [idText(short.get(step.id)!), status === "failed" ? "FAILED" : status, duration(step.duration_ms),
        `${"  ".repeat(Math.min(depth, 20))}${line(step.name, 80)}${kind ? ` (${kind}${kind === "model" && step.model ? ` ${line(step.model, 60)}` : ""})` : ""}`];
    })];
    out.push("", ...table(rows, new Set([2])).map(text => clip(text, width)));
    if (tree.length > LIMIT.steps) out.push(`${LIMIT.steps} of ${count(tree.length)} steps.`);
    out.push("", `Read a step: ${programWithPort()} runs show ${argument(run.id)} --step ${argument(short.get((shown[0] ?? outline.spans[0]).id)!)}`);
  }
  return `${out.join("\n")}\n`;
}

const AREA: Record<ReviewArea, string> = { ending: "How the run ended", tools: "Tool calls", repeats: "Repeated calls", reply: "The reply", claims: "Reply compared with results", instructions: "Instructions" };

async function reviewRun(args: readonly string[], daemon: Daemon): Promise<string> {
  const flags = parse(args, [], ["json"]);
  if (flags.words.length !== 1) throw new UsageError("runs review needs one run");
  const run = await findRun(daemon, flags.words[0]), review = await daemon.read<RunReview>(`${EVALUATIONS}/run-reviews/${encodeURIComponent(run.id)}`);
  if (flags.json) return json({ run, review });
  const link = `Open it: ${daemon.origin}/runs/${encodeURIComponent(run.id)}?review=open`;
  const out = [`${line(run.agent ?? run.name ?? run.id, 80)}: ${statusText(run) === "ok" ? "ended without an error" : statusText(run)}`, `${idText(run.id)}, started ${started(run.started_at)}, ${duration(Date.now() - run.started_at)} ago`, ...(run.input_preview ? [`Input: ${line(run.input_preview, 200)}`] : [])];
  if (!review.finished) return `${[...out, "", "This run is still working, so it was not reviewed yet.", link].join("\n")}\n`;
  const problems = review.findings.filter(finding => finding.level === "problem"), gaps = review.areas.filter(area => area.state === "notChecked");
  out.push("", `Reviewed without a model: ${problems.length ? plural(problems.length, "problem") : "no known problem"}, ${review.areas.length - gaps.length} of ${plural(review.areas.length, "area")} checked.`);
  for (const { title, detail, said, found } of problems) out.push("", `Problem: ${plainText(title)}`, `  ${plainText(detail)}`, ...(said ? [`  Said: ${plainText(said)}`] : []), ...(found ? [`  Found: ${plainText(found)}`] : []));
  for (const { area, text } of gaps) out.push("", `Not checked: ${AREA[area]}`, `  ${plainText(text)}`);
  return `${[...out, "", link].join("\n")}\n`;
}

async function showStep(daemon: Daemon, run: RunListRow, outline: Outline, reference: string, asJson: boolean): Promise<string> {
  const exact = outline.spans.filter(step => step.id === reference), matches = exact.length ? exact : outline.spans.filter(step => step.id.startsWith(reference));
  if (!matches.length) throw new Stop(`No step of this run starts with ${line(reference, 80)}.`);
  if (matches.length > 1) throw new Stop(`${matches.length} steps start with ${line(reference, 80)}. Give more of the id.`);
  const [step] = matches;
  const [input, output] = [await payload(daemon, run, step.id, "input"), await payload(daemon, run, step.id, "output")], why = step.status === "ERROR" ? await reason(daemon, run, step.id) : null;
  if (asJson) return json({ step, ...(why === null ? {} : { reason: why }), input, output });
  const section = (title: string, { value, total_chars, truncated }: Payload) => {
    const text = plainText(typeof value === "string" ? value : value === null ? "" : JSON.stringify(value, null, 2));
    return ["", title, text || "Nothing was recorded.", ...(truncated ? [`The first ${count(LIMIT.payload)} of ${count(total_chars)} characters.`] : [])];
  };
  return `${[`${line(step.name, 200)}: ${stepStatus(step)}, ${duration(step.duration_ms)}`, idText(step.id), ...(why === null ? [] : [`Reason: ${clip(why, 2000)}`]), ...section("INPUT", input), ...section("OUTPUT", output)].join("\n")}\n`;
}

const FIELD: Record<string, string> = { name: "name", span_type: "kind", status: "status", model: "model", provider: "provider", input_payload: "input", output_payload: "output", duration_ms: "time", input_tokens: "input tokens", output_tokens: "output tokens" };

/** Both values from shortly before the first difference, because long texts often start the same. */
export function difference(first: ComparisonField["baseline"], second: ComparisonField["baseline"]): [string, string] | string {
  const [one, other] = [flat(first.value), flat(second.value)], cut = first.previewTruncated || second.previewTruncated;
  if (one === other) return cut ? "differs after the part that is compared here; read both steps" : "differs only in spaces or characters that are not shown";
  const a = [...one], b = [...other];
  let same = 0;
  while (same < a.length && same < b.length && a[same] === b[same]) same++;
  const from = same > 40 ? same - 20 : 0;
  const part = (text: string[], more: boolean) => `${from ? "…" : ""}${text.slice(from).join("")}${more ? "…" : ""}` || "empty";
  return [part(a, first.previewTruncated), part(b, second.previewTruncated)];
}

/** A field that neither run recorded, such as the model of a tool, hides nothing. */
const hidden = ({ state, baseline, candidate }: ComparisonField) => state === "unavailable" && !(baseline.unavailable === "missing" && candidate.unavailable === "missing");

async function compareRuns(args: readonly string[], daemon: Daemon, width: number): Promise<string> {
  const flags = parse(args, [], ["json"]);
  if (flags.words.length !== 2) throw new UsageError("runs compare needs two runs");
  const first = await findRun(daemon, flags.words[0]), second = await findRun(daemon, flags.words[1]);
  if (first.id === second.id) throw new Stop("Both name the same run.");
  const pages: RunComparison[] = [];
  for (let offset: number | null = 0; offset !== null;) {
    const page: RunComparison = await daemon.read(`/api/runs/compare?${new URLSearchParams({ baseline: first.id, candidate: second.id, limit: String(LIMIT.rows), offset: String(offset) })}`);
    pages.push(page);
    offset = page.nextOffset;
  }
  const { baseline, candidate } = pages[0], rows = pages.flatMap(page => page.rows);
  if (flags.json) return json({ ...pages[0], rows, nextOffset: null });
  const out = [...table([["", "FIRST", "SECOND"], ["Run", idText(first.id), idText(second.id)], ["Status", statusText(first), statusText(second)], ["Time", duration(first.duration_ms), duration(second.duration_ms)],
    ["Tokens", tokens(first), tokens(second)], ["Cost", cost(first), cost(second)], ["Steps", String(baseline.spanCount), String(candidate.spanCount)]], new Set()), ""];
  // Two runs never take exactly the same time, so steps that differ in nothing else are listed at the end.
  const entries: string[][] = [], timed: string[] = [], moved: string[] = [];
  let same = 0, unclear = 0;
  for (const row of rows) {
    const name = line((row.baseline[0] ?? row.candidate[0])?.name ?? "", 60);
    if (row.state === "removed") { entries.push([`only in the first   ${name}`]); continue; }
    if (row.state === "added") { entries.push([`only in the second  ${name}`]); continue; }
    if (row.state === "ambiguous") { entries.push([`could not pair      ${name} (${row.baseline.length} steps in the first, ${row.candidate.length} in the second)`]); continue; }
    if (row.reordered) moved.push(name);
    const changed = row.fields.filter(field => field.state === "changed"), partly = row.fields.some(hidden);
    if (!changed.length) { if (partly) unclear++; else same++; continue; }
    if (changed.length === 1 && changed[0].name === "duration_ms" && !partly) { timed.push(`${name} ${times(changed[0].baseline.value as number, changed[0].candidate.value as number).join(" -> ")}`); continue; }
    const entry = [`changed             ${name}`];
    for (const field of changed) {
      const label = FIELD[field.name] ?? field.name;
      const pair = field.name === "duration_ms" ? times(field.baseline.value as number, field.candidate.value as number) : difference(field.baseline, field.candidate);
      if (typeof pair === "string") entry.push(`    ${label}: ${pair}`);
      else if (cells(pair[0]) + cells(pair[1]) < 60) entry.push(`    ${label}: ${pair[0]} -> ${pair[1]}`);
      else entry.push(clip(`    ${label}, first:  ${pair[0]}`, width), clip(`    ${label}, second: ${pair[1]}`, width));
    }
    if (partly) entry.push(`    not recorded in full: ${row.fields.filter(hidden).map(field => FIELD[field.name] ?? field.name).join(", ")}`);
    entries.push(entry);
  }
  out.push(...entries.slice(0, LIMIT.entries).flat());
  if (entries.length > LIMIT.entries) out.push(`${LIMIT.entries} of ${count(entries.length)} differences. The app and --json show all of them.`);
  const names = (list: string[]) => `${list.slice(0, 20).join(", ")}${list.length > 20 ? ` and ${count(list.length - 20)} more` : ""}`;
  if (moved.length) out.push(`in another order    ${names(moved)}`);
  if (timed.length) out.push(`only the time       ${names(timed)}`);
  if (same) out.push(`${count(same)} ${same === 1 ? "step is" : "steps are"} the same in both.`);
  if (unclear) out.push(`${count(unclear)} ${unclear === 1 ? "step has" : "steps have"} no known difference, but parts of ${unclear === 1 ? "it were" : "them were"} not recorded.`);
  if (!baseline.complete || !candidate.complete) out.push("At least one run was not captured in full, so a missing step may still have run.");
  return `${out.join("\n")}\n`;
}

function json(value: unknown): string {
  // JSON escapes the lower control characters but not these, which some terminals obey or which reorder the line.
  return `${JSON.stringify(value, null, 2).replace(/[\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`)}\n`;
}

/** Waits until the text has left, because the caller ends the process. A reader such as `head` may stop early. */
function write(stream: NodeJS.WriteStream, text: string): Promise<void> {
  return new Promise(resolve => {
    stream.once("error", () => resolve());
    stream.write(text, () => resolve());
  });
}

export async function cmdRuns(args: readonly string[], url: string): Promise<number> {
  const width = Math.max(60, process.stdout.isTTY ? process.stdout.columns || 100 : 200);
  if (args.some(arg => arg === "-h" || arg === "--help") || args[0] === "help") { await write(process.stdout, HELP); return 0; }
  try {
    const daemon = new Daemon(url), rest = args.slice(1);
    await daemon.connect();
    await write(process.stdout, args[0] === "show" ? await showRun(rest, daemon, width) : args[0] === "review" ? await reviewRun(rest, daemon) : args[0] === "compare" ? await compareRuns(rest, daemon, width)
      : await listRuns(args[0] === "list" ? rest : args, daemon, Date.now(), width));
    return 0;
  } catch (error) {
    if (!(error instanceof UsageError) && !(error instanceof Stop)) throw error;
    await write(process.stderr, `${plainText(error.message)}\n${error instanceof UsageError ? `Run \`${PROGRAM} runs --help\` for usage.\n` : ""}`);
    return error instanceof UsageError ? 64 : 1;
  }
}
