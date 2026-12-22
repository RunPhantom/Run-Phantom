import { Database } from "bun:sqlite";
import path from "node:path";
import { claimsForRegistration } from "../../src/coding-hooks/catalog";
import { normalizeClaudeHook } from "../../src/coding-hooks/claude";
import { ContextHookStore } from "../../src/coding-hooks/context-store";
import { ContextTransitionStore } from "../../src/coding-hooks/context-transition";
import { hookDigest } from "../../src/coding-hooks/protocol";
import { CANONICAL_COLUMNS } from "../../src/coding-hooks/retained-version";
import { CodingHookStore } from "../../src/coding-hooks/store";
import { migrateDatabase } from "../../src/db/migrate";
import { hookFixture, hookSession, transcriptSnapshot } from "./coding-hooks-claude";
import { seedHookInstallation, storeFixtureBinding as binding } from "./coding-hooks-store";

type Scenario =
  | { event: "SessionStart" | "PostToolUse"; records: unknown[]; fields?: Record<string, unknown> }
  | { event: "contexts"; records: { agentId?: string; record: unknown }[] };

// Only public run and span columns leave this process. The browser daemon never receives a grant.
function replay(db: Database, scenario: Scenario) {
  db.exec("PRAGMA legacy_alter_table=ON; PRAGMA foreign_keys=OFF");
  migrateDatabase(db, path.resolve(import.meta.dir, "../../drizzle"));
  db.exec("PRAGMA foreign_keys=ON; PRAGMA legacy_alter_table=OFF");
  const store = new CodingHookStore(db, {}, () => true, { contextTransport: true });
  store.beginOwner();
  // Successive snapshots of the same sample must keep the same trace ID across processes.
  db.query("UPDATE coding_hook_owner SET source_epoch=?").run("e".repeat(32));
  const grant = seedHookInstallation(store, binding), claims = claimsForRegistration(binding);
  const sourceSessionIdentity = hookDigest(JSON.stringify(["runphantom.claude.session-identity/v1", hookSession]));
  if (scenario.event !== "contexts") {
    const admission = store.admit(grant.token, sourceSessionIdentity, claims);
    const result = normalizeClaudeHook(hookFixture(scenario.event, scenario.fields), admission, transcriptSnapshot(scenario.records));
    if (result.status !== "accepted") throw new Error(result.reason);
    store.publish(grant.token, admission, result.value);
  } else {
    const transitions = new ContextTransitionStore(store), contexts = new ContextHookStore(store);
    const installationId = binding.installationId, row = store.readInstallation(installationId)!.row;
    const plan = transitions.plan({
      action: "activate-context-v2", installationIds: [installationId], expectedOwnerGeneration: grant.ownerGeneration,
      expectedInstallations: [{ installationId, generation: row.generation, configSha256: row.config_sha256, catalogSha256: hookDigest(row.data!) }],
    });
    const fenced = transitions.fence(plan);
    transitions.commit(fenced);
    const token = fenced.selected[0].token;
    for (const { agentId, record } of scenario.records) {
      const event = agentId ? "SubagentStop" : "Stop";
      const admission = contexts.admit(token, { version: 2, sourceSessionIdentity, claims, event, selector: agentId ? { kind: "agent", agentId } : { kind: "main" } });
      if (admission.dispatch !== "context-v2") throw new Error("expected activated sample");
      const snapshot = transcriptSnapshot([record]);
      snapshot.incarnationKey = hookDigest(admission.descriptor.contextKey);
      const normalized = normalizeClaudeHook(hookFixture(event, agentId ? { agent_id: agentId } : {}), admission, snapshot);
      if (normalized.status !== "accepted") throw new Error(normalized.reason);
      const batch = normalized.value;
      if (agentId) { batch.entities = batch.entities.filter(entity => entity.kind !== "session"); batch.unlinkedAssertions = null; }
      const { dispatch, ownerGeneration, installationGeneration, sourceKey, selector, descriptor, sessionRevision, retainedSessionSha256 } = admission;
      contexts.publish(token, JSON.stringify({ version: 2, dispatch, ownerGeneration, installationGeneration, sourceKey, event, selector, contextKey: descriptor.contextKey, descriptorRevision: descriptor.revision, sessionRevision, retainedSessionSha256, batch }));
    }
  }
  const run = db.query("SELECT id,name,started_at,last_updated_at FROM runs").get();
  const spans = db.query(`SELECT ${CANONICAL_COLUMNS.join(",")} FROM spans ORDER BY id`).all();
  return { format: "runphantom-trace/v1", run, spans, liveEvents: [], annotations: [] };
}

const db = new Database(":memory:");
try { console.log(JSON.stringify(replay(db, await Bun.stdin.json() as Scenario))); }
finally { db.close(true); }
