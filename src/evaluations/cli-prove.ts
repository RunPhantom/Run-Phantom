/**
 * `runphantom eval prove`: runs the agent again on the input of one failed case and grades every new run with the same checks.
 * It exits with 0 only when Run Phantom graded all of them as passed. The caller cannot declare success.
 */
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { EVALUATION_LIMITS, type JudgeInput } from "./protocol";
import { FIX_CHECK_LIMITS as L, type FixCheckPlan, type FixCheckSource, type FixCheckView } from "./fix-loop-protocol";

export const PROVE_HELP = `Usage: runphantom eval prove --experiment ID --case ID [--runs N] [--allow-side-effects] [--allow-judges [--max-judge-cost-usd X]] [--url URL]

Runs your agent again on the input of one failed case, from the code on disk, and grades every new run with the same checks.
It uses the agent that this project registered for replay. It never switches your branch.

  --runs N              How many times to run it, 1 to ${L.MAX_RUNS}. Default ${L.DEFAULT_RUNS}, because one good run does not prove a fix.
  --allow-side-effects  Your agent may call paid models and change real data. Without this the command asks, and refuses
                        when nobody can answer.
  --allow-judges        Send the runs to the model judge that the checks name. Needed only when a check uses one.
  --max-judge-cost-usd X
                        The most the model judge may cost, from 0 to 5. Needed when a judge reads more than the answer.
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
class Refused extends Error {}
/** What came from a run may hold terminal control characters. */
const plain = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").slice(0, 600);
const SENT: Readonly<Record<JudgeInput, string>> = { request: "the input", systemPrompt: "your agent's system prompt", messages: "the messages", response: "the response", toolPath: "tool names, arguments and failures", toolResults: "tool results", expectedAnswer: "the expected answer", requirements: "your requirements" };
const times = (count: number, noun = "time") => count === 1 ? noun === "time" ? "once" : `1 ${noun}` : `${count} ${noun}s`;

interface Options { source: FixCheckSource; runs: number; sideEffects: boolean; judges: boolean; judgeCostUsd: number | null; url: string }
function parse(args: readonly string[], defaultUrl: string): Options {
  const values = new Map<string, string>(), flags = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const name = args[index];
    if (name === "--allow-side-effects" || name === "--allow-judges") { flags.add(name); continue; }
    if (!["--experiment", "--case", "--runs", "--max-judge-cost-usd", "--url"].includes(name)) throw new Refused(`Unknown argument: ${plain(name)}`);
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
  return { source: { kind: "experiment", experimentId, caseId }, runs: Number(runs), sideEffects: flags.has("--allow-side-effects"), judges: flags.has("--allow-judges"), judgeCostUsd: cost === undefined ? null : Number(cost), url: url.origin };
}

/** Rejects with a message for the person. Never resolves to a passing code after a failure. */
export async function runProve(args: readonly string[], io: ProveIo, defaultUrl: string): Promise<0 | 1 | 2> {
  if (args.includes("--help") || args.includes("-h")) { io.out(PROVE_HELP); return 0; }
  try { return await prove(parse(args, defaultUrl), io); }
  catch (error) { io.err(error instanceof Refused ? error.message : "The check stopped, so nothing is proved."); return 2; }
}

async function prove({ source, runs, sideEffects, judges, judgeCostUsd, url }: Options, io: ProveIo): Promise<0 | 1 | 2> {
  const call = async <T>(path: string, body?: unknown): Promise<T> => {
    let response: Response;
    try { response = await io.fetch(`${url}/api/evaluations/fix-checks${path}`, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); }
    catch { throw new Refused(`Run Phantom does not answer at ${url}. Start it with: runphantom start`); }
    const value = await response.json().catch(() => null) as { error?: unknown } | null;
    if (!response.ok || !value) throw new Refused(plain(typeof value?.error === "string" ? value.error : `Run Phantom answered with status ${response.status}`));
    return value as T;
  };
  const plan = await call<FixCheckPlan>("/plan", { source });
  if (plan.problem) throw new Refused(plain(plan.problem));
  const calls = plan.judge.perRun * runs + plan.judge.original;
  io.err(`This runs ${plain(plan.agent)} ${times(runs)}. It may call paid models and change real data.`);
  if (calls) io.err(`It also makes up to ${times(calls, "call")} to a model judge.`);
  if (calls) for (const { provider, model, sends } of plan.judge.limit?.targets ?? []) io.err(`${provider === "local" ? "Stays on this computer" : "Sent"}: ${sends.map(item => SENT[item]).join(", ")} ${provider === "local" ? "is read by" : "to"} ${provider === "openai" ? "OpenAI" : provider === "anthropic" ? "Anthropic" : "the local model"}, ${plain(model)}.`);
  if (calls && !plan.judge.limit) io.err(`Sent to it: ${["request", "response", "requirements"].map(item => SENT[item as JudgeInput]).join(", ")}.`);
  if (calls && !judges) throw new Refused("A check uses a model judge. Add --allow-judges to allow its calls.");
  const { limit } = plan.judge;
  if (calls && limit && judgeCostUsd === null) {
    if (limit.perRunUsd === null) throw new Refused("No price is known for the model of this judge, so a limit cannot be enforced. Choose another model in the check.");
    const most = limit.perRunUsd * (runs + (plan.judge.original ? 1 : 0)), highest = EVALUATION_LIMITS.MAX_JUDGE_COST_USD;
    throw new Refused(`This judge reads more than the answer, so it needs a cost limit. These calls can cost up to $${(Math.ceil(most * 10_000) / 10_000).toFixed(4)}. ${most > highest ? `The highest limit is $${highest}, so use fewer runs or a cheaper judge, or add --max-judge-cost-usd ${highest} and accept that some runs may stay undecided.` : "Add --max-judge-cost-usd X."}`);
  }
  if (!sideEffects) {
    if (!io.ask) throw new Refused("Nothing was run. A person must agree first. When they have, add --allow-side-effects.");
    if (!/^y(?:es)?$/i.test((await io.ask("Continue? [y/N] ")).trim())) throw new Refused("Nothing was run.");
  }

  if (io.signal?.aborted) throw new Refused("Nothing was run.");
  let view = await call<FixCheckView>("", { source, runs, operationKey: randomUUID(), allowSideEffects: true, ...(!calls ? {} : judgeCostUsd === null ? { allowModelJudges: true } : { judgeConsent: { maxCalls: calls, maxCostUsd: judgeCostUsd } }) }), told = 0, cancelled = false;
  const tell = () => { for (; told < view.repeats.length; told++) { const { status, problem, runId } = view.repeats[told]; io.err(`Run ${told + 1} of ${runs}: ${status === "pass" ? "passed" : status === "fail" ? "failed" : "could not be checked"}${problem ? `. ${plain(problem)}` : ""}${runId ? `  ${url}/runs/${encodeURIComponent(runId)}` : ""}`); } };
  while (view.status === "running") {
    tell();
    if (io.signal?.aborted && !cancelled) { cancelled = true; view = await call<FixCheckView>(`/${view.id}/cancel`, {}); continue; }
    await new Promise<void>(resolve => { const done = () => { clearTimeout(timer); io.signal?.removeEventListener("abort", done); resolve(); }, timer = setTimeout(done, io.pollMs ?? 500); io.signal?.addEventListener("abort", done, { once: true }); });
    view = await call<FixCheckView>(`/${view.id}`);
  }
  tell();
  const { verdict, headline, counts, notes } = view.result;
  io.out(headline);
  if (view.problem) io.out(plain(view.problem));
  if (view.changedDuring.length) io.out(`Changed while the runs were going: ${plain(view.changedDuring.join(", "))}`);
  for (const note of notes) io.out(plain(note));
  // Each part is checked again here, so that no single wrong field can turn into a pass.
  if (view.status === "completed" && verdict === "fixed" && counts.planned === runs && counts.pass === runs && counts.fail === 0 && counts.unknown === 0) return 0;
  return verdict === "stillFailing" || verdict === "failsDifferently" ? 1 : 2;
}

export async function proveFromTerminal(args: readonly string[], defaultUrl: string): Promise<0 | 1 | 2> {
  const stop = new AbortController(), interrupt = () => stop.abort();
  const signals: NodeJS.EventEmitter = process;
  signals.once("SIGINT", interrupt).once("SIGTERM", interrupt);
  const ask = process.stdin.isTTY && process.stderr.isTTY ? async (question: string) => {
    const reader = createInterface({ input: process.stdin, output: process.stderr });
    try { return await reader.question(question, { signal: stop.signal }); } catch { return ""; } finally { reader.close(); }
  } : null;
  try { return await runProve(args, { out: line => console.log(line), err: line => console.error(line), ask, fetch, signal: stop.signal }, defaultUrl); }
  finally { signals.off("SIGINT", interrupt).off("SIGTERM", interrupt); }
}
