import { randomUUID } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { MAX_PASSES, runsVerdict } from "./batch-fold";
import { decodeCaseFile } from "./case-import";
import { assertNewReport, Daemon, EVALUATIONS, number, parseFlags, plural, print, say, Stop, stop, WORDS, type Kind } from "./cli";
import { CONVERSATION_LIMITS as C, conversationFromScenario, parseScenarioV2, type ConversationRecord, type ScenarioSummary } from "./conversation-protocol";
import { strictEvidenceJson } from "./evidence-reader/json";
import { readerLimits } from "./evidence-reader/limits";
import type { ExecutionCapabilities } from "./execution-protocol";
import { EVALUATION_LIMITS, type ConversationRequest, type ScenarioRevision, type ScenarioV2, type Status } from "./protocol";
import { MAX_REPORT_BYTES, xml } from "./report";
import { parseScenario, SCENARIO_FORMAT } from "./scenario";
import { EvaluationError } from "./validation-primitives";
import { verdict } from "../terminal-style";
import { redactText } from "../verification/serialization";

/** Half of what the daemon keeps. Very long transcripts can still push out the first ones, and then the last read ends without a result. */
const MAX_PLAYS = 100;
const PLAY_REPORT = "runphantom-conversations-report/v1";
const HELP = `runphantom eval play: play saved conversations against a local agent, as often as you like.

USAGE
    runphantom eval play <conversation>... --agent NAME --allow-side-effects
        [--runs N [--needs N]] [--turn-timeout SECONDS] [--trace-wait SECONDS] [--apply]
        [--format json|junit] [--output FILE] [--url URL]

    runphantom eval play "Refund needs a confirmation" --agent checkout --allow-side-effects --runs 5
    runphantom eval play evals/conversations/*.json --agent checkout --allow-side-effects

CONVERSATION
    The name of a saved conversation, or the path of a .json file. Get a file with Download file on the page of the
    conversation. A file is saved under the name inside it, so that its results can be opened in the app.
    Put names that start with a dash or end with .json last, after --

OPTIONS
    --allow-side-effects   Your agent may change real data in every play. Nothing is sent without it.
    --apply                Save the file as a new revision when the saved conversation differs from it.
    --runs N               Play each conversation 1 to ${MAX_PASSES} times, one after another.
    --needs N              How many of those plays must pass. All of them by default.
    --turn-timeout S       Time for one answer of the agent, ${C.MIN_TURN_MS / 1000} to ${C.MAX_TURN_MS / 1000} seconds. ${C.TURN_MS / 1000} by default.
    --trace-wait S         Longest wait for the trace of a turn, ${C.MIN_WAIT_MS / 1000} to ${C.MAX_WAIT_MS / 1000} seconds. ${C.WAIT_MS / 1000} by default.
    --format, --output     Write a report without any messages. Without --output it goes to standard output, and
                           everything else to standard error.

EXIT CODES
    0  Every conversation passed often enough.
    1  At least one failed or could not be checked.
    2  No result: wrong arguments, no daemon, no consent, another conversation is being played, or it was stopped.`;
const KINDS: Record<string, Kind> = { "--url": "text", "--apply": "switch", "--allow-side-effects": "switch", "--agent": "text", "--runs": "text", "--needs": "text", "--turn-timeout": "text", "--trace-wait": "text", "--format": "text", "--output": "text" };
const SCENARIOS = `${EVALUATIONS}/scenarios`, CONVERSATIONS = `${EVALUATIONS}/conversations`;

async function readConversation(path: string): Promise<ScenarioV2> {
  let bytes: Uint8Array;
  try {
    // Indentation makes a file several times larger than what is saved, and that size is checked afterwards.
    if ((await stat(path)).size > EVALUATION_LIMITS.MAX_REQUEST) return stop(`${plain(path)} is too large for a conversation.`);
    bytes = await readFile(path);
  } catch (cause) { if (cause instanceof Stop) throw cause; return stop(`Cannot read ${plain(path)}.`); }
  try {
    const text = decodeCaseFile(bytes);
    let value: unknown;
    try { value = strictEvidenceJson(text, readerLimits({ maxDepth: 32 })); } catch { return stop(`${plain(path)} is not valid JSON.`); }
    if ((value as { format?: unknown } | null)?.format !== SCENARIO_FORMAT) return parseScenarioV2(value);
    const { scenario, leftOut } = conversationFromScenario(parseScenario(text));
    if (leftOut.length) say(`${plain(path)}: left out ${leftOut.join(" and ")}, because your real agent answers now.`);
    return scenario;
  } catch (cause) { if (cause instanceof EvaluationError) stop(`${plain(path)}: ${cause.message}`); throw cause; }
}
/** Names the turns, because a list of whole messages hides what changed. */
function changedTurns(before: ScenarioV2, after: ScenarioV2): string {
  const turns = Array.from({ length: Math.max(before.turns.length, after.turns.length) }, (_, index) => index).filter(index => !Bun.deepEquals(before.turns[index], after.turns[index]));
  return `${turns.length === 1 ? "turn" : "turns"} ${turns.map(index => index + 1).join(", ")}`;
}

