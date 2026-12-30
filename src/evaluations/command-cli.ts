import { existsSync, fstatSync, statSync } from "node:fs";
import path from "node:path";
import { isatty } from "node:tty";
import { askInTerminal } from "./ask";
import { MAX_PASSES } from "./batch-fold";
import { compareCode } from "./code-change";
import { recordCodeVersion, rewrittenFiles, type RecordedCode } from "./code-version";
import { commandEnvironment, shellEnvironment } from "./command-environment";
import { CommandProcess, findProgram, type Exit } from "./command-process";
import { COMMAND_LIMITS as C, type CommandEnd, type CommandSession, type CommandSessionRequest } from "./command-run-protocol";
import { requireBaseline } from "./baseline-file-disk";
import { apply, approvedHere, assertNewReport, Daemon, decide, differs, EVALUATIONS, findBaseline, number, parseFlags, plural, printDifference, readFileCases, say, sayJudges, sayWhichBaseline, Stop, stop, stopLate, type Flags, type Kind, type ReportFormat } from "./cli";
import { decimalSum } from "./decimal";
import { EXECUTION_LIMITS as L } from "./execution-protocol";
import { tightenGate } from "./gate";
import type { CodeChangeView } from "./fix-loop-protocol";
import { EVALUATION_LIMITS, type DatasetCase, type DatasetRevision, type Experiment, type GatePolicy, type JudgeConsent, type SyncResult } from "./protocol";
import { isMustPass } from "./tag-results";
import { EvaluationError } from "./validation-primitives";

const HELP = `runphantom eval exec: run each case of a dataset file with your own command and decide the release gate.

USAGE
    runphantom eval exec <file> [options] -- <command> [arguments]

    runphantom eval exec support.json -- bun agent.ts
    runphantom eval exec support.json --stop-after-usd 1 -- python agent.py

YOUR COMMAND
    Starts once per case, in this terminal and this directory, without a shell.
    The input of the case arrives on standard input, and must be recorded as the input of the trace.
    Its trace must be sent before it exits. These variables tell any OpenTelemetry SDK where and as what:
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT   The address of Run Phantom.
        OTEL_RESOURCE_ATTRIBUTES             Names this run, so that its trace is found.
        RUNPHANTOM_RUN_ID                    The same name, for an agent without an SDK. Set it as runphantom.event.id.
    Whatever it leaves running in the background is stopped after each run.

OPTIONS
    --allow-side-effects   Start without asking. Needed in CI, where nobody can answer.
    --stop-after-usd N     Stop before the next run once the captured cost reaches N, or when a cost is unknown.
                           The run in progress can go over the limit.
    --case KEY             Run only this case. Can be repeated. The result then never decides a release.
    --runs N               Run each case 1 to ${MAX_PASSES} times.
    --needs N              How many of those runs must pass. All of them by default. A must-pass case always needs all.
    --call-timeout S       Time for one run, ${C.MIN_RUN_SECONDS} to ${C.MAX_RUN_SECONDS} seconds. ${C.DEFAULT_RUN_SECONDS} by default.
    --trace-wait S         Always wait this long for late steps before grading, 0 to 30 seconds. Without it, up to 10
                           seconds for a missing trace, and no longer once every trace looks finished.
    --keep-going           Go on when the first run cannot be checked. Otherwise the rest is not started.
    --apply                Save the file as a new revision when the saved dataset differs from it.
    --allow-judges, --max-judge-calls N, --max-judge-cost-usd X
                           Allow checks that use a model judge. They have their own limit.
    --baseline             file for the baseline file beside the dataset file, which works on every machine,
                           approved for the one approved on this machine, or the ID of an earlier experiment.
    --min-pass-rate R      From 0 to 1. If the file has a gate, flags can only make it stricter.
    --must-pass TAG        Cases with this tag must pass in every run. Can be repeated.
    --format, --output     Write a json, junit or markdown report. Without --output it goes to standard output, and everything
                           else, with whatever your command prints, goes to standard error.
    --url URL              The address of the local daemon.

EXIT CODES
    0  The gate passed.
    1  Blocked: a case failed, got worse or could not be checked, also when the command itself ended without an error.
    2  No decision: wrong arguments, no daemon, no consent, stopped, a limit reached, or only some cases were run.`;

