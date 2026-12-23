import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { bucketEdges, bucketIndex, zoneOffsetMs } from "../stats/time-buckets";
import { sanitizeSnapshotText } from "./snapshot";
import { EVALUATION_LIMITS as L, type Rule, type RuleResult, type StandingCheck, type StandingCheckDraft, type Status } from "./protocol";
import { STANDING_LIMITS as S, type StandingDay, type StandingRun, type StandingTrendDetail } from "./standing-protocol";
import type { StandingOutcome } from "./standing-evaluate";
import { OwnRuns, type RunHead } from "./standing-runs";
import { parseRule } from "./validation";
import { array, boundedText, EvaluationError, fields, object, parseId, parseVersion } from "./validation-primitives";

interface CheckRow { id: string; name: string; agent: string | null; rules: string; enabled: number; revision: number; created_at: number; updated_at: number }
interface StoredResult { marker: string; notFinished?: true; checks: RuleResult[] }

function parseDraft(value: Record<string, unknown>): StandingCheckDraft {
  const name = sanitizeSnapshotText(boundedText(value.name, "name").trim());
  if (name.value === null || name.redacted) throw new EvaluationError("The name looks like it holds a secret or masked text. Choose another name.");
  if (typeof value.enabled !== "boolean") throw new EvaluationError("enabled must be true or false");
  const rules = array(value.rules, "rules", L.MAX_RULES, 1).map(parseRule);
  if (rules.some(rule => rule.kind === "rubric")) throw new EvaluationError("Live checks run on every run, so they cannot use a model. Remove the model check.");
  return { name: name.value, agent: value.agent === null ? null : boundedText(value.agent, "agent", S.MAX_AGENT), rules, enabled: value.enabled };
}
const DRAFT = ["name", "agent", "rules", "enabled"];
export function parseStandingDraft(body: unknown): StandingCheckDraft {
  const value = object(body, "live check");
  fields(value, DRAFT, "live check");
  return parseDraft(value);
}

const toCheck = (row: CheckRow): StandingCheck => ({ id: row.id, name: row.name, agent: row.agent, rules: JSON.parse(row.rules) as Rule[], enabled: !!row.enabled,
  revision: row.revision, createdAt: row.created_at, updatedAt: row.updated_at });
/** After the limit is passed, results are dropped down to this many, so that not every later result has to drop one. */
const KEEP_RESULTS = S.MAX_RESULTS - 100;
const MAX_HEADS = 5000;

export class StandingStore {
  readonly runs: OwnRuns;
  #enabled: StandingCheck[] | null = null;
  #counts = new Map<string, number>();
  constructor(private readonly db: Database, private readonly now: () => number = Date.now) { this.runs = new OwnRuns(db); }

