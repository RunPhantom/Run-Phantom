import { Daemon, EVALUATIONS, number, plural, say, Stop, stop, type Flags } from "./cli";
import { agreeToJudges, conclude, parse, plain, PROVE_HELP, Refused, repeatLine } from "./cli-prove";
import { commandLabel, consent, Interrupt, Runner, showCommand, showUsd } from "./command-cli";
import { shellEnvironment } from "./command-environment";
import { findProgram } from "./command-process";
import { COMMAND_LIMITS as C } from "./command-run-protocol";
import { EXECUTION_LIMITS as L } from "./execution-protocol";
import { noResultOf, resultOf, YOUR_COMMAND, type CommandFixCheckRequest, type FixCheckPlan, type FixCheckView } from "./fix-loop-protocol";
import type { Experiment } from "./protocol";
import { EvaluationError } from "./validation-primitives";

/**
 * `runphantom eval prove … -- command`: proves a fix with the command that a person starts their agent with, so no replay setup is
 * needed. It asks and limits as `eval exec` does, and the daemon decides from the traces as it does for a registered agent.
 */
export async function proveWithCommand(args: readonly string[], words: string[], defaultUrl: string): Promise<0 | 1 | 2> {
  if (args.includes("--help") || args.includes("-h")) { console.log(PROVE_HELP); return 0; }
  const interrupt = new Interrupt();
  try { return await prove(args, words, defaultUrl, interrupt); }
  catch (cause) {
    say(cause instanceof Stop || cause instanceof Refused || cause instanceof EvaluationError ? cause.message : "The check stopped, so nothing is proved.");
    return 2;
  } finally { interrupt.close(); }
}

async function prove(args: readonly string[], words: string[], defaultUrl: string, interrupt: Interrupt): Promise<0 | 1 | 2> {
  if (!words[0]) stop("Put your command after --, for example: -- bun agent.ts");
  if (words.includes(YOUR_COMMAND)) stop(`Replace ${YOUR_COMMAND} with the command that starts your agent, for example: -- bun agent.ts`);
  if (/^\w+=/.test(words[0])) stop("Set variables before runphantom, or start your command with env, such as: -- env NAME=value bun agent.ts");
  const options = parse(args, defaultUrl), { runs } = options, limits: Flags = { file: "", text: new Map(Object.entries(options.command)), on: new Set(), lists: new Map() };
  const stopAfterUsd = number(limits, "--stop-after-usd", 0, C.MAX_STOP_USD), timeout = number(limits, "--call-timeout", C.MIN_RUN_SECONDS, C.MAX_RUN_SECONDS) ?? C.DEFAULT_RUN_SECONDS, wait = number(limits, "--trace-wait", 0, L.MAX_TRACE_WAIT_MS / 1000);
  if (stopAfterUsd === 0) stop("--stop-after-usd must be above 0.");
  const daemon = new Daemon(options.url), cwd = process.cwd(), env = shellEnvironment(cwd), found = findProgram(words[0], cwd, env);
  daemon.interrupt = interrupt.signal;
  if ("problem" in found) return stop(found.problem);
  await daemon.connect();
  const { experimentId, caseId: named } = options.source, failed = await daemon.find<Experiment>(`${EVALUATIONS}/experiments/${encodeURIComponent(experimentId)}`) ?? stop("This experiment was not found on this machine.");
  const saved = resultOf(failed.results, named);
  if (!saved && failed.status === "completed") stop(plain(noResultOf(named)));
  const source = { ...options.source, caseId: saved?.caseId ?? named }, item = saved?.case;
  const plan = await daemon.find<FixCheckPlan>(`${EVALUATIONS}/fix-checks/plan`, { source }) ?? stop("This experiment or its case was not found on this machine.");
  if (!plan.terminal) return stop(plain(plan.terminalProblem ?? plan.problem ?? "This case cannot be run again."));
  if (!item || item.input === null) return stop("This case has no input to give to your command.");

  say(`${plain(item.name)}: ${plural(runs, "run")} of your command`);
  say(); say(`    ${showCommand(words)}`);
  say(); say(`  In ${cwd}, one after another, each with the case input on standard input.`);
  say(`  This may call paid models and change real data.${runs > 1 ? ` Its side effects can happen ${runs} times.` : ""}`);
  say(stopAfterUsd === undefined ? "  There is no cost limit. --stop-after-usd N stops before the next run once the captured cost reaches N."
    : `  Stops before the next run once the captured cost reaches ${showUsd(stopAfterUsd)}, or when a cost is unknown. The run in progress can go over.`);
  const maxCalls = agreeToJudges(plan, options, { err: line => { say(`  ${line}`); } }, true);
  await consent(options.sideEffects, runs, interrupt);
  interrupt.throwIfStopped();
  say();

  const traceWaitMs = Math.round(wait === undefined ? L.DEFAULT_TRACE_WAIT_MS : wait * 1000), traceWaitFull = wait !== undefined;
  const runner = new Runner(daemon, { proof: true, runs, needs: runs, timeoutMs: Math.round(timeout * 1000), traceWaitMs, traceWaitFull, stopAfterUsd, keys: undefined, keepGoing: false, judges: undefined, baseline: undefined, gate: {}, format: "text", output: undefined },
    { program: found.path, args: words.slice(1), cwd, env }, [item], interrupt);
  // The revision that failed, so that the same checks decide even if the dataset has changed since.
  const { session, early } = await runner.run({ datasetId: failed.datasetId, version: failed.datasetVersion, datasetHash: failed.datasetHash, label: commandLabel(words), runsPerCase: runs, minPassing: runs, traceWaitMs, ...(traceWaitFull ? { traceWaitFull } : {}),
    caseIds: [item.id], proves: { experimentId: source.experimentId, caseId: source.caseId }, ...(maxCalls ? { judgeConsent: { maxCalls, maxCostUsd: options.judgeCostUsd! } } : {}) });
  say();
  const request: CommandFixCheckRequest = { source, commandId: session.id }, view = await daemon.read<FixCheckView>(`${EVALUATIONS}/fix-checks/command`, request);
  view.repeats.forEach((repeat, index) => { say(repeatLine(repeat, index, runs, daemon.origin)); });
  if (early !== null) say(`Stopped early. ${early}`);
  say(`Open the failed run and choose Check my fix to see this again: ${daemon.origin}/runs/${encodeURIComponent(view.runId)}`);
  interrupt.throwIfStopped();
  return conclude(view, runs, { out: line => { console.log(line); } });
}
