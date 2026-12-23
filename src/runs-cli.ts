import { Daemon, Stop } from "./evaluations/cli";
import type { RunComparison } from "./run-comparison-protocol";
import { RUN_STATUS_FILTER_VALUES } from "./run-status";
import type { RunSearchResult } from "./run-search";
import type { RunListRow } from "./stats/runs-list";

const HELP = `runphantom runs: read captured runs in the terminal.

USAGE
    runphantom runs [--failed] [--status S] [--agent NAME] [--model NAME]
        [--since 30m|12h|7d] [--search TEXT] [--limit N] [--json]
    runphantom runs show RUN [--step STEP] [--json]
    runphantom runs compare RUN RUN [--json]

RUN is a run id, the start of one, last or last-failed.
STEP is a step id or the start of one, as show prints it.

    --failed    Runs that failed, and runs that finished with a failed step.
    --search    Text in names, prompts, replies, tool results and errors.
    --json      The same data as JSON, for scripts and coding agents.

A cost that starts with ~ is an estimate from list prices. A dash means that it is not known.
Exit codes: 0 done, 1 not found or daemon not reachable, 64 wrong usage.
`;

const LIMIT = { list: 20, most: 100, steps: 200, failures: 5, payload: 8000, rows: 50 } as const;

class UsageError extends Error {}

interface OutlineStep { id: string; parent_id: string | null; name: string; span_type: string | null; status: string; duration_ms: number; model: string | null }
interface Outline { run: Record<string, unknown>; spans: OutlineStep[]; errors: { span_id: string; name: string; reason: string }[] }
interface Payload { value: unknown; total_chars: number; truncated: boolean }

/** Captured text can hold escape sequences that move the cursor, set the title or reorder what is on screen. */
export function plainText(value: unknown): string {
  return String(value ?? "")
    // eslint-disable-next-line no-control-regex
    .replace(/(?:\u001b\]|\u009d)[^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)?|(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|\u001b[ -/]*[0-~]/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
}

function line(value: unknown, width: number): string {
  const text = [...plainText(value).replace(/\s+/g, " ").trim()];
  return text.length > width ? `${text.slice(0, Math.max(0, width - 1)).join("")}…` : text.join("");
}

export function duration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "-";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)} s`;
  const seconds = Math.round(ms / 1000), minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} min ${seconds % 60} s` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

export function cost(run: Pick<RunListRow, "est_cost_usd" | "cost_source">): string {
  const usd = run.est_cost_usd;
  if (usd === null) return "-";
  const amount = usd === 0 ? "$0" : usd < 0.0001 ? "<$0.0001" : `$${usd.toFixed(usd < 1 ? 4 : 2)}`;
  return `${run.cost_source === "estimated" ? "~" : ""}${amount}`;
}

function tokens(run: RunListRow): string {
  return run.input_tokens === null || run.output_tokens === null ? "-" : (run.input_tokens + run.output_tokens).toLocaleString("en-US");
}

const STATUS: Record<string, string> = { live: "running", quiet: "quiet", complete: "ok", completed_with_errors: "ok, step failed", failed: "failed", cancelled: "cancelled", interrupted: "interrupted", unknown: "unknown" };
const statusText = (run: RunListRow) => STATUS[run.run_status] ?? run.run_status;