/** Names come from files, and a terminal obeys the control characters in them. */
const plain = (text: string) => text.replace(/[\p{Cc}\p{Bidi_Control}]/gu, "�");
interface Target { name: string; path: string | null; script: ScenarioV2; saved: ScenarioRevision | null }
interface Played { target: Target; revision: ScenarioRevision; plays: ConversationRecord[] }

async function findTargets(daemon: Daemon, wanted: readonly string[], files: ReadonlyMap<string, ScenarioV2>): Promise<Target[]> {
  const list = await daemon.read<ScenarioSummary[]>(SCENARIOS), targets: Target[] = [];
  for (const item of wanted) {
    const script = files.get(item), name = script?.name ?? item, found = list.filter(saved => saved.name === name);
    if (targets.some(target => target.name === name)) stop(`“${plain(name)}” was given twice.`);
    if (found.length > 1) stop(`${found.length} saved conversations are called “${plain(name)}”. Rename or delete all but one.`);
    if (!found.length && !script) stop(`No saved conversation is called “${plain(name)}”. Give its exact name, or the path of a .json file.`);
    const saved = found.length ? await daemon.read<ScenarioRevision>(`${SCENARIOS}/${encodeURIComponent(found[0].scenarioId)}`) : null;
    targets.push({ name, path: script ? item : null, script: script ?? saved!.scenario, saved });
  }
  return targets;
}

const count = (plays: readonly ConversationRecord[], wanted: Status) => plays.filter(play => (play.verdict ?? "inconclusive") === wanted).length;
const verdictOf = (plays: readonly ConversationRecord[], needed: number): Status =>
  runsVerdict({ pass: count(plays, "pass"), fail: count(plays, "fail"), inconclusive: count(plays, "inconclusive"), needed });
/** Where and why plays did not pass, each reason once with the number of plays. */
function problems(plays: readonly ConversationRecord[]): string[] {
  const seen = new Map<string, number>();
  for (const play of plays) {
    if (play.verdict === "pass") continue;
    // A turn that was never sent only follows from an earlier one, unless it is the one that could not be sent.
    const turn = play.turns.find(item => item.status === "fail") ?? play.turns.find(item => item.status === "inconclusive") ?? play.turns.find(item => item.status === "notPlayed");
    const text = turn ? `Turn ${turn.index + 1}: ${redactText(turn.reason)}` : "No turn could be checked.";
    seen.set(text, (seen.get(text) ?? 0) + 1);
  }
  return [...seen].map(([text, times]) => plays.length > 1 ? `${text} (${plural(times, "play")})` : text);
}

function jsonReport(agent: string, needed: number, results: readonly Played[], passed: boolean): string {
  return `${JSON.stringify({ format: PLAY_REPORT, passed, agent, runs: results[0].plays.length, needed, conversations: results.map(({ target, revision, plays }) => ({
    name: redactText(target.name), id: revision.scenarioId, version: revision.version, hash: revision.hash, status: verdictOf(plays, needed), pass: count(plays, "pass"), fail: count(plays, "fail"), inconclusive: count(plays, "inconclusive"),
    plays: plays.map(play => ({ id: play.id, status: play.verdict ?? "inconclusive", stopReason: play.stopReason, turns: play.turns.map(({ index, status, reason, runId }) => ({ turn: index + 1, status, reason: redactText(reason), runId })) })),
  })) }, null, 2)}\n`;
}
function junitReport(needed: number, results: readonly Played[]): string {
  const verdicts = results.map(({ plays }) => verdictOf(plays, needed)), total = (status: Status) => verdicts.filter(item => item === status).length;
  const attributes = `tests="${results.length}" failures="${total("fail")}" errors="${total("inconclusive")}" skipped="0"`;
  const cases = results.map(({ target, plays }, index) => {
    const tag = verdicts[index] === "fail" ? "failure" : "error", summary = `${count(plays, "pass")} of ${plural(plays.length, "play")} passed, ${needed} needed`;
    return `    <testcase name="${xml(redactText(target.name))}" classname="Conversations">${verdicts[index] === "pass" ? "" : `<${tag} message="${summary}">${xml(problems(plays).join("\n"))}</${tag}>`}</testcase>`;
  });
  return ['<?xml version="1.0" encoding="UTF-8"?>', `<testsuites ${attributes}>`, `  <testsuite name="Conversations" ${attributes}>`, ...cases, "  </testsuite>", "</testsuites>", ""].join("\n");
}

