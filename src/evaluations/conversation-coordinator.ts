import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { ChatMessage, ConversationAgent } from "./conversation-agent";
import { foldStatuses, type ConversationRecord, type ConversationTurn } from "./conversation-protocol";
import { loadSnapshot } from "./loader";
import { normalizeEvaluationInput, type ConversationRun, type Rule, type Snapshot } from "./protocol";
import { evaluateRule } from "./rules";
import { endingGap } from "./run-ending";
import type { WaitForTraces } from "./trace-wait";
import { brokenEvidence, conversationOf, idsNamedIn, isSharedEvent, ownNames, traceDigest, type TurnEvidence } from "./turn-evidence";

export type StopReason = NonNullable<ConversationRun["stopReason"]>;
export interface NextTurn { user: string; rules: readonly Rule[] }
/** `unfinished` means that the conversation was cut short, so it can fail but never pass. */
export interface Ending { stopReason: StopReason; detail?: string; finalRules?: readonly Rule[]; unfinished?: true }
/** Decides what the user says next. It is asked only after every earlier turn was captured and passed its checks. */
export interface Script { next: (index: number, messages: readonly ChatMessage[], signal: AbortSignal) => Promise<NextTurn | Ending> }
export interface PlayContext {
  db: Database; agent: ConversationAgent; script: Script; signal: AbortSignal; waitForTraces: WaitForTraces;
  assertCurrent: () => void; publish: (run: ConversationRecord, evidence: readonly TurnEvidence[]) => boolean;
  /** Runs known until now that name this conversation or one of its turns in any step. */
  carriers: () => readonly string[];
  turnTimeoutMs: number; traceWaitMs: number; quietMs: number;
}
export const newTurn = (index: number, user: string, rules: readonly Rule[]): ConversationTurn =>
  ({ index, turnId: randomUUID(), user, reply: null, runId: null, status: "notPlayed", reason: "", rules: [...rules], checks: [], sideEffects: "not_dispatched" });

interface Observed { turn: ConversationTurn; snapshot: Snapshot; reply: string; evidence: TurnEvidence }
type Finding = { ok: Observed } | { problem: string; mayStillArrive?: true; runId?: string };

/** Reads the trace once and says why it cannot stand for this turn. Nothing the agent answered over HTTP is used. */
function inspect(db: Database, runId: string, turn: ConversationTurn, conversationId: string, sentAt: number): Finding {
  const run = db.query("SELECT started_at startedAt FROM runs WHERE id=?").get(runId) as { startedAt: number } | null;
  if (!run) return { problem: "The trace of this turn was deleted." };
  const spans = db.query("SELECT min(start_time_ms) first,max(end_time_ms) last FROM spans WHERE run_id=?").get(runId) as { first: number | null; last: number | null };
  let snapshot: Snapshot;
  try { snapshot = loadSnapshot(runId); } catch { return { problem: "The trace is too large to check." }; }
  if (!snapshot.complete) return { problem: "The trace has no finished end, so later steps may be missing.", mayStillArrive: true };
  if (conversationOf(db, runId) !== conversationId) return { problem: "The trace is not part of this conversation. The agent must report the conversationId it received as runphantom.conversation.id." };
  if (![run.startedAt, spans.first, spans.last].every(Number.isSafeInteger) || run.startedAt < sentAt || spans.first! < sentAt || spans.last! > Date.now()) {
    return { problem: "The times in the trace do not match this turn, so it may be an older run." };
  }
  const hidden: Finding = { problem: "Part of the trace was hidden, so this turn cannot be checked." };
  if (snapshot.redacted) return hidden;
  if (snapshot.truncated) return { problem: "Part of the trace is missing or too long to check. A reply can have 16 KB. Tool inputs can have 16 KB together, 8 KB for one call and 4,096 characters for one text." };
  if (snapshot.output.masked) return hidden;
  if (snapshot.input === null) return { problem: "The user message was not captured in the trace.", mayStillArrive: true };
  if (normalizeEvaluationInput(snapshot.input) !== normalizeEvaluationInput(turn.user)) return { problem: "The trace shows a different user message than the one that was sent." };
  if (!snapshot.output.complete || snapshot.output.value === null) return { problem: "The agent's reply was not captured in the trace.", mayStillArrive: true };
  return { ok: { turn, snapshot, reply: snapshot.output.value, evidence: { turnId: turn.turnId, runId, digest: traceDigest(db, runId)! } } };
}