function started(at: number): string {
  const date = new Date(at), two = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

function table(rows: string[][], right: ReadonlySet<number>): string[] {
  const widths = rows[0].map((_, column) => Math.max(...rows.map(cells => [...cells[column]].length)));
  return rows.map(cells => cells.map((cell, column) => {
    const space = " ".repeat(widths[column] - [...cell].length);
    return column === cells.length - 1 ? cell : right.has(column) ? space + cell : cell + space;
  }).join("  ").trimEnd());
}

interface Flags { words: string[]; values: Map<string, string>; json: boolean; failed: boolean }

function parse(args: readonly string[], allowed: readonly string[], switches: readonly string[]): Flags {
  const flags: Flags = { words: [], values: new Map(), json: false, failed: false };
  for (let at = 0; at < args.length; at++) {
    const arg = args[at];
    if (!arg.startsWith("--")) { flags.words.push(arg); continue; }
    const [, name, given] = /^--([^=]*)(?:=([\s\S]*))?$/.exec(arg)!;
    if (switches.includes(name) && given === undefined) { if (name === "json") flags.json = true; else flags.failed = true; continue; }
    if (!allowed.includes(name)) throw new UsageError(`unknown flag: ${arg}`);
    const value = given ?? args[++at];
    if (!value) throw new UsageError(`--${name} needs a value`);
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

const FAILED = "failed,completed_with_errors";

async function findRun(daemon: Daemon, reference: string): Promise<RunListRow> {
  if (reference === "last" || reference === "last-failed") {
    const { runs } = await list(daemon, { limit: "1", sort: "started_at", ...(reference === "last-failed" ? { status: FAILED } : {}) });
    if (!runs.length) throw new Stop(reference === "last" ? "No runs have been captured yet." : "No captured run failed.");
    return runs[0];
  }
  const exact = await list(daemon, { ids: reference });
  if (exact.runs.length) return exact.runs[0];
  const matches = (await list(daemon, {})).runs.filter(run => run.id.startsWith(reference));
  if (matches.length === 1) return matches[0];
  if (!matches.length) throw new Stop(`No run starts with ${line(reference, 80)}.`);
  throw new Stop(`${matches.length} runs start with ${line(reference, 80)}: ${matches.slice(0, 4).map(run => line(run.id, 80)).join(", ")}${matches.length > 4 ? ", …" : ""}. Give more of the id.`);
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
  if (flags.words.length) throw new UsageError(`unknown subcommand: runs ${flags.words[0]}`);
  const { values } = flags, limit = Number(values.get("limit") ?? LIMIT.list);
  if (!Number.isInteger(limit) || limit < 1 || limit > LIMIT.most) throw new UsageError(`--limit needs a whole number from 1 to ${LIMIT.most}`);
  if (flags.failed && values.has("status")) throw new UsageError("use --failed or --status, not both");
  const status = flags.failed ? FAILED : values.get("status");
  if (status?.split(",").some(item => item !== "all" && !RUN_STATUS_FILTER_VALUES.includes(item))) throw new UsageError(`--status needs one of ${RUN_STATUS_FILTER_VALUES.join(", ")}`);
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
  if (!runs.length) return `No runs match.${note}\n`;
  const ids = shortIds(runs.map(run => run.id));
  const rows = [["RUN", "STARTED", "STATUS", "AGENT", "TIME", "TOKENS", "COST", "INPUT"],
    ...runs.map((run, at) => [line(ids[at], 40), started(run.started_at), statusText(run), line(run.agent ?? "-", 24), duration(run.duration_ms), tokens(run), cost(run), line(run.input_preview ?? "", 200)])];
  const more = total > runs.length || note ? `\n${runs.length} of ${total} runs.${note}\n` : "";
  return `${table(rows, new Set([4, 5, 6])).map(text => clip(text, width)).join("\n")}\n${more}`;
}

const clip = (text: string, width: number) => { const all = [...text]; return all.length > width ? `${all.slice(0, width - 1).join("")}…` : text; };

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

async function showRun(args: readonly string[], daemon: Daemon, width: number): Promise<string> {
  const flags = parse(args, ["step"], ["json"]);
  if (flags.words.length !== 1) throw new UsageError("runs show needs one run");
  const run = await findRun(daemon, flags.words[0]);
  const outline = await daemon.read<Outline>(`/api/runs/${encodeURIComponent(run.id)}/outline?payload_preview_chars=200`);
  const step = flags.values.get("step");
  if (step !== undefined) return showStep(daemon, run, outline, step, flags.json);
  if (flags.json) return json({ run, steps: outline.spans, errors: outline.errors });
  const out = [`${line(run.agent ?? run.name ?? run.id, 80)}: ${statusText(run)}`,
    `${line(run.id, 200)}, started ${started(run.started_at)}`,
    `Time ${duration(run.duration_ms)}, tokens ${tokens(run)}, cost ${cost(run)}${run.primary_model ? `, model ${line(run.primary_model, 80)}` : ""}`];
  if (run.input_preview) out.push(`Input: ${line(run.input_preview, Math.max(20, width - 7))}`);
  const ids = shortIds(outline.spans.map(span => span.id)), short = new Map(outline.spans.map((span, at) => [span.id, ids[at]]));
  // A parent usually fails because of a step inside it, so the innermost failures come first.
  const parents = new Set<string>(), byId = new Map(outline.spans.map(span => [span.id, span]));
  for (const { span_id } of outline.errors) for (let up = byId.get(span_id)?.parent_id; up && !parents.has(up); up = byId.get(up)?.parent_id) parents.add(up);
  const inner = outline.errors.filter(error => !parents.has(error.span_id));
  if (inner.length) {
    out.push("", inner.length === 1 ? "Failed step" : "Failed steps");
    for (const error of inner.slice(0, LIMIT.failures)) out.push(clip(`  ${line(short.get(error.span_id) ?? error.span_id, 40)}  ${line(error.name, 40)}: ${line(error.reason || "no reason was recorded", 1000)}`, Math.max(width, 80)));
    if (inner.length > LIMIT.failures) out.push(`  and ${inner.length - LIMIT.failures} more`);
  }
  if (outline.spans.length) {
    const tree = stepTree(outline.spans);
    const rows = [["STEP", "STATUS", "TIME", "NAME"], ...tree.slice(0, LIMIT.steps).map(({ step: span, depth }) => {
      const kind = KIND[span.span_type ?? ""];
      return [line(short.get(span.id), 40), span.status === "ERROR" ? "FAILED" : span.status === "OK" ? "ok" : "open", duration(span.duration_ms),
        `${"  ".repeat(Math.min(depth, 20))}${line(span.name, 80)}${kind ? ` (${kind}${kind === "model" && span.model ? ` ${line(span.model, 60)}` : ""})` : ""}`];
    })];
    out.push("", ...table(rows, new Set([2])).map(text => clip(text, width)));
    if (tree.length > LIMIT.steps) out.push(`${LIMIT.steps} of ${tree.length} steps.`);
  }
  const example = inner[0]?.span_id ?? outline.spans[0]?.id;
  if (example) out.push("", `Read a step: runphantom runs show ${line(run.id, 1024)} --step ${line(short.get(example) ?? example, 40)}`);
  return `${out.join("\n")}\n`;
}

async function showStep(daemon: Daemon, run: RunListRow, outline: Outline, reference: string, asJson: boolean): Promise<string> {
  const exact = outline.spans.filter(span => span.id === reference), matches = exact.length ? exact : outline.spans.filter(span => span.id.startsWith(reference));
  if (!matches.length) throw new Stop(`No step of this run starts with ${line(reference, 80)}.`);
  if (matches.length > 1) throw new Stop(`${matches.length} steps start with ${line(reference, 80)}. Give more of the id.`);
  const [step] = matches;
  const read = (target: "input" | "output") => daemon.read<Payload>(`/api/spans/${encodeURIComponent(step.id)}/payload?${new URLSearchParams({ target, run_id: run.id, max_chars: String(LIMIT.payload), format: "text" })}`);
  const [input, output] = [await read("input"), await read("output")];
  const reason = outline.errors.find(error => error.span_id === step.id)?.reason;
  if (asJson) return json({ step, ...(reason === undefined ? {} : { reason }), input, output });
  const section = (title: string, { value, total_chars, truncated }: Payload) => {
    const text = plainText(typeof value === "string" ? value : value === null ? "" : JSON.stringify(value, null, 2));
    return ["", title, text || "Nothing was recorded.", ...(truncated ? [`The first ${LIMIT.payload.toLocaleString("en-US")} of ${total_chars.toLocaleString("en-US")} characters.`] : [])];
  };
  return `${[`${line(step.name, 200)}: ${step.status === "ERROR" ? "failed" : step.status === "OK" ? "ok" : "open"}, ${duration(step.duration_ms)}`, line(step.id, 200),
    ...(step.status === "ERROR" ? [`Reason: ${line(reason || "no reason was recorded", 1000)}`] : []), ...section("INPUT", input), ...section("OUTPUT", output)].join("\n")}\n`;
}

const FIELD: Record<string, string> = { name: "name", span_type: "kind", status: "status", model: "model", provider: "provider", input_payload: "input", output_payload: "output", duration_ms: "time", input_tokens: "input tokens", output_tokens: "output tokens" };

async function compareRuns(args: readonly string[], daemon: Daemon, width: number): Promise<string> {
  const flags = parse(args, [], ["json"]);
  if (flags.words.length !== 2) throw new UsageError("runs compare needs two runs");
  const first = await findRun(daemon, flags.words[0]), second = await findRun(daemon, flags.words[1]);
  if (first.id === second.id) throw new Stop("Both name the same run.");
  const result = await daemon.read<RunComparison>(`/api/runs/compare?${new URLSearchParams({ baseline: first.id, candidate: second.id, limit: String(LIMIT.rows) })}`);
  if (flags.json) return json(result);
  const rows = [["", "FIRST", "SECOND"],
    ["Run", line(first.id, 40), line(second.id, 40)], ["Status", statusText(first), statusText(second)], ["Time", duration(first.duration_ms), duration(second.duration_ms)],
    ["Tokens", tokens(first), tokens(second)], ["Cost", cost(first), cost(second)], ["Steps", String(result.baseline.spanCount), String(result.candidate.spanCount)]];
  const out = [...table(rows, new Set()), ""];
  // Two runs never take exactly the same time, so steps that differ in nothing else are listed at the end.
  const slower: string[] = [];
  for (const row of result.rows) {
    const name = line((row.baseline[0] ?? row.candidate[0])?.name ?? "", 60);
    if (row.state === "removed") out.push(`only in the first   ${name}`);
    else if (row.state === "added") out.push(`only in the second  ${name}`);
    else if (row.state === "ambiguous") out.push(`could not pair      ${name} (${row.baseline.length} steps in the first, ${row.candidate.length} in the second)`);
    else if (row.state === "changed") {
      const changed = row.fields.filter(field => field.state === "changed");
      if (changed.length === 1 && changed[0].name === "duration_ms") { slower.push(`${name} ${duration(changed[0].baseline.value as number)} -> ${duration(changed[0].candidate.value as number)}`); continue; }
      out.push(`changed             ${name}`);
      for (const field of changed) {
        const show = (value: string | number | null) => field.name === "duration_ms" ? duration(value as number) : line(value, 300);
        // Long texts are often equal at the start, so they go below each other.
        const [one, other] = [show(field.baseline.value), show(field.candidate.value)], label = FIELD[field.name] ?? field.name;
        if (one.length + other.length < 60) out.push(`    ${label}: ${one || "empty"} -> ${other || "empty"}`);
        else out.push(clip(`    ${label}, first:  ${one || "empty"}`, width), clip(`    ${label}, second: ${other || "empty"}`, width));
      }
    }
  }
  if (slower.length) out.push(clip(`only the time       ${slower.join(", ")}`, Math.max(width, 200)));
  const { unchanged, unavailable } = result.counts;
  if (unchanged) out.push(`${unchanged} ${unchanged === 1 ? "step is" : "steps are"} the same in both.`);
  if (unavailable) out.push(`${unavailable} ${unavailable === 1 ? "step has" : "steps have"} no known difference, but parts of ${unavailable === 1 ? "it" : "them"} were not recorded.`);
  if (result.nextOffset !== null) out.push(`The first ${result.rows.length} of ${result.totalRows} entries. The app shows all of them.`);
  if (!result.baseline.complete || !result.candidate.complete) out.push("At least one run was not captured in full, so a missing step may still have run.");
  return `${out.join("\n")}\n`;
}

function json(value: unknown): string {
  // JSON escapes the lower control characters but not these, which some terminals obey.
  return `${JSON.stringify(value, null, 2).replace(/[\u007f-\u009f]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`)}\n`;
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
    await write(process.stdout, args[0] === "show" ? await showRun(rest, daemon, width) : args[0] === "compare" ? await compareRuns(rest, daemon, width)
      : await listRuns(args[0] === "list" ? rest : args, daemon, Date.now(), width));
    return 0;
  } catch (error) {
    if (!(error instanceof UsageError) && !(error instanceof Stop)) throw error;
    await write(process.stderr, `${plainText(error.message)}\n${error instanceof UsageError ? "Run `runphantom runs --help` for usage.\n" : ""}`);
    return error instanceof UsageError ? 64 : 1;
  }
}