async function playOnce(daemon: Daemon, request: ConversationRequest, label: string, signal: AbortSignal): Promise<ConversationRecord> {
  if (signal.aborted) stop("Stopped.");
  const gone = () => stop(`${label} was deleted while this command ran, so there is no result.`);
  let play = await daemon.find<ConversationRecord>(CONVERSATIONS, request) ?? gone(), shown = "";
  for (; play.status === "running" || play.status === "queued"; play = await daemon.find<ConversationRecord>(`${CONVERSATIONS}/${play.id}`) ?? gone()) {
    if (signal.aborted) {
      await daemon.read(`${CONVERSATIONS}/${play.id}/cancel`, {});
      stop("Stopped. Messages that were already sent may still have changed something.");
    }
    const sent = play.turns.filter(turn => turn.sideEffects === "may_have_occurred").length, line = `${label}: turn ${Math.max(1, sent)} of ${play.turns.length}`;
    if (line !== shown) say(line);
    shown = line;
    await new Promise<void>(resolve => { const timer = setTimeout(resolve, 300); signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true }); });
  }
  return play.status === "completed" ? play : stop(`${label} was stopped, so there is no result.`);
}

/** Everything after -- is a name, also one that starts with a dash or ends with .json. */
function splitNames(args: string[]): [string[], string[]] { const at = args.indexOf("--"); return at < 0 ? [args, []] : [args.slice(0, at), args.slice(at + 1)]; }
async function play(all: string[], defaultUrl: string, signal: AbortSignal): Promise<number> {
  const [args, names] = splitNames(all), wanted: string[] = [], flags = parseFlags(args, KINDS, "runphantom eval play --help", wanted), { text, on } = flags;
  const paths = wanted.filter(item => /\.json$/i.test(item));
  wanted.push(...names);
  if (!wanted.length) stop("Name a saved conversation or give the path of a file. See runphantom eval play --help.");
  const agent = text.get("--agent") ?? stop("Name the agent to play against with --agent NAME."), runs = number(flags, "--runs", 1, MAX_PASSES, true) ?? 1;
  if (text.has("--needs") && runs === 1) stop("--needs has a meaning only with --runs above 1.");
  const needed = number(flags, "--needs", 1, runs, true) ?? runs, turnTimeoutMs = Math.round((number(flags, "--turn-timeout", C.MIN_TURN_MS / 1000, C.MAX_TURN_MS / 1000) ?? C.TURN_MS / 1000) * 1000);
  const traceWaitMs = Math.round((number(flags, "--trace-wait", C.MIN_WAIT_MS / 1000, C.MAX_WAIT_MS / 1000) ?? C.WAIT_MS / 1000) * 1000);
  const output = text.get("--output"), format = text.get("--format") ?? (output ? "json" : "text");
  if (format !== "json" && format !== "junit" && (format !== "text" || text.has("--format"))) stop("--format must be json or junit.");
  if (wanted.length * runs > MAX_PLAYS) stop(`That is ${wanted.length * runs} plays. Start at most ${MAX_PLAYS} at once.`);
  // Everything that can be found out here is found before anything is sent.
  const files = new Map<string, ScenarioV2>();
  for (const item of paths) files.set(item, await readConversation(item));
  if (output) await assertNewReport(output);

  const daemon = new Daemon(text.get("--url") ?? defaultUrl);
  await daemon.connect();
  const targets = await findTargets(daemon, wanted, files), { reason, endpoints } = await daemon.read<ExecutionCapabilities>(`${EVALUATIONS}/executions/capabilities`);
  const endpoint = endpoints.find(item => item.name === agent);
  if (!endpoint?.available) return stop(`The agent ${agent} is not ready. ${endpoint?.reason || reason || "It is not in the local policy file."}`);
  for (const { name, path, script, saved } of targets) {
    if (!path || saved && Bun.deepEquals(saved.scenario, script)) continue;
    if (!saved) { say(`${plain(path)}: new conversation “${plain(name)}”.`); continue; }
    say(`${plain(path)}: differs from revision ${saved.version} of “${plain(name)}” in ${changedTurns(saved.scenario, script)}.`);
    if (!on.has("--apply")) stop("Add --apply to save the file as a new revision, or update the file.");
  }
  const messages = targets.reduce((sum, { script }) => sum + script.turns.length, 0) * runs;
  say(`${plural(targets.length, "conversation")}, ${plural(targets.length * runs, "play")}, up to ${plural(messages, "message")} to ${agent}, policy ${endpoint.policyDigest}`);
  if (runs > 1) say(`  Each conversation is played ${runs} times, so its side effects can happen ${runs} times. ${needed} of ${runs} must pass.`);
  if (!on.has("--allow-side-effects")) stop("Your agent may change real data during these plays. Nothing was sent. Add --allow-side-effects to accept that.");

  const results: Played[] = [];
  for (const target of targets) {
    if (signal.aborted) stop("Stopped. Nothing was sent.");
    const { saved, script, path } = target;
    const revision = saved && (!path || Bun.deepEquals(saved.scenario, script)) ? saved : saved
      ? await daemon.read<ScenarioRevision>(`${SCENARIOS}/${encodeURIComponent(saved.scenarioId)}`, { expectedVersion: saved.version, scenario: script }, "PUT") : await daemon.read<ScenarioRevision>(SCENARIOS, script);
    results.push({ target, revision, plays: [] });
  }
  for (const { target, revision, plays } of results) for (let index = 1; index <= runs; index++) {
    const request: ConversationRequest = { scenarioId: revision.scenarioId, version: revision.version, hash: revision.hash, endpointName: agent, policyDigest: endpoint.policyDigest, operationKey: randomUUID(), turnTimeoutMs, traceWaitMs, allowSideEffects: true };
    plays.push(await playOnce(daemon, request, `${plain(target.name)}${runs > 1 ? `, play ${index} of ${runs}` : ""}`, signal));
  }
  // Read again at the very end, because a late step takes a pass away.
  for (const { plays } of results) for (const [index, { id }] of plays.entries()) plays[index] = await daemon.read<ConversationRecord>(`${CONVERSATIONS}/${id}`);

  const verdicts = results.map(({ plays }) => verdictOf(plays, needed)), passed = verdicts.every(status => status === "pass");
  if (format === "text") print(results.map(({ target, revision, plays }, index) => {
    const first = plays.find(item => (item.verdict ?? "inconclusive") === verdicts[index]) ?? plays[0], shown = verdicts[index] === "pass" ? plays.find(item => item.verdict !== "pass") : first;
    return `  ${verdict(WORDS[verdicts[index]], process.stdout.isTTY)}  ${plain(target.name)}${runs > 1 ? ` (${count(plays, "pass")} of ${runs} plays passed)` : ""}\n${problems(plays).map(line => `          ${plain(line)}\n`).join("")}${shown ? `          ${daemon.origin}/evaluations/conversations/${encodeURIComponent(revision.scenarioId)}?play=${encodeURIComponent(shown.id)}\n` : ""}`;
  }).join(""));
  else {
    const report = format === "json" ? jsonReport(agent, needed, results, passed) : junitReport(needed, results);
    if (Buffer.byteLength(report) > MAX_REPORT_BYTES) stop("The report is over 1 MiB. Play fewer conversations at once.");
    if (output) await writeFile(output, report, { flag: "wx" }).catch(() => stop("Could not create the report file. Choose a new path that can be written."));
    else print(report);
  }
  const total = (status: Status) => verdicts.filter(item => item === status).length;
  const line = passed ? `${verdict("Passed.", (format === "text" ? process.stdout : process.stderr).isTTY)} ${targets.length === 1 ? "The conversation" : `All ${targets.length} conversations`} passed.`
    : `Not passed. ${[[total("fail"), "failed"], [total("inconclusive"), "could not be decided"], [total("pass"), "passed"]].filter(([n]) => n).map(([n, word]) => `${n} ${word}`).join(", ")}.`;
  if (format === "text") print(`\n${line}\n`); else say(line);
  return passed ? 0 : 1;
}

export async function cmdPlay(args: string[], defaultUrl: string): Promise<number> {
  if (!args.length || ["--help", "-h"].some(flag => splitNames(args)[0].includes(flag))) { console.log(HELP); return args.length ? 0 : 2; }
  const abort = new AbortController(), cancel = () => abort.abort(), signals: NodeJS.EventEmitter = process;
  signals.once("SIGINT", cancel).once("SIGTERM", cancel);
  try { return await play(args, defaultUrl, abort.signal); }
  catch (cause) {
    say(cause instanceof Stop || cause instanceof EvaluationError ? cause.message : "The command stopped after an internal error.");
    return 2;
  } finally { signals.off("SIGINT", cancel).off("SIGTERM", cancel); }
}
