/**
 * `runphantom eval prove`: runs the agent again on the input of one failed case and grades every new run with the same checks.
 * It exits with 0 only when Run Phantom graded all of them as passed. The caller cannot declare success.
 */
import { randomUUID } from "node:crypto";
import { isatty } from "node:tty";
import { askInTerminal } from "./ask";
import { COMMAND_LIMITS as C } from "./command-run-protocol";
import { EVALUATION_LIMITS, type JudgeInput } from "./protocol";
import { FIX_CHECK_LIMITS as L, TERMINAL_HINT, type FixCheckPlan, type FixCheckRepeat, type FixCheckSource, type FixCheckView } from "./fix-loop-protocol";
import { startCommand } from "../source-paths";
import { verdict } from "../terminal-style";
import { say } from "./cli";

export const PROVE_HELP = `Usage: runphantom eval prove --experiment ID --case ID|KEY [--runs N] [--allow-side-effects] [--allow-judges [--max-judge-cost-usd X]] [--url URL]
       runphantom eval prove --experiment ID --case ID|KEY [options] -- <command> [arguments]

Runs your agent again on the input of one failed case, from the code on disk, and grades every new run with the same checks.
It never switches your branch. Without a command it uses the agent that this project registered for replay.

With a command after -- it starts that command in this terminal and this folder, once per run, as runphantom eval exec does. Use the
command that made the failed run. The input of the case arrives on standard input. No replay setup is needed.

  --case ID|KEY         The failed case: its ID, or its key in the dataset file.
  --runs N              How many times to run it, 1 to ${L.MAX_RUNS}. Default ${L.DEFAULT_RUNS}, because one good run does not prove a fix.
  --allow-side-effects  Your agent may call paid models and change real data. Without this the command asks, and refuses
                        when nobody can answer.
  --allow-judges        Send the runs to the model judge that the checks name. Needed only when a check uses one.
  --max-judge-cost-usd X
                        The most the model judge may cost, from 0 to 5. Needed when a judge reads more than the answer.
  --stop-after-usd N    Only with a command. Stop before the next run once the captured cost reaches N, or when a cost is unknown.
  --call-timeout S      Only with a command. Time for one run in seconds. Default ${C.DEFAULT_RUN_SECONDS}.
  --trace-wait S        Only with a command. Always wait this long for late steps before grading, 0 to 30 seconds.
  --url URL             Where Run Phantom runs. Default: the running daemon on this computer.

Exit 0 means that every new run passed. It does not change the release gate.
Exit 1 means that it still fails, or fails differently.
Exit 2 means no decision: something could not be checked, or the command could not start.`;

export interface ProveIo {
  out(line: string): void; err(line: string): void;
  /** Null when nobody can answer. */
  ask: ((question: string) => Promise<string>) | null;
  fetch: typeof fetch; signal?: AbortSignal; pollMs?: number;
}
export class Refused extends Error {}
/** What came from a run may hold terminal control characters. */
export const plain = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").slice(0, 600);
const SENT: Readonly<Record<JudgeInput, string>> = { request: "the input", systemPrompt: "your agent's system prompt", messages: "the messages", response: "the response", toolPath: "tool names, arguments and failures", toolResults: "tool results", expectedAnswer: "the expected answer", requirements: "your requirements" };
export const times = (count: number, noun = "time") => count === 1 ? noun === "time" ? "once" : `1 ${noun}` : `${count} ${noun}s`;

const FOR_COMMANDS = ["--stop-after-usd", "--call-timeout", "--trace-wait"] as const;
export interface Options { source: Extract<FixCheckSource, { kind: "experiment" }>; runs: number; sideEffects: boolean; judges: boolean; judgeCostUsd: number | null; url: string; /** The options that only a command has, as they were typed. */ command: Partial<Record<typeof FOR_COMMANDS[number], string>> }
export function parse(args: readonly string[], defaultUrl: string): Options {
  const values = new Map<string, string>(), flags = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const name = args[index];
    if (name === "--allow-side-effects" || name === "--allow-judges") { flags.add(name); continue; }
    if (!["--experiment", "--case", "--runs", "--max-judge-cost-usd", "--url", ...FOR_COMMANDS].includes(name)) throw new Refused(`Unknown argument: ${plain(name)}`);
    const value = args[++index];
    if (!value || value.startsWith("--")) throw new Refused(`${name} needs a value`);
    if (values.has(name)) throw new Refused(`${name} was given twice`);
    values.set(name, value);
  }
  const experimentId = values.get("--experiment"), caseId = values.get("--case"), runs = values.get("--runs") ?? String(L.DEFAULT_RUNS);
  if (!experimentId || !caseId) throw new Refused("Give both --experiment and --case");
  if (!/^\d{1,2}$/.test(runs) || Number(runs) < 1 || Number(runs) > L.MAX_RUNS) throw new Refused(`--runs must be a whole number from 1 to ${L.MAX_RUNS}`);
  const cost = values.get("--max-judge-cost-usd");
  if (cost !== undefined && (!/^\d+(?:\.\d+)?$/.test(cost) || Number(cost) > EVALUATION_LIMITS.MAX_JUDGE_COST_USD)) throw new Refused(`--max-judge-cost-usd must be a number from 0 to ${EVALUATION_LIMITS.MAX_JUDGE_COST_USD}`);
  if (cost !== undefined && !flags.has("--allow-judges")) throw new Refused("--max-judge-cost-usd needs --allow-judges");
  let url: URL;
  try { url = new URL(values.get("--url") ?? defaultUrl); } catch { throw new Refused("--url is not a valid address"); }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw new Refused("--url is not a valid address");
  return { source: { kind: "experiment", experimentId, caseId }, runs: Number(runs), sideEffects: flags.has("--allow-side-effects"), judges: flags.has("--allow-judges"), judgeCostUsd: cost === undefined ? null : Number(cost), url: url.origin,
    command: Object.fromEntries(FOR_COMMANDS.flatMap(name => values.has(name) ? [[name, values.get(name)!]] : [])) };
}