/** Waits until the trace is quiet and whole. A run that ever claimed this turn stays on record, also if the claim later disappears. */
async function observe(turn: ConversationTurn, conversationId: string, sentAt: number, context: PlayContext): Promise<Finding> {
  const { db, waitForTraces, signal, assertCurrent, quietMs } = context, deadline = performance.now() + context.traceWaitMs, runs = new Set<string>();
  let latest: Finding = { problem: "No trace arrived for this turn. The agent must report the replayRunId it received as runphantom.event.id." };
  for (;;) {
    const waitMs = Math.max(0, deadline - performance.now());
    const found = (await waitForTraces([turn.turnId], { waitMs, quietMs, signal, assertCurrent })).get(turn.turnId)!;
    if (found.runId !== null) runs.add(found.runId);
    if (found.status === "conflicting" || runs.size > 1) return { problem: "Two traces claim this turn, so neither can be trusted." };
    if (found.status === "settled") {
      latest = { ...inspect(db, found.runId!, turn, conversationId, sentAt), runId: found.runId! };
      if ("ok" in latest || !latest.mayStillArrive) return latest;
    } else if (found.status === "unsettled" && !("problem" in latest && latest.mayStillArrive)) {
      latest = { problem: "New steps were still arriving when the wait ended. Allow a longer wait." };
    }
    if (performance.now() >= deadline) return latest;
  }
}

/** A trace can grow while a later turn runs. Every earlier turn must still show exactly what was checked. */
function recheck(run: ConversationRecord, observed: readonly Observed[], { db, carriers }: PlayContext): boolean {
  const broken = brokenEvidence(db, run.conversationId, observed.map(item => item.evidence), carriers());
  for (const { turn } of observed) if (broken.has(turn.turnId)) {
    turn.status = "inconclusive"; turn.reason = broken.get(turn.turnId) ?? "The trace of this turn was deleted before the conversation ended.";
  }
  return !broken.size;
}

function grade(turn: ConversationTurn, rules: readonly Rule[], snapshot: Snapshot): void {
  turn.checks = [...turn.checks, ...rules.map(rule => evaluateRule(rule, snapshot))];
  const broken = endingGap(snapshot), checked = turn.checks.length ? foldStatuses(turn.checks.map(check => check.status)) : "notChecked";
  // A turn without checks must not hide behind the others when its run broke off.
  turn.status = broken && checked === "notChecked" ? "inconclusive" : checked;
  const failed = turn.checks.find(check => check.status === "fail") ?? turn.checks.find(check => check.status === "inconclusive");
  turn.reason = failed?.reason ?? broken ?? (turn.checks.length ? "" : "This turn has no checks.");
}

const NOT_ANSWERED = {
  failed: "The agent reported an error. It may still have acted.",
  unreadable: "The agent's answer was not a valid JSON object, so it is not clear that it finished.",
} as const;
const seconds = (ms: number) => `${ms / 1000} ${ms === 1000 ? "second" : "seconds"}`;

/**
 * Sends one turn at a time, and only after the last one is proven. A turn is never sent twice. Before each request the
 * record already says that the agent may have acted, so a crash cannot make it look as if nothing happened.
 */
