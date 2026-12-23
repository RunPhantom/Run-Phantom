import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { compareCode, parseCodeVersion, type CodeChange, type CodeVersion } from "./code-change";
import type { CodeChangeView } from "./fix-loop-protocol";
import type { Experiment } from "./protocol";

const MAX_SHOWN = 200;

/** Runs on the same code share one stored version. A database trigger removes it with the last run that used it. */
export function saveRunCode(database: Database, runId: string, value: CodeVersion): void {
  const record = JSON.stringify(parseCodeVersion(value)), digest = createHash("sha256").update(record).digest("hex"), now = Date.now();
  database.transaction(() => {
    if (!database.query("SELECT 1 FROM runs WHERE id=?").get(runId)) return;
    database.query("INSERT OR IGNORE INTO code_versions(digest,record,created_at) VALUES(?,?,?)").run(digest, record, now);
    database.query("DELETE FROM run_code_versions WHERE run_id=? AND digest<>?").run(runId, digest);
    database.query("INSERT OR IGNORE INTO run_code_versions(run_id,digest,recorded_at) VALUES(?,?,?)").run(runId, digest, now);
  }).immediate();
}

/** Null when nothing recorded it. It is never guessed from the time of the run. */
export function readRunCode(database: Database, runId: string): CodeVersion | null {
  const row = database.query("SELECT v.record FROM run_code_versions r JOIN code_versions v ON v.digest=r.digest WHERE r.run_id=?").get(runId) as { record: string } | null;
  return row && parseCodeVersion(JSON.parse(row.record));
}

export function codeChangeView({ status, files, unclear, complete }: CodeChange, before: CodeVersion | null, after: CodeVersion | null): CodeChangeView {
  const commit = (version: CodeVersion | null) => version && { commit: version.commit, dirty: version.dirty };
  return { status, files: files.slice(0, MAX_SHOWN), count: files.length, unclear: unclear.length, complete, before: commit(before), after: commit(after) };
}

/** The one version that every run of an experiment used. `mixed` when they differ, because no single list would be true for all of them. */
function experimentCode(database: Database, experiment: Experiment): CodeVersion | "mixed" | null {
  const digests = new Map<string, string>();
  for (const { runId } of experiment.results) {
    const row = database.query("SELECT digest FROM run_code_versions WHERE run_id=?").get(runId) as { digest: string } | null;
    if (!row) return null;
    digests.set(row.digest, runId);
  }
  const versions = [...digests.values()].map(runId => readRunCode(database, runId)!);
  if (!versions.length) return null;
  return versions.slice(1).some(version => compareCode(versions[0], version).status !== "same") ? "mixed" : versions[0];
}
export function compareExperimentCode(database: Database, baseline: Experiment, candidate: Experiment): CodeChangeView {
  const before = experimentCode(database, baseline), after = experimentCode(database, candidate);
  const known = (version: CodeVersion | "mixed" | null) => version === "mixed" ? null : version;
  const view = codeChangeView(compareCode(known(before), known(after)), known(before), known(after));
  return before === "mixed" || after === "mixed" ? { ...view, status: "mixed" } : view;
}