const KINDS: Record<string, Kind> = { "--url": "text", "--apply": "switch", "--allow-side-effects": "switch", "--stop-after-usd": "text", "--case": "list", "--runs": "text", "--needs": "text", "--call-timeout": "text", "--trace-wait": "text", "--keep-going": "switch",
  "--allow-judges": "switch", "--max-judge-calls": "text", "--max-judge-cost-usd": "text", "--baseline": "text", "--min-pass-rate": "text", "--must-pass": "list", "--format": "text", "--output": "text" };
export interface Plan {
  /** Every run has to count, so nothing more starts once one cannot. */
  proof?: true;
  runs: number; needs: number; timeoutMs: number; traceWaitMs: number; traceWaitFull: boolean; stopAfterUsd: number | undefined; keys: string[] | undefined; keepGoing: boolean;
  judges: JudgeConsent | undefined; baseline: string | undefined; gate: Partial<GatePolicy>; format: ReportFormat; output: string | undefined;
}
function parsePlan(flags: Flags): Plan {
  const { text, on, lists } = flags, runs = number(flags, "--runs", 1, MAX_PASSES, true) ?? 1, traceWait = number(flags, "--trace-wait", 0, L.MAX_TRACE_WAIT_MS / 1000) ?? L.DEFAULT_TRACE_WAIT_MS / 1000;
  if (text.has("--needs") && runs === 1) stop("--needs has a meaning only with --runs above 1.");
  const stopAfterUsd = number(flags, "--stop-after-usd", 0, C.MAX_STOP_USD);
  if (stopAfterUsd === 0) stop("--stop-after-usd must be above 0.");
  const maxCalls = number(flags, "--max-judge-calls", 1, EVALUATION_LIMITS.MAX_JUDGE_CALLS, true), maxCostUsd = number(flags, "--max-judge-cost-usd", 0, EVALUATION_LIMITS.MAX_JUDGE_COST_USD);
  if (on.has("--allow-judges") !== (maxCalls !== undefined && maxCostUsd !== undefined) || (maxCalls === undefined) !== (maxCostUsd === undefined)) stop("Judges need all three: --allow-judges, --max-judge-calls and --max-judge-cost-usd.");
  const format = text.get("--format") ?? (text.has("--output") ? "json" : "text");
  if (format !== "json" && format !== "junit" && format !== "markdown" && (format !== "text" || text.has("--format"))) return stop("--format must be json, junit or markdown.");
  const minPassRate = number(flags, "--min-pass-rate", 0, 1), mustPassTags = lists.get("--must-pass");
  return { runs, needs: number(flags, "--needs", 1, runs, true) ?? runs, timeoutMs: Math.round((number(flags, "--call-timeout", C.MIN_RUN_SECONDS, C.MAX_RUN_SECONDS) ?? C.DEFAULT_RUN_SECONDS) * 1000), traceWaitMs: Math.round(traceWait * 1000), traceWaitFull: traceWait > 0 && text.has("--trace-wait"),
    stopAfterUsd, keys: lists.get("--case"), keepGoing: on.has("--keep-going"), judges: maxCalls !== undefined && maxCostUsd !== undefined ? { maxCalls, maxCostUsd } : undefined, baseline: text.get("--baseline"),
    gate: { ...(minPassRate === undefined ? {} : { minPassRate }), ...(mustPassTags ? { mustPassTags } : {}) }, format, output: text.get("--output") };
}

