import { createHash, randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import { CONVERSATION_LIMITS as C, parseScenarioV2, type ScenarioSummary } from "./conversation-protocol";
import type { ScenarioRevision } from "./protocol";
import { EvaluationError, fields, object, parseVersion } from "./validation";

interface Row { version: number; hash: string; definition: string; created_at: number }
const GONE = "This conversation was deleted or never existed on this machine";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export class ScenarioStore {
  constructor(private readonly db: Database) {}

  /** `lastRun` reads a result the way its own page does, so that the list never shows a pass that was withdrawn. */
  list(lastRun: (runId: string) => ScenarioSummary["lastRun"]): ScenarioSummary[] {
    const rows = this.db.query(`SELECT s.id scenarioId,s.name,s.latest_version version,json_array_length(r.definition,'$.turns') turns,r.created_at updatedAt,
        (SELECT c.id FROM conversation_receipts c JOIN conversation_content p ON p.conversation_id=c.id WHERE p.scenario_id=s.id ORDER BY c.created_at DESC,c.rowid DESC LIMIT 1) runId
      FROM evaluation_scenarios s JOIN evaluation_scenario_revisions r ON r.scenario_id=s.id AND r.version=s.latest_version
      ORDER BY r.created_at DESC,s.id`).all() as Array<Omit<ScenarioSummary, "lastRun"> & { runId: string | null }>;
    return rows.map(({ runId, ...item }) => ({ ...item, lastRun: runId === null ? null : lastRun(runId) }));
  }

  get(scenarioId: string, version?: number): ScenarioRevision {
    const latest = this.db.query("SELECT latest_version version FROM evaluation_scenarios WHERE id=?").get(scenarioId) as { version: number } | null;
    if (!latest) throw new EvaluationError(GONE, 404);
    const row = this.db.query("SELECT version,hash,definition,created_at FROM evaluation_scenario_revisions WHERE scenario_id=? AND version=?")
      .get(scenarioId, version ?? latest.version) as Row | null;
    if (!row) throw new EvaluationError("This revision is no longer saved", 404);
    if (sha256(row.definition) !== row.hash) throw new EvaluationError("The saved conversation could not be verified", 409);
    return { scenarioId, version: row.version, hash: row.hash, scenario: JSON.parse(row.definition) as ScenarioRevision["scenario"], createdAt: row.created_at };
  }

  create(body: unknown): ScenarioRevision {
    const scenario = parseScenarioV2(body), scenarioId = randomUUID();
    this.db.transaction(() => {
      const { count } = this.db.query("SELECT count(*) count FROM evaluation_scenarios").get() as { count: number };
      if (count >= C.SCENARIOS) throw new EvaluationError(`You can save ${C.SCENARIOS} conversations. Delete one first.`, 409);
      this.db.query("INSERT INTO evaluation_scenarios VALUES(?,?,1,?)").run(scenarioId, scenario.name, Date.now());
      this.#insert(scenarioId, 1, scenario);
    }).immediate();
    return this.get(scenarioId);
  }

  update(scenarioId: string, body: unknown): ScenarioRevision {
    const input = object(body); fields(input, ["expectedVersion", "scenario"]);
    const expected = parseVersion(input.expectedVersion), scenario = parseScenarioV2(input.scenario);
    return this.db.transaction(() => {
      const current = this.get(scenarioId);
      if (current.version !== expected) throw new EvaluationError(`This conversation changed. The latest is revision ${current.version}.`, 409);
      if (current.hash === sha256(JSON.stringify(scenario))) return current;
      const version = current.version + 1;
      this.#insert(scenarioId, version, scenario);
      this.db.query("UPDATE evaluation_scenarios SET name=?,latest_version=? WHERE id=?").run(scenario.name, version, scenarioId);
      // Each play keeps its own copy of what was sent and checked, so an old revision can go without changing any result.
      this.db.query("DELETE FROM evaluation_scenario_revisions WHERE scenario_id=? AND version<=?").run(scenarioId, version - C.REVISIONS);
      return this.get(scenarioId);
    }).immediate();
  }

  /** Its transcripts go too, because no page could open them any more. Their operation keys stay used. */
  delete(scenarioId: string): void {
    this.db.transaction(() => {
      // Not through get(), so that a damaged conversation can still be removed.
      if (!this.db.query("SELECT 1 FROM evaluation_scenarios WHERE id=?").get(scenarioId)) throw new EvaluationError(GONE, 404);
      const runs = this.db.query("SELECT r.id,r.status FROM conversation_receipts r JOIN conversation_content c ON c.conversation_id=r.id WHERE c.scenario_id=?").all(scenarioId) as Array<{ id: string; status: string }>;
      if (runs.some(run => run.status === "queued" || run.status === "running")) throw new EvaluationError("This conversation is being played. Stop it first.", 409);
      for (const { id } of runs) {
        this.db.query("DELETE FROM conversation_content WHERE conversation_id=?").run(id);
        this.db.query("UPDATE conversation_receipts SET status='deleted' WHERE id=?").run(id);
      }
      this.db.query("DELETE FROM evaluation_scenarios WHERE id=?").run(scenarioId);
    }).immediate();
  }

  #insert(scenarioId: string, version: number, scenario: ScenarioRevision["scenario"]) {
    const definition = JSON.stringify(scenario);
    this.db.query("INSERT INTO evaluation_scenario_revisions VALUES(?,?,?,?,?)").run(scenarioId, version, sha256(definition), definition, Date.now());
  }
}
