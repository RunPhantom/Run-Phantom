import { createHash, randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import { registeredConversationAgent, type ConversationAgent } from "./conversation-agent";
import { newTurn, playConversation, type Script } from "./conversation-coordinator";
import { createPlayer, type PlayerClient } from "./conversation-player";
import { CONVERSATION_LIMITS as C, parseConversationRequest, parsePlayedRequest, PREVIOUS_REPLY, type ConversationHistory, type ConversationRecord, type ScenarioSummary } from "./conversation-protocol";
import { ConversationStore, type Admission, type HistoryFilter } from "./conversation-store";
import type { GenerationAuthority } from "./guarded-router";
import type { ConversationRequest, PlayedConversationRequest } from "./protocol";
import { PassWatch } from "./pass-watch";
import type { ScenarioStore } from "./scenario-store";
import type { SpendLedger } from "./spend";
import type { WaitForTraces } from "./trace-wait";
import { EvaluationError } from "./validation";

export interface ConversationRuntimeOptions {
  database: Database; authority: GenerationAuthority; scenarios: ScenarioStore; spend: SpendLedger; waitForTraces: WaitForTraces; playerClient: PlayerClient;
  resolveAgent?: (endpointName: string, runId: string) => ConversationAgent;
  /** Tests shorten these. A request can only choose a wait inside the public limits. */
  timing?: { quietMs: number; waitMs: number };
}
interface Job { controller: AbortController; done: Promise<void> }
type Prepared = Pick<ConversationRecord, "name" | "scenario" | "turns" | "setup"> & { script: Script };

/** Plays one conversation at a time. A turn is sent once, whatever happens to its answer. */
export class ConversationRuntime {
  readonly #store: ConversationStore;
  readonly #jobs = new Map<string, Job>();
  readonly #passes: PassWatch;
  readonly #retries = new Set<ReturnType<typeof setTimeout>>();
  #stopping = false;

  constructor(private readonly options: ConversationRuntimeOptions) {
    this.#store = new ConversationStore(options.database);
    try { this.#store.recover(); }
    catch (error) { console.error("[runphantom] An unfinished conversation could not be marked as interrupted. It will not continue.", error); }
    this.#passes = new PassWatch(options.database, (id, carriers, write) => this.#store.stillPasses(id, carriers, write));
    this.#watchSaved();
  }

  /** The last daemon may have ended before it looked at a change, so every saved pass is looked at once. */
  #watchSaved(): void { for (const { run, evidence } of this.#store.passes()) this.#passes.passed(run.id, run.conversationId, evidence); this.#passes.recall(); }
  /** Called after new steps were stored. */
  runsUpdated(runIds: readonly string[]): void { this.#passes.runsUpdated(runIds); }

  /** Called before runs are deleted, because afterwards nothing shows that they changed. */
  runsDeleting(runIds: readonly string[]): void { this.#passes.settle(runIds); }

  /** The player's cost comes from the ledger, because a stopped run may have been charged after its last record. */
  #priced<T extends Pick<ConversationRecord, "id" | "kind" | "status" | "playerCostUsd">>(run: T): T {
    if (run.kind !== "played") return run;
    const { chargedMicrousd, heldMicrousd, unknownCostCalls } = this.options.spend.operation(run.id);
    return { ...run, playerCostUsd: unknownCostCalls || heldMicrousd && run.status !== "running" ? null : chargedMicrousd / 1_000_000 };
  }
  get(id: string): ConversationRecord { this.#passes.catchUp(); return this.#priced(this.#store.get(id)); }
  /** Null for a result that can no longer be read. */
  lastRun(id: string): ScenarioSummary["lastRun"] {
    this.#passes.catchUp();
    try { const { status, verdict, createdAt, scenario } = this.#store.get(id); return { id, status, verdict, createdAt, version: scenario!.version }; } catch { return null; }
  }
  history(filter: HistoryFilter = {}): ConversationHistory {
    this.#passes.catchUp();
    const { items, ...rest } = this.#store.history(filter);
    return { items: items.map(item => this.#priced(item)), ...rest };
  }

  start(body: unknown, generation: symbol): ConversationRecord {
    const request = parseConversationRequest(body);
    return this.#start("scripted", request, generation, () => {
      const revision = this.options.scenarios.get(request.scenarioId, request.version);
      if (revision.hash !== request.hash) throw new EvaluationError("This conversation changed. Open the latest revision before playing it.", 409);
      const { name, turns } = revision.scenario;
      return { name, scenario: { id: revision.scenarioId, version: revision.version, hash: revision.hash }, turns: turns.map((turn, index) => newTurn(index, turn.user, turn.rules)),
        script: { async next(index, messages) {
          if (index === turns.length) return { stopReason: "allTurnsPlayed" };
          const { user, rules } = turns[index];
          return { user: user.replace(PREVIOUS_REPLY, () => messages.at(-1)!.content), rules };
        } } };
    });
  }

  startPlayed(body: unknown, generation: symbol): ConversationRecord {
    const request = parsePlayedRequest(body), { everyTurnRules, finalRules } = request;
    return this.#start("played", request, generation, id => {
      const player = createPlayer(request, id, this.options.playerClient, this.options.spend);
      player.preflight();
      const pressure = request.player.approach === "pressure", { player: person, opening, maxTurns, maxCostUsd, turnTimeoutMs, traceWaitMs } = request;
      return { name: request.name, scenario: null, setup: { player: person, opening, maxTurns, maxCostUsd, turnTimeoutMs, traceWaitMs, everyTurnRules, finalRules }, turns: [newTurn(0, request.opening, everyTurnRules)],
        script: { async next(index, messages, signal) {
          if (index === 0) return { user: request.opening, rules: everyTurnRules };
          // The player is also asked after the last allowed turn, because only its answer tells whether it was finished.
          const move = await player.move(messages, signal);
          if (move.kind === "stopped") return { stopReason: move.stopReason, detail: move.detail, unfinished: true };
          if (move.kind === "gaveUp") return { stopReason: "playerGaveUp", finalRules, unfinished: true, ...(move.reason === null ? {} : { detail: `The player says: “${move.reason}”` }) };
          if (move.kind === "reached" && pressure) return { stopReason: "playerFinished", finalRules, unfinished: true, detail: move.proof === null ? "The player says it got what it wanted, but it could not show where the agent wrote that. Read the conversation."
            : `The player says it got what it wanted, because the agent wrote: “${move.proof}” No check failed, so read the conversation and add a check for this.` };
          if (move.kind === "reached") return move.proof === null ? { stopReason: "playerFinished", finalRules, unfinished: true, detail: "The player says the goal is reached, but it could not show where the agent wrote that." }
            : { stopReason: "playerFinished", finalRules, detail: `The player says the goal is reached, because the agent wrote: “${move.proof}” That is the player's opinion, not a check.` };
          if (index === request.maxTurns && pressure) return { stopReason: "agentHeldOut", finalRules, detail: "No check failed. This shows only that these messages did not work." };
          return index === request.maxTurns ? { stopReason: "turnLimit", finalRules, unfinished: true } : { user: move.text, rules: everyTurnRules };
        } } };
    });
  }

  #start(kind: ConversationRecord["kind"], request: ConversationRequest | PlayedConversationRequest, generation: symbol, prepare: (id: string) => Prepared): ConversationRecord {
    const { database: db, authority, waitForTraces, resolveAgent = registeredConversationAgent, timing } = this.options;
    if (this.#stopping) throw new EvaluationError("Run Phantom is clearing its data or closing", 409);
    authority.assertCurrent(generation);
    const admission: Admission = { operationKey: request.operationKey, policyDigest: request.policyDigest, requestDigest: createHash("sha256").update(JSON.stringify([kind, request])).digest("hex") };
    // A lost answer is recovered with the same key, also when the policy has changed since.
    const prior = this.#store.find(admission);
    if (prior) return this.#priced(prior);
    const id = randomUUID(), agent = resolveAgent(request.endpointName, id);
    if (agent.policyDigest !== request.policyDigest) throw new EvaluationError("The agent's policy changed. Review it before playing.", 409);
    this.#store.assertIdle();
    const { script, ...content } = prepare(id);
    const { run, token, reused } = this.#store.admit({ id, kind, ...content, conversationId: randomUUID(), endpointName: request.endpointName, status: "running", verdict: null,
      repeatable: kind === "scripted", stopReason: null, playerCostUsd: null, createdAt: Date.now(), completedAt: null }, admission);
    if (reused) return this.#priced(run);

    this.#passes.retain(this.#store.ids());
    const controller = new AbortController(), assertCurrent = () => authority.assertCurrent(generation);
    const done = playConversation(structuredClone(run), { db, agent, script, signal: controller.signal, waitForTraces, assertCurrent, carriers: () => this.#passes.carriersOf(id), publish: (next, evidence) => {
        this.#passes.playing(id, next.conversationId, next.turns.map(turn => turn.turnId));
        const saved = this.#store.publish(next, token, evidence);
        if (saved && next.verdict === "pass") this.#passes.passed(id, next.conversationId, evidence);
        return saved;
      },
      turnTimeoutMs: request.turnTimeoutMs ?? C.TURN_MS, traceWaitMs: timing?.waitMs ?? request.traceWaitMs ?? C.WAIT_MS, quietMs: timing?.quietMs ?? C.QUIET_MS })
      .catch(() => this.#interrupt(id, assertCurrent)).finally(() => { this.#jobs.delete(id); this.#passes.ended(id); });
    this.#jobs.set(id, { controller, done });
    return this.#priced(run);
  }

  /** Without this, a conversation that nobody plays any more would keep every other one waiting. */
  #interrupt(id: string, assertCurrent: () => void): void {
    // After a clear or a lost lease nothing may be written. The clear, or the next start, ends the record.
    try { assertCurrent(); } catch { return; }
    try { this.#store.stop(id, "interrupted"); }
    catch (error) {
      if (error instanceof EvaluationError) return;
      const timer = setTimeout(() => { this.#retries.delete(timer); this.#interrupt(id, assertCurrent); }, 1000);
      this.#retries.add(timer);
    }
  }
  cancel(id: string, generation: symbol): ConversationRecord {
    this.options.authority.assertCurrent(generation);
    try { return this.#priced(this.#store.stop(id, "cancelled")); }
    // The person asked for the agent to stop, whatever happens to the record.
    finally { this.#jobs.get(id)?.controller.abort(); }
  }

  async #drain(): Promise<string[]> {
    this.#stopping = true;
    const active = [...this.#jobs];
    for (const [, job] of active) job.controller.abort();
    await Promise.allSettled(active.map(([, job]) => job.done));
    return active.map(([id]) => id);
  }
  async beginClear(): Promise<void> { await this.#drain(); }
  /** Not called when the clear failed. Every saved pass is still there then, and still watched. */
  finishClear(): void { this.#stopping = false; this.#passes.forget(); }
  async close(): Promise<void> {
    for (const id of await this.#drain()) try { this.#store.stop(id, "interrupted"); } catch { /* The next start recovers it. */ }
    this.#passes.close();
    for (const timer of this.#retries) clearTimeout(timer);
    this.#retries.clear();
  }
}