/** Can be copied into a shell, which then passes on the same words. */
export const showCommand = (words: readonly string[], platform: NodeJS.Platform = process.platform) => words.map(word => /^[\p{L}\p{N}_@%+=:,./\\-]+$/u.test(word) && (platform === "win32" || !word.includes("\\")) ? word
  : platform === "win32" ? `"${word.replaceAll('"', '\\"')}"` : `'${word.replaceAll("'", "'\\''")}'`).join(" ");
const SCRIPT = /^[^=]+\.(?:[cm]?[jt]sx?|py|rb|go|rs|php|sh|jar|exe)$/i;
/** For the names of saved results. Any other word can hold a key or a customer's name, so only the program and its script are kept. */
export function commandLabel(words: readonly string[], isFile: (word: string) => boolean = word => existsSync(word)): string {
  const base = (word: string) => path.basename(word.replaceAll("\\", "/")), start = words.findIndex((word, index) => !word.includes("=") && !(index === 0 ? base(word) === "env" : word.startsWith("-")));
  const named = words.slice(Math.max(start, 0)), script = named.slice(1).find(word => SCRIPT.test(word) && isFile(word));
  return [...[base(named[0]), ...(script ? [base(script)] : [])].join(" ").replace(/\p{Cc}/gu, " ")].slice(0, C.MAX_LABEL).join("").trim() || "command";
}
export function showUsd(value: number): string {
  const cents = value.toFixed(2);
  return `${Number(cents) === value ? cents : value >= 0.01 ? Number(value.toFixed(4)) : Number(value.toPrecision(2))} USD`;
}
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** What Ctrl+C has to end, from the first keypress to the last. */
export class Interrupt {
  readonly #abort = new AbortController();
  #command: CommandProcess | null = null;
  get signal(): AbortSignal { return this.#abort.signal; }
  readonly #stop = () => {
    const again = this.signal.aborted;
    this.#abort.abort();
    if (this.#command) {
      if (again) { this.#command.kill(); return; }
      say("\nStopping your command. Press Ctrl+C again to end it at once.");
      void this.#command.stop();
    } else if (again) process.exit(2);
    else say("\nStopping. Press Ctrl+C again to end at once.");
  };
  /** Ctrl+\\ is what people press when nothing else helps. The command is in another session and would not notice it. */
  readonly #quit = () => { this.#command?.kill(); process.exit(2); };
  readonly #last = () => { this.#command?.kill(); };
  constructor() {
    const events: NodeJS.EventEmitter = process;
    // A handler that stays also catches the second Ctrl+C. Without one this process would end first and leave the command running.
    for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) events.on(name, this.#stop);
    if (process.platform !== "win32") events.on("SIGQUIT", this.#quit);
    events.on("exit", this.#last);
  }
  close(): void {
    const events: NodeJS.EventEmitter = process;
    for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) events.off(name, this.#stop);
    events.off("SIGQUIT", this.#quit).off("exit", this.#last);
  }
  interrupt(): void { this.#stop(); }
  throwIfStopped(): void { if (this.signal.aborted) throw new Stop("Stopped."); }
  async hold<T>(command: CommandProcess, work: () => Promise<T>): Promise<T> {
    this.#command = command;
    try { return await work(); } finally { this.#command = null; }
  }
  async pause(ms: number): Promise<void> {
    this.throwIfStopped();
    await new Promise<void>(resolve => { const done = () => { clearTimeout(timer); this.signal.removeEventListener("abort", done); resolve(); }, timer = setTimeout(done, ms); this.signal.addEventListener("abort", done, { once: true }); });
    this.throwIfStopped();
  }
}

export async function consent(allowed: boolean, runs: number, interrupt: Interrupt): Promise<void> {
  if (allowed) return;
  if (!isatty(0) || !isatty(2)) stop("Nothing was started. Add --allow-side-effects to accept this.");
  const answer = await askInTerminal(`\nStart ${plural(runs, "run")}? [y/N] `, { signal: interrupt.signal, onInterrupt: () => interrupt.interrupt() });
  if (!/^y(?:es)?$/i.test(answer.trim())) stop("Nothing was started.");
}

const SESSIONS = `${EVALUATIONS}/command-runs`, POLL_MS = 250, CANCEL_MS = 2_000;
interface Outcome { session: CommandSession; early: string | null }
const SHOWN_FILES = 5;
const listed = (files: readonly string[]) => `${files.slice(0, SHOWN_FILES).join(", ")}${files.length > SHOWN_FILES ? ` and ${files.length - SHOWN_FILES} more` : ""}`;

/**
 * The person may send what is printed here to a file in the repository. It grows with every line and is not part of the
 * code. The names start at the top of the repository, which is this folder or one above it.
 */
function isOwnOutput(folder: string, name: string): boolean {
  const above = path.dirname(folder), file = path.join(folder, name);
  if (above !== folder && isOwnOutput(above, name)) return true;
  try {
    const { dev, ino } = statSync(file, { bigint: true });
    return [1, 2].some(descriptor => { const own = fstatSync(descriptor, { bigint: true }); return own.isFile() && own.dev === dev && own.ino === ino; });
  } catch { return false; }
}

/** Drives one session: every pass over the cases, one run after another, and the grading of each pass. */
export class Runner {
  #done = 0;
  readonly #costs: number[] = [];
  /** Null outside a repository. */
  #code: Extract<RecordedCode, { problem: null }> | null = null;
  constructor(private readonly daemon: Daemon, private readonly plan: Plan, private readonly start: { program: string; args: string[]; cwd: string; env: Record<string, string | undefined> }, private readonly cases: DatasetCase[], private readonly interrupt: Interrupt) {}

  get #total(): number { return this.cases.length * this.plan.runs; }
  /** Settles once the session has what is asked for, and reports that this command is still here. */
  async #until(session: CommandSession, ready: (session: CommandSession) => boolean): Promise<CommandSession> {
    for (let current = session; ; current = await this.daemon.read<CommandSession>(`${SESSIONS}/${session.id}`)) {
      if (current.status === "cancelled") stop(current.problem ?? "Run Phantom stopped this command run.");
      if (ready(current)) return current;
      await this.interrupt.pause(POLL_MS);
    }
  }

  async run(request: CommandSessionRequest): Promise<Outcome> {
    const code = await recordCodeVersion(this.start.cwd, { signal: this.interrupt.signal }).catch(() => { throw new Stop("Stopped before the first run."); });
    if (code.version) { this.#code = code; say(`Code: commit ${code.version.commit.slice(0, 7)}${code.version.dirty ? " with uncommitted changes" : ""}.${code.version.complete ? "" : " Submodules, nested repositories and files beyond the first 10,000 are not covered, so an edit there is not noticed."}`); }
    else say(`The code version is not recorded. ${code.problem}`);
    let session = await this.daemon.read<CommandSession>(SESSIONS, { ...request, ...(code.version ? { codeVersion: code.version } : {}) }), early: string | null = null;
    const base = `${SESSIONS}/${session.id}`;
    try {
      for (let pass = 1; pass <= this.plan.runs && early === null; pass++) {
        for (const item of this.cases) {
          this.interrupt.throwIfStopped();
          early = await this.#one(base, item, pass);
          if (early !== null) break;
        }
        say(`Waiting for traces and checking ${this.plan.runs > 1 ? `run ${pass} of ${this.plan.runs} of each case` : "the results"}.`);
        session = await this.#until(await this.daemon.read<CommandSession>(`${base}/grade`, early === null ? {} : { stop: true }), current => current.experimentIds.length === pass);
        this.#explain(session, pass);
        if (this.plan.proof && early === null && pass < this.plan.runs) {
          const [result] = (await this.daemon.read<Experiment>(`${EVALUATIONS}/experiments/${encodeURIComponent(session.experimentIds[pass - 1])}`)).results, open = result?.status === "inconclusive" ? result.checks.find(check => check.status === "inconclusive") : undefined;
          if (open) { early = `Run ${pass} could not be checked. ${open.reason} ${plural(this.plan.runs - pass, "run")} did not start.`; session = await this.daemon.read<CommandSession>(`${base}/cancel`, {}); }
        }
      }
      return { session, early };
    } catch (cause) {
      // The daemon also ends an abandoned session by itself, so a lost connection changes nothing. Its answer says what was saved.
      const last = await this.daemon.find<CommandSession>(`${base}/cancel`, {}, AbortSignal.timeout(CANCEL_MS)).catch(() => null);
      if (cause instanceof Stop && this.interrupt.signal.aborted) {
        const saved = last?.experimentIds.length ?? 0, kept = !last ? "Run Phantom did not answer, so it is not known whether a result was saved." : !saved ? "No result was saved."
          : saved === this.plan.runs ? "The result had already been saved, and you can open it in the app." : `${saved} of ${this.plan.runs} runs of each case stayed saved, which is not enough for a decision.`;
        stop(`Stopped after ${this.#done} of ${plural(this.#total, "run")}. ${kept} What your command already did cannot be undone.`);
      }
      throw cause;
    }
  }

  /** One start of the command. Returns why nothing more may start, or null. */
  async #one(base: string, item: DatasetCase, pass: number): Promise<string | null> {
    const { daemon, plan, interrupt } = this, { runId, input } = await daemon.read<{ runId: string; input: string }>(`${base}/runs`, { caseId: item.id }), began = performance.now();
    interrupt.throwIfStopped();
    const command = new CommandProcess({ program: this.start.program, args: this.start.args, cwd: this.start.cwd, env: commandEnvironment(this.start.env, { origin: daemon.origin, runId }), input });
    let timedOut = false, took = "";
    // After a pause of this process, the end of the command may be waiting to be noticed. It comes first.
    const limit = setTimeout(() => { setImmediate(() => { if (!took) { timedOut = true; void command.stop(); } }); }, plan.timeoutMs);
    // Only shows that this command is alive. A daemon that has gone away is noticed right after the run.
    const alive = setInterval(() => { void daemon.find(base).catch(() => null); }, C.KEEP_ALIVE_MS);
    // Whatever is left in the background is waited for separately and is no reason to say that the command took too long.
    void command.ended.then(() => { clearTimeout(limit); took = seconds(performance.now() - began); });
    const exit = await interrupt.hold(command, () => command.exited).finally(() => { clearTimeout(limit); clearInterval(alive); });
    interrupt.throwIfStopped();
    if (!exit.started) return stop(`Your command could not be started: ${exit.reason}.`);
    this.#done++;
    const changed = await this.#codeChange();
    interrupt.throwIfStopped();
    const end: CommandEnd = { outcome: timedOut ? "timedOut" : "exited", exitCode: exit.exitCode, signal: exit.signal, ...(this.#code && changed === null ? { sameCode: true } : {}) }, left = this.#total - this.#done;
    let session = await daemon.read<CommandSession>(`${base}/runs/${runId}/end`, end), cost = "";
    const first = this.#done === 1 && left > 0 && !plan.keepGoing, look = first || plan.stopAfterUsd !== undefined || !!plan.proof && left > 0, advice = plan.proof ? "" : " Fix this first, or add --keep-going.";
    let early: string | null = null;
    if (look) {
      session = await this.#until(await daemon.read<CommandSession>(`${base}/runs/${runId}/look`, {}), current => !!current.runs.find(run => run.id === runId)?.trace);
      const trace = session.runs.find(run => run.id === runId)!.trace!;
      if (plan.stopAfterUsd !== undefined) {
        if (trace.costUsd !== null) this.#costs.push(trace.costUsd);
        // Added as decimals. In binary, ten times 0.1 stays below 1.
        const spent = decimalSum(this.#costs);
        cost = trace.costUsd === null ? ", cost unknown" : `, ${showUsd(trace.costUsd)}, ${showUsd(spent)} so far`;
        if (left && trace.costUsd === null) early = `The cost of the last run is unknown, so the limit cannot be kept. ${trace.reason ?? "Its trace does not show what every model call cost."}`;
        else if (left && spent >= plan.stopAfterUsd) early = `The captured cost of ${showUsd(spent)} reached the limit of ${plan.stopAfterUsd} USD.`;
      }
      // The other runs would only cost time and money, because the same thing is wrong with all of them.
      const which = first ? "The first run" : "This run";
      if ((first || plan.proof && left) && !trace.usable) early = `${which} left nothing to check. ${trace.reason}${advice}`;
      else if ((first || plan.proof && left) && !trace.inputMatches) early = `${which} could not be checked. ${WRONG_INPUT}${advice}`;
    }
    say(`${String(this.#done).padStart(String(this.#total).length)} of ${this.#total}  ${item.name}${plan.runs > 1 ? `, run ${pass}` : ""}: ${how(exit, timedOut, plan.timeoutMs)} after ${took}${cost}`);
    if (exit.leftovers) say("        Stopped processes that this run had left in the background.");
    // Without other runs to stop, the result of this one already says that it could not be checked.
    if (changed !== null) { if (left) early = changed; else say(changed); }
    return early === null ? null : `${early} ${plural(left, "run")} did not start.`;
  }
  /** Compares with the code before the first run. An edit that was taken back in between counts as well. */
  async #codeChange(): Promise<string | null> {
    const before = this.#code;
    if (!before) return null;
    const now = await recordCodeVersion(this.start.cwd, { signal: this.interrupt.signal }).catch(() => null);
    if (!now?.version) return `Your code could not be read again after this run, so nobody can say that it stayed the same. ${now?.problem ?? ""}`.trim();
    const { files, unclear } = compareCode(before.version, now.version);
    const changed = [...new Set([...files.map(file => file.path), ...unclear, ...rewrittenFiles(before, now)])].filter(file => !isOwnOutput(this.start.cwd, file));
    return changed.length ? `Files changed while your command ran: ${listed(changed)}. The runs did not all use the same code. A file that your agent or a log writes belongs in .gitignore.` : null;
  }

  /** Names every run that proves nothing, because the command itself may have looked fine. */
  #explain({ runs }: CommandSession, pass: number): void {
    const names = new Map(this.cases.map(item => [item.id, item.name])), useless = runs.filter(run => run.pass === pass && run.trace && !(run.trace.usable && run.trace.inputMatches));
    if (!useless.length) return;
    say(`${plural(useless.length, "run")} could not be checked:`);
    for (const run of useless) say(`  ${names.get(run.caseId)}: ${run.trace?.reason ?? WRONG_INPUT}`);
  }
}
const WRONG_INPUT = "Its trace must record exactly the text from standard input as its input.";
const how = ({ exitCode, signal }: Extract<Exit, { started: true }>, timedOut: boolean, limitMs: number) =>
  timedOut ? `stopped at the limit of ${limitMs / 1000} s` : signal ? `ended by ${signal}` : exitCode === 0 ? "ended" : `ended with exit code ${exitCode}`;

const OTHER_BASELINE = "give the ID of an earlier experiment";

/** What is different in the code explains a changed result better than anything else that is known here. */
async function printCodeChange(daemon: Daemon, baseline: string | undefined, candidate: string): Promise<void> {
  const change = baseline && await daemon.find<CodeChangeView>(`${EVALUATIONS}/code-changes?${new URLSearchParams({ baseline, candidate })}`).catch(() => null);
  if (!change) return;
  if (change.status === "same") say("No files changed since the baseline.");
  else if (change.status === "changed") say(`${change.complete ? "" : "At least "}${plural(change.count, "file")} changed since the baseline: ${listed(change.files.map(file => file.path))}.`);
  else if (change.status === "unclear") say("Some files are not covered, so it is not known whether the code changed since the baseline.");
  else if (change.status === "mixed") say("The runs of one side used different code, so there is no single list of changes since the baseline.");
  else say("What changed in the code since the baseline is not known, because the version of one side was not recorded.");
}

async function exec(flags: Flags, words: string[], defaultUrl: string, interrupt: Interrupt): Promise<number> {
  const plan = parsePlan(flags), daemon = new Daemon(flags.text.get("--url") ?? defaultUrl), cwd = process.cwd(), env = shellEnvironment(cwd);
  if (/^\w+=/.test(words[0])) stop("Set variables before runphantom, or start your command with env, such as: -- env NAME=value bun agent.ts");
  daemon.interrupt = interrupt.signal;
  if (plan.output) await assertNewReport(plan.output);
  const found = findProgram(words[0], cwd, env);
  if ("problem" in found) return stop(found.problem);
  const dataset = await readFileCases(flags.file), wantedKeys = plan.keys && new Set(plan.keys);
  // A looser flag must be found before anything starts.
  const policy = tightenGate(dataset.gate ?? null, plan.gate), unused = policy.mustPassTags.filter(tag => !dataset.cases.some(item => isMustPass(item.tags ?? [], [tag]))), unknown = [...wantedKeys ?? []].filter(key => !dataset.cases.some(item => item.key === key));
  if (unused.length) stop(`No case in this file has the must-pass tag ${unused.map(tag => JSON.stringify(tag)).join(" or ")}, so the gate could never pass.`);
  if (unknown.length) stop(`This file has no case with the key ${unknown.join(" or ")}.`);
  const chosen = wantedKeys ? dataset.cases.filter(item => wantedKeys.has(item.key)) : dataset.cases, silent = chosen.filter(item => item.input === undefined);
  const rubrics = chosen.reduce((sum, item) => sum + item.rules.filter(rule => rule.kind === "rubric").length, 0), runs = (chosen.length - silent.length) * plan.runs;
  if (rubrics && !plan.judges) stop(`${plural(rubrics, "check")} in this file ${rubrics === 1 ? "uses" : "use"} a model judge. Add --allow-judges, --max-judge-calls and --max-judge-cost-usd to allow it.`);
  if (!runs) stop("None of these cases has an input, so there is nothing to send to your command.");
  const file = plan.baseline === "file" ? await requireBaseline(flags.file, dataset) : null;
  await daemon.connect();
  const preview = await daemon.read<SyncResult>(`${EVALUATIONS}/datasets/sync`, { dataset });
  printDifference(preview);
  if (preview.datasetId !== null && differs(preview) && !flags.on.has("--apply")) stop("The saved dataset differs from the file. Add --apply to save the file as a new revision, or update the file.");

  // A baseline that does not exist must be found before anything is saved or started.
  if (plan.baseline && !file) {
    if (plan.baseline !== "approved" && !await daemon.find(`${EVALUATIONS}/experiments/${encodeURIComponent(plan.baseline)}`)) stop("The baseline experiment does not exist on this machine.");
    if (plan.baseline === "approved" && preview.datasetId === null) stop(`This dataset is new, so it has no approved baseline yet. Leave out --baseline the first time.`);
    if (plan.baseline === "approved" && !await approvedHere(daemon, preview.datasetId!)) stop(`This machine has no approved baseline for this dataset. Approve one in the app, use --baseline file, or ${OTHER_BASELINE}.`);
  }

  say(); say(`${dataset.name}: ${plural(chosen.length, "case")}${wantedKeys ? ` of ${dataset.cases.length}` : ""}, ${plural(runs, "run")} of your command`);
  say(); say(`    ${showCommand(words)}`);
  say(); say(`  In ${cwd}, one after another, each with the case input on standard input.`);
  say("  This may call paid models and change real data.");
  if (plan.runs > 1) say(`  Each case runs ${plan.runs} times, so its side effects can happen ${plan.runs} times. ${plan.needs} of ${plan.runs} must pass.`);
  say(plan.stopAfterUsd === undefined ? "  There is no cost limit. --stop-after-usd N stops before the next run once the captured cost reaches N."
    : `  Stops before the next run once the captured cost reaches ${plan.stopAfterUsd} USD, or when a cost is unknown. The run in progress can go over.`);
  if (rubrics && plan.judges) sayJudges(chosen, plan.judges);
  if (silent.length) say(`  ${plural(silent.length, "case has", "cases have")} no input and cannot be run: ${silent.map(item => item.name).join(", ")}.`);
  if (wantedKeys && chosen.length < dataset.cases.length) say("  Only some cases run, so the result cannot decide a release.");
  await consent(flags.on.has("--allow-side-effects"), runs, interrupt);
  interrupt.throwIfStopped();

  const datasetId = (differs(preview) ? await apply(daemon, dataset, preview) : preview).datasetId!;
  const revision = await daemon.read<DatasetRevision>(`${EVALUATIONS}/datasets/${encodeURIComponent(datasetId)}`);
  if (preview.fromVersion !== null && !differs(preview) && revision.version !== preview.fromVersion) stop("The dataset changed while this command ran. Run it again.");
  const baseline = file ?? (plan.baseline && await findBaseline(daemon, plan.baseline, revision, OTHER_BASELINE)), cases = wantedKeys ? revision.cases.filter(item => item.key !== undefined && wantedKeys.has(item.key)) : revision.cases;
  say();
  const runner = new Runner(daemon, plan, { program: found.path, args: words.slice(1), cwd, env }, cases.filter(item => item.input !== null), interrupt);
  const { session, early } = await runner.run({ datasetId, version: revision.version, datasetHash: revision.hash, label: commandLabel(words), runsPerCase: plan.runs, minPassing: plan.needs, traceWaitMs: plan.traceWaitMs, ...(plan.traceWaitFull ? { traceWaitFull: true as const } : {}),
    ...(wantedKeys ? { caseIds: cases.map(item => item.id) } : {}), ...(rubrics && plan.judges ? { judgeConsent: plan.judges } : {}) });
  say();
  const code = await decide(daemon, { experimentIds: session.experimentIds, baseline, policy, format: plan.format, output: plan.output, compared: () => sayWhichBaseline(daemon, flags.file, datasetId, plan.baseline, file), confirm: async () => {
    const { lateCases } = await daemon.read<CommandSession>(`${SESSIONS}/${session.id}`);
    if (lateCases.length) stopLate(lateCases, plan);
  } });
  // The file does not say which code it was approved for. Git does.
  if (typeof baseline === "string" && baseline) await printCodeChange(daemon, baseline === "approved" ? (await approvedHere(daemon, datasetId))?.experimentId : baseline, session.experimentIds[0]);
  if (early !== null) say(`Stopped early. ${early}`);
  say(`Open the result: ${daemon.origin}/evaluations/experiments/${session.experimentIds.at(-1)}`);
  interrupt.throwIfStopped();
  // Runs that never started prove nothing, whatever the finished ones say.
  return early === null ? code : 2;
}

export async function cmdExec(args: string[], defaultUrl: string): Promise<number> {
  const split = args.indexOf("--"), own = split < 0 ? args : args.slice(0, split), words = split < 0 ? [] : args.slice(split + 1);
  if (own.some(item => item === "--help" || item === "-h")) { console.log(HELP); return 0; }
  const interrupt = new Interrupt();
  try {
    if (!words[0]) stop("Put your command after --, for example: runphantom eval exec support.json -- bun agent.ts");
    return await exec(parseFlags(own, KINDS, "runphantom eval exec --help"), words, defaultUrl, interrupt);
  } catch (cause) {
    say(cause instanceof Stop || cause instanceof EvaluationError ? cause.message : "The command stopped after an internal error.");
    return 2;
  } finally { interrupt.close(); }
}