  list(): StandingCheck[] { return (this.db.query("SELECT * FROM standing_checks ORDER BY created_at,id").all() as CheckRow[]).map(toCheck); }
  /** Read once for each change, because every arriving step asks. */
  enabled(): readonly StandingCheck[] { return this.#enabled ??= this.list().filter(check => check.enabled); }
  forget(): void { this.#enabled = null; this.#counts.clear(); }
  forgetRuns(): void { this.forget(); this.runs.forget(); }
  get(id: string): StandingCheck {
    const row = this.db.query("SELECT * FROM standing_checks WHERE id=?").get(id) as CheckRow | null;
    if (!row) throw new EvaluationError("This live check was deleted", 404);
    return toCheck(row);
  }
  create(body: unknown): StandingCheck {
    const draft = parseStandingDraft(body), id = randomUUID(), now = this.now();
    this.db.transaction(() => {
      if (this.list().length >= S.MAX_CHECKS) throw new EvaluationError(`You can have ${S.MAX_CHECKS} live checks. Delete one to add another.`, 409);
      this.db.query("INSERT INTO standing_checks(id,name,agent,rules,enabled,revision,created_at,updated_at) VALUES(?,?,?,?,?,1,?,?)")
        .run(id, draft.name, draft.agent, JSON.stringify(draft.rules), Number(draft.enabled), now, now);
    }).immediate();
    this.#enabled = null;
    return this.get(id);
  }
  /**
   * A change to what is checked starts a revision, and so does turning the check on again: the runs in between were not
   * checked, and one trend across that gap would hide it. `updated_at` is when the check was last started or turned off.
   */
  update(id: string, body: unknown): StandingCheck {
    parseId(id);
    const value = object(body, "live check");
    fields(value, [...DRAFT, "expectedRevision"], "live check");
    const draft = parseDraft(value), expected = parseVersion(value.expectedRevision);
    this.db.transaction(() => {
      const before = this.get(id);
      if (before.revision !== expected) throw new EvaluationError("This live check changed in another window. Reload it before saving.", 409);
      const restarts = before.agent !== draft.agent || JSON.stringify(before.rules) !== JSON.stringify(draft.rules) || draft.enabled && !before.enabled;
      const touched = restarts || draft.enabled !== before.enabled;
      this.db.query("UPDATE standing_checks SET name=?,agent=?,rules=?,enabled=?,revision=?,updated_at=? WHERE id=?")
        .run(draft.name, draft.agent, JSON.stringify(draft.rules), Number(draft.enabled), before.revision + Number(restarts), touched ? this.now() : before.updatedAt, id);
    }).immediate();
    this.#enabled = null;
    return this.get(id);
  }
  delete(id: string): void {
    if (!this.db.query("DELETE FROM standing_checks WHERE id=?").run(parseId(id)).changes) throw new EvaluationError("This live check was deleted", 404);
    this.forget();
  }

  /** `outcomes` holds every enabled check that covers this run. A result of any other check no longer applies to it. */
  save(run: RunHead, outcomes: ReadonlyArray<{ check: StandingCheck; outcome: StandingOutcome }>): void {
    const now = this.now();
    const write = this.db.transaction(() => {
      this.dropResults(run.id);
      for (const { check, outcome } of outcomes) {
        const record: StoredResult = { marker: run.marker, ...(outcome.notFinished ? { notFinished: true as const } : {}), checks: outcome.checks };
        this.db.query("INSERT INTO standing_results(check_id,revision,run_id,run_updated_at,status,record,checked_at) VALUES(?,?,?,?,?,?,?)")
          .run(check.id, check.revision, run.id, run.updatedAt, outcome.status, JSON.stringify(record), now);
        const count = (this.#counts.get(check.id) ?? this.#count(check.id) - 1) + 1;
        this.#counts.set(check.id, count > S.MAX_RESULTS ? this.#prune(check.id) : count);
      }
    });
    try { write.immediate(); } catch (error) { this.#counts.clear(); throw error; }
  }
  #count(id: string): number { return (this.db.query("SELECT count(*) n FROM standing_results WHERE check_id=?").get(id) as { n: number }).n; }
  #prune(id: string): number {
    this.db.query("DELETE FROM standing_results WHERE rowid IN (SELECT rowid FROM standing_results WHERE check_id=? ORDER BY checked_at DESC,rowid DESC LIMIT -1 OFFSET ?)").run(id, KEEP_RESULTS);
    return this.#count(id);
  }
  /** For a run whose steps changed after it was checked. No result is better than an outdated pass. */
  dropResults(runId: string): void {
    for (const { id } of this.db.query("SELECT check_id id FROM standing_results WHERE run_id=?").all(runId) as Array<{ id: string }>) {
      const count = this.#counts.get(id);
      if (count !== undefined) this.#counts.set(id, count - 1);
    }
    this.db.query("DELETE FROM standing_results WHERE run_id=?").run(runId);
  }

  /** Runs that ended or changed while the daemon was not looking, newest first. */
  outdated(): string[] {
    const checks = this.enabled();
    if (!checks.length) return [];
    const since = Math.min(...checks.map(check => check.updatedAt));
    const heads = this.runs.select("r.last_updated_at>=? OR EXISTS(SELECT 1 FROM standing_results s WHERE s.run_id=r.id)", [since], MAX_HEADS);
    const results = this.db.query("SELECT check_id id,revision,json_extract(record,'$.marker') marker FROM standing_results WHERE run_id=?");
    return heads.filter(run => {
      const saved = results.all(run.id) as Array<{ id: string; revision: number; marker: string }>;
      return saved.some(item => item.marker !== run.marker)
        || checks.some(check => run.updatedAt >= check.updatedAt && (check.agent === null || check.agent === run.agent) && !saved.some(item => item.id === check.id && item.revision === check.revision));
    }).map(run => run.id);
  }

  /** `queued` runs have steps that no result covers yet, so any result they have is left out. */
  trend(id: string, days: number, timeZone: string, queued: readonly string[], now = this.now()): StandingTrendDetail {
    return this.db.transaction(() => {
      const check = this.get(id), pending = JSON.stringify(queued), waitingIds = new Set(queued);
      const edges = bucketEdges(dayStart(now, days, timeZone), now + 1, 86_400_000, { timeZone });
      const from = edges[0], buckets: StandingDay[] = edges.slice(0, -1).map(start => ({ day: localDay(start, timeZone), start, pass: 0, fail: 0, inconclusive: 0, missed: 0 }));
      // A clock that runs ahead must not hide a run.
      const bucket = (startedAt: number) => buckets[startedAt >= edges[edges.length - 1] ? buckets.length - 1 : bucketIndex(edges, startedAt)];
      const kept = this.db.query("SELECT count(*) retained,min(checked_at) oldest FROM standing_results WHERE check_id=?").get(id) as { retained: number; oldest: number | null };
      const rows = this.db.query(`SELECT s.status,s.revision,r.started_at startedAt,json_extract(s.record,'$.notFinished') notFinished FROM standing_results s JOIN runs r ON r.id=s.run_id
        WHERE s.check_id=? AND r.started_at>=? AND s.run_id NOT IN (SELECT value FROM json_each(?))`).all(id, from, pending) as Array<{ status: Status; revision: number; startedAt: number; notFinished: number | null }>;
      let earlier = 0, notFinished = 0, missed = 0, waiting = 0, unknownAgent = 0;
      for (const row of rows) {
        if (row.revision !== check.revision) { earlier++; continue; }
        bucket(row.startedAt)[row.status]++;
        if (row.notFinished) notFinished++;
      }
      for (const run of this.#withoutResult(check, from, pending, kept.retained >= KEEP_RESULTS)) {
        if (check.agent !== null && run.agent !== check.agent) {
          if (run.agent === null && !run.finished && !waitingIds.has(run.id)) unknownAgent++;
        } else if (waitingIds.has(run.id)) waiting++;
        else { bucket(run.startedAt).missed++; missed++; }
      }
      return { checkId: id, revision: check.revision, from, to: now, retained: kept.retained, oldestRetainedAt: kept.oldest, waiting, missed, days: buckets,
        recent: this.#recent(check, from, pending, false), recentFailures: this.#recent(check, from, pending, true), notFinished, unknownAgent,
        changedAt: check.enabled && check.revision > 1 ? check.updatedAt : null, earlier };
    })();
  }
  #withoutResult(check: StandingCheck, from: number, pending: string, dropped: boolean): RunHead[] {
    const first = this.db.query("SELECT min(run_updated_at) at FROM standing_results WHERE check_id=? AND revision=?").get(check.id, check.revision) as { at: number | null };
    // Turning a check off overwrites when it started, and dropped results are not missed runs. The oldest result left stands for both.
    const since = check.enabled && !dropped ? check.updatedAt : Math.max(first.at ?? Infinity, check.enabled ? check.updatedAt : 0);
    const until = check.enabled ? Number.MAX_SAFE_INTEGER : check.updatedAt;
    return this.runs.select(`r.id IN (SELECT value FROM json_each(?)) AND ? OR r.last_updated_at>=? AND r.last_updated_at<=? AND r.started_at>=?
      AND NOT EXISTS(SELECT 1 FROM standing_results s WHERE s.check_id=? AND s.revision=? AND s.run_id=r.id)`,
    [pending, Number(check.enabled), Number.isFinite(since) ? since : Number.MAX_SAFE_INTEGER, until, from, check.id, check.revision], MAX_HEADS);
  }
  #recent(check: StandingCheck, from: number, pending: string, failuresOnly: boolean): StandingRun[] {
    const rows = this.db.query(`SELECT s.run_id runId,s.status,s.checked_at checkedAt,s.record,r.started_at startedAt,substr(coalesce(nullif(trim(r.display_name),''),nullif(trim(r.event_name),''),nullif(trim(r.name),''),substr(r.id,1,12)),1,200) runName
      FROM standing_results s JOIN runs r ON r.id=s.run_id WHERE s.check_id=? AND s.revision=? AND r.started_at>=? AND (s.status='fail' OR NOT ?)
      AND s.run_id NOT IN (SELECT value FROM json_each(?)) ORDER BY r.started_at DESC,s.run_id LIMIT 20`).all(check.id, check.revision, from, Number(failuresOnly), pending) as Array<Omit<StandingRun, "checks" | "notFinished"> & { record: string }>;
    return rows.map(({ record, ...row }) => { const saved = JSON.parse(record) as StoredResult; return { ...row, notFinished: !!saved.notFinished, checks: saved.checks }; });
  }
}

function dayStart(now: number, days: number, timeZone: string): number {
  // Midday, so that neither a 23-hour nor a 25-hour day moves the date.
  const [today] = bucketEdges(now, now + 1, 86_400_000, { timeZone });
  return bucketEdges(today + 43_200_000 - (days - 1) * 86_400_000, today, 86_400_000, { timeZone })[0];
}
const localDay = (instant: number, timeZone: string) => new Date(instant + zoneOffsetMs(timeZone, instant)).toISOString().slice(0, 10);