/** Rejects with a message for the person. Never resolves to a passing code after a failure. */
export async function runProve(args: readonly string[], io: ProveIo, defaultUrl: string): Promise<0 | 1 | 2> {
  if (args.includes("--help") || args.includes("-h")) { io.out(PROVE_HELP); return 0; }
  try { return await prove(parse(args, defaultUrl), io); }
  catch (error) { io.err(error instanceof Refused ? error.message : "The check stopped, so nothing is proved."); return 2; }
}

/** What a judge would receive and cost. Returns the most calls it may get, and refuses when nobody allowed them. */
export function agreeToJudges({ judge }: Pick<FixCheckPlan, "judge">, { runs, judges, judgeCostUsd }: Pick<Options, "runs" | "judges" | "judgeCostUsd">, io: Pick<ProveIo, "err">, forCommand = false): number {
  const calls = judge.perRun * runs + judge.original;
  if (calls) io.err(`It also makes up to ${times(calls, "call")} to a model judge.`);
  if (calls) for (const { provider, model, sends } of judge.limit?.targets ?? []) io.err(`${provider === "local" ? "Stays on this computer" : "Sent"}: ${sends.map(item => SENT[item]).join(", ")} ${provider === "local" ? "is read by" : "to"} ${provider === "openai" ? "OpenAI" : provider === "anthropic" ? "Anthropic" : "the local model"}, ${plain(model)}.`);
  if (calls && !judge.limit) io.err(`Sent to it: ${["request", "response", "requirements"].map(item => SENT[item as JudgeInput]).join(", ")}.`);
  if (calls && !judges) throw new Refused("A check uses a model judge. Add --allow-judges to allow its calls.");
  const { limit } = judge;
  if (calls && limit && judgeCostUsd === null) {
    if (limit.perRunUsd === null) throw new Refused("No price is known for the model of this judge, so a limit cannot be enforced. Choose another model in the check.");
    const most = limit.perRunUsd * (runs + (judge.original ? 1 : 0)), highest = EVALUATION_LIMITS.MAX_JUDGE_COST_USD;
    throw new Refused(`This judge reads more than the answer, so it needs a cost limit. These calls can cost up to $${(Math.ceil(most * 10_000) / 10_000).toFixed(4)}. ${most > highest ? `The highest limit is $${highest}, so use fewer runs or a cheaper judge, or add --max-judge-cost-usd ${highest} and accept that some runs may stay undecided.` : "Add --max-judge-cost-usd X."}`);
  }
  if (calls && forCommand && judgeCostUsd === null) throw new Refused("A judge for your own command needs a cost limit. Add --max-judge-cost-usd X.");
  if (calls && forCommand && judgeCostUsd! < (limit?.minimumUsd ?? judge.minimumUsd ?? 0)) throw new Refused(`Grading with the model judge needs a limit of at least $${(Math.ceil((limit?.minimumUsd ?? judge.minimumUsd!) * 10_000) / 10_000).toFixed(4)}.`);
  return calls;
}
async function prove(options: Options, io: ProveIo): Promise<0 | 1 | 2> {
  const { source, runs, sideEffects, judgeCostUsd, url } = options;
  const [typed] = Object.keys(options.command);
  if (typed) throw new Refused(`${typed} needs your command after --, for example: -- bun agent.ts`);
  const call = async <T>(path: string, body?: unknown): Promise<T> => {
    let response: Response;
    try { response = await io.fetch(`${url}/api/evaluations/fix-checks${path}`, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); }
    catch { throw new Refused(`Run Phantom does not answer at ${url}. Start it with: ${startCommand(url)}`); }
    const value = await response.json().catch(() => null) as { error?: unknown } | null;
    if (!response.ok || !value) throw new Refused(plain(typeof value?.error === "string" ? value.error : `Run Phantom answered with status ${response.status}`));
    return value as T;
  };
  const plan = await call<FixCheckPlan>("/plan", { source });
  if (plan.problem) throw new Refused(plain(plan.problem) + (plan.terminal ? `\n\n    ${plan.terminal.command}\n\n${TERMINAL_HINT[plan.terminal.own ? "own" : "other"]}` : ""));
  io.err(`This runs ${plain(plan.agent)} ${times(runs)}. It may call paid models and change real data.`);
  const calls = agreeToJudges(plan, options, io);
  if (!sideEffects) {
    if (!io.ask) throw new Refused("Nothing was run. A person must agree first. When they have, add --allow-side-effects.");
    if (!/^y(?:es)?$/i.test((await io.ask("Continue? [y/N] ")).trim())) throw new Refused("Nothing was run.");
  }

  if (io.signal?.aborted) throw new Refused("Nothing was run.");
  let view = await call<FixCheckView>("", { source, runs, operationKey: randomUUID(), allowSideEffects: true, ...(!calls ? {} : judgeCostUsd === null ? { allowModelJudges: true } : { judgeConsent: { maxCalls: calls, maxCostUsd: judgeCostUsd } }) }), told = 0, cancelled = false;
  const tell = () => { for (; told < view.repeats.length; told++) io.err(repeatLine(view.repeats[told], told, runs, url)); };
  while (view.status === "running") {
    tell();
    if (io.signal?.aborted && !cancelled) { cancelled = true; view = await call<FixCheckView>(`/${view.id}/cancel`, {}); continue; }
    await new Promise<void>(resolve => { const done = () => { clearTimeout(timer); io.signal?.removeEventListener("abort", done); resolve(); }, timer = setTimeout(done, io.pollMs ?? 500); io.signal?.addEventListener("abort", done, { once: true }); });
    view = await call<FixCheckView>(`/${view.id}`);
  }
  tell();
  return conclude(view, runs, io);
}
/** One line for one new run. A failed run names each failed check, because its number alone does not say what to change. */
export function repeatLine({ status, problem, runId, checks }: FixCheckRepeat, index: number, runs: number, url: string, isTTY = process.stderr.isTTY): string {
  const reasons = problem !== null ? [problem] : status === "fail" ? checks.filter(check => check.status === "fail").map(check => check.reason) : [];
  return `Run ${index + 1} of ${runs}: ${status === "pass" ? verdict("passed", isTTY) : status === "fail" ? "failed" : "could not be checked"}${reasons.length ? `. ${plain(reasons.join(" "))}` : ""}${runId ? `  ${url}/runs/${encodeURIComponent(runId)}` : ""}`;
}
/** Says the answer and turns it into an exit code. */
export function conclude(view: FixCheckView, runs: number, io: Pick<ProveIo, "out">): 0 | 1 | 2 {
  const { verdict, headline, counts, notes } = view.result;
  io.out(headline);
  if (view.problem) io.out(plain(view.problem));
  if (view.changedDuring.length) io.out(`Changed while the runs were going: ${plain(view.changedDuring.slice(0, 5).join(", "))}${view.changedDuring.length > 5 ? ` and ${view.changedDuring.length - 5} more` : ""}`);
  for (const note of notes) io.out(plain(note));
  // Each part is checked again here, so that no single wrong field can turn into a pass.
  if (view.status === "completed" && verdict === "fixed" && counts.planned === runs && counts.pass === runs && counts.fail === 0 && counts.unknown === 0) return 0;
  return verdict === "stillFailing" || verdict === "failsDifferently" ? 1 : 2;
}

export async function proveFromTerminal(args: readonly string[], defaultUrl: string): Promise<0 | 1 | 2> {
  const split = args.indexOf("--");
  if (split >= 0) return (await import("./command-prove")).proveWithCommand(args.slice(0, split), args.slice(split + 1), defaultUrl);
  const stop = new AbortController(), interrupt = () => stop.abort();
  const signals: NodeJS.EventEmitter = process;
  signals.once("SIGINT", interrupt).once("SIGTERM", interrupt);
  const ask = isatty(0) && isatty(2) ? (question: string) => askInTerminal(question, { signal: stop.signal }) : null;
  try { return await runProve(args, { out: line => console.log(line), err: say, ask, fetch, signal: stop.signal }, defaultUrl); }
  finally { signals.off("SIGINT", interrupt).off("SIGTERM", interrupt); }
}