export async function playConversation(run: ConversationRecord, context: PlayContext): Promise<void> {
  const { agent, script, signal } = context, messages: ChatMessage[] = [], observed: Observed[] = [];
  const publish = () => { context.assertCurrent(); return context.publish(run, observed.map(item => item.evidence)); };
  const end = ({ stopReason, detail, unfinished }: Ending) => {
    const verdict = foldStatuses(run.turns.map(turn => turn.status));
    Object.assign(run, { status: "completed", stopReason, verdict: unfinished && verdict === "pass" ? "inconclusive" : verdict, completedAt: Date.now(), ...(detail ? { detail } : {}) });
    for (const turn of run.turns) if (turn.status === "notPlayed" && !turn.reason) turn.reason = "Not sent, because the conversation stopped earlier.";
    publish();
  };

  for (let index = 0; ; index++) {
    signal.throwIfAborted();
    context.assertCurrent();
    if (!recheck(run, observed, context)) { end({ stopReason: "evidenceMissing", unfinished: true }); return; }
    const step = await script.next(index, messages, signal);
    signal.throwIfAborted();
    if ("stopReason" in step) {
      // Deciding what to say can take a model call, and a trace may have grown meanwhile.
      if (!recheck(run, observed, context)) { end({ stopReason: "evidenceMissing", unfinished: true }); return; }
      const last = observed.at(-1);
      if (last && step.finalRules?.length) { last.turn.rules.push(...step.finalRules); grade(last.turn, step.finalRules, last.snapshot); };
      end(step);
      return;
    }

    const turn = run.turns[index] ??= newTurn(index, step.user, step.rules);
    turn.user = step.user;
    const refused = agent.refusal();
    if (refused !== null) { turn.reason = refused; end({ stopReason: "agentFailed", unfinished: true }); return; }
    messages.push({ role: "user", content: step.user });
    turn.sideEffects = "may_have_occurred";
    if (!publish()) return;

    const stop = (stopReason: StopReason, reason: string) => { turn.status = "inconclusive"; turn.reason = reason; end({ stopReason, unfinished: true }); };
    const sentAt = Date.now(), timeout = AbortSignal.timeout(context.turnTimeoutMs);
    let answer: Awaited<ReturnType<ConversationAgent["send"]>>;
    try { answer = await agent.send({ conversationId: run.conversationId, turnId: turn.turnId, index, messages }, AbortSignal.any([signal, timeout])); }
    catch {
      signal.throwIfAborted();
      stop("agentFailed", timeout.aborted ? `The agent did not answer within ${seconds(context.turnTimeoutMs)}. It may still be working.` : "The connection to the agent failed. It may still have acted.");
      return;
    }
    if (answer !== "answered") { stop("agentFailed", NOT_ANSWERED[answer]); return; }

    const finding = await observe(turn, run.conversationId, sentAt, context);
    const foundId = "ok" in finding ? finding.ok.evidence.runId : finding.runId, names = foundId === undefined ? null : idsNamedIn(context.db, foundId), mixed = observed.filter(item => names?.has(item.evidence.turnId));
    if (mixed.length) {
      // A tool that was started in an earlier turn would otherwise count for neither.
      for (const item of mixed) { item.turn.status = "inconclusive"; item.turn.reason = `Some of its steps are in the trace of turn ${index + 1}. Put all steps of a turn in one trace.`; }
      turn.runId = foundId!;
      stop("evidenceMissing", `This trace also holds steps of turn ${mixed.map(item => item.turn.index + 1).join(" and ")}. Put the steps of each turn in a trace of their own.`);
      return;
    }
    if ("problem" in finding) { turn.runId = finding.runId ?? null; stop("evidenceMissing", finding.problem); return; }
    const own = ownNames(context.db, finding.ok.evidence.runId, turn.turnId, run.conversationId);
    if (!own) { turn.runId = foundId!; stop("evidenceMissing", "Some steps in this trace name another turn or conversation. Put only the steps of one turn in a trace, and give them the replayRunId and conversationId that were received."); return; }
    if (own.eventId !== undefined) {
      if (isSharedEvent(context.db, own.eventId, finding.ok.evidence.runId, run.createdAt)) { turn.runId = foundId!; stop("evidenceMissing", "Another trace has the same runphantom.event.id as this one, so some steps may be missing. Use a new event ID for every turn, or use the received replayRunId as runphantom.event.id."); return; }
      finding.ok.evidence.eventId = own.eventId;
    }
    const { ok } = finding;
    if (observed.some(item => item.evidence.runId === ok.evidence.runId)) { stop("evidenceMissing", "This trace already stands for an earlier turn."); return; }
    turn.runId = ok.evidence.runId; turn.reply = ok.reply;
    grade(turn, step.rules, ok.snapshot);
    observed.push(ok);
    messages.push({ role: "assistant", content: ok.reply });
    if (turn.status === "fail" || turn.status === "inconclusive") { end({ stopReason: turn.status === "fail" ? "checkFailed" : endingGap(ok.snapshot) ? "agentFailed" : "evidenceMissing", unfinished: true }); return; }
    if (!publish()) return;
  }
}
