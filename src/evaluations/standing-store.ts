import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { bucketEdges, bucketIndex, zoneOffsetMs } from "../stats/time-buckets";
import { sanitizeSnapshotText } from "./snapshot";
import { EVALUATION_LIMITS as L, type LiveJudging, type RuleResult, type StandingCheck, type StandingCheckDraft, type StandingRule, type Status } from "./protocol";
import { STANDING_LIMITS as S, type StandingCheckView, type StandingDay, type StandingRun, type StandingTrendDetail } from "./standing-protocol";
import { CALLS_PER_RUN } from "./run-review/judge";
import { reviewRule } from "./run-review/questions";
import type { StandingOutcome } from "./standing-evaluate";
import { OwnRuns, type RunHead } from "./standing-runs";
import { assertPriced } from "./judge-consent";
import { parseJudgeConsent, parseRule } from "./validation";
import { array, boundedText, EvaluationError, fields, object, parseId, parseVersion } from "./validation-primitives";

interface CheckRow { id: string; name: string; agent: string | null; rules: string; judging: string | null; enabled: number; revision: number; created_at: number; updated_at: number }
interface StoredResult { writes: number; notFinished?: true; checks: RuleResult[] }
/** Why a run has no result: the check never got to it, or it never ended and never said which agent it belongs to. */
type Unchecked = "missed" | "unknownAgent";

function parseRules(value: unknown): StandingRule[] {
  const rules = array(value, "rules", L.MAX_RULES, 1).map(raw => object(raw, "rule"));
  if (!rules.some(rule => rule.kind === "review")) return rules.map(parseRule);
  if (rules.length > 1) throw new EvaluationError("A live check that reviews every new run has no other checks. Make a second live check for them.");
  const [{ askModel }] = rules;
  fields(rules[0], ["kind", "askModel"], "review");
  if (typeof askModel !== "boolean") throw new EvaluationError("askModel must be true or false");
  return [{ kind: "review", askModel }];
}
function parseDraft(value: Record<string, unknown>): StandingCheckDraft {
  const name = sanitizeSnapshotText(boundedText(value.name, "name").trim());
  if (name.value === null || name.redacted) throw new EvaluationError("The name looks like it holds a secret or masked text. Choose another name.");
  if (typeof value.enabled !== "boolean") throw new EvaluationError("enabled must be true or false");
  const rules = parseRules(value.rules), review = rules.some(rule => rule.kind === "review" && rule.askModel);
  const rubrics = review ? [reviewRule("results")] : rules.filter(rule => rule.kind === "rubric");
  if (rubrics.length && value.judging === undefined) throw new EvaluationError("A live check that asks a model needs a share of the runs and a limit for each day.");
  if (!rubrics.length && value.judging !== undefined) throw new EvaluationError("Only a live check that asks a model has a limit for each day.");
  if (rubrics.some(rule => rule.evidence?.expectedAnswer)) throw new EvaluationError("New runs have no expected answer, so a live check cannot show one to the judge.");
  assertPriced(rubrics);
  const judging = rubrics.length ? parseJudging(value.judging) : undefined;
  if (review && judging!.maxCallsPerDay < CALLS_PER_RUN) throw new EvaluationError(`One run needs up to ${CALLS_PER_RUN} calls, because the model is asked again when it reports a problem. Allow at least that many for each day.`);
  if (judging && judging.maxCallsPerDay < rubrics.length) throw new EvaluationError(`One run needs ${rubrics.length} calls, one for each model check. Allow at least that many for each day.`);
  return { name: name.value, agent: value.agent === null ? null : boundedText(value.agent, "agent", S.MAX_AGENT).trim(), rules, enabled: value.enabled, ...(judging ? { judging } : {}) };
}
function parseJudging(raw: unknown): LiveJudging {
  const value = object(raw, "judging"); fields(value, ["samplePercent", "maxCallsPerDay", "maxCostUsdPerDay"], "judging");
  const { samplePercent, maxCallsPerDay, maxCostUsdPerDay } = value;
  if (typeof samplePercent !== "number" || !Number.isInteger(samplePercent) || samplePercent < 1 || samplePercent > 100) throw new EvaluationError("The share of the runs must be a whole number from 1 to 100 percent.");
  const { maxCalls, maxCostUsd } = parseJudgeConsent({ maxCalls: maxCallsPerDay, maxCostUsd: maxCostUsdPerDay });
  return { samplePercent, maxCallsPerDay: maxCalls, maxCostUsdPerDay: maxCostUsd };
}
const DRAFT = ["name", "agent", "rules", "enabled", "judging"];
export function parseStandingDraft(body: unknown): StandingCheckDraft {
  const value = object(body, "live check");
  fields(value, DRAFT, "live check");
  return parseDraft(value);
}

const storedJudging = ({ judging }: StandingCheckDraft) => judging ? JSON.stringify(judging) : null;
const toCheck = (row: CheckRow): StandingCheckView => ({ tag: createHash("sha256").update(JSON.stringify([row.name, row.agent, row.rules, row.enabled, row.revision, ...(row.judging === null ? [] : [row.judging])])).digest("hex").slice(0, 16), id: row.id, name: row.name, agent: row.agent, rules: JSON.parse(row.rules) as StandingRule[], enabled: !!row.enabled, ...(row.judging === null ? {} : { judging: JSON.parse(row.judging) as LiveJudging }),
  revision: row.revision, createdAt: row.created_at, updatedAt: row.updated_at });
/** After the limit is passed, results are dropped down to this many, so that not every later result has to drop one. */
const KEEP_RESULTS = S.MAX_RESULTS - 100;
/** A result counts only while it was made from every step that the run has now. */
const CURRENT_SQL = "json_extract(s.record,'$.writes')=a.writes";

export class StandingStore {
  readonly runs: OwnRuns;
  #enabled: StandingCheck[] | null = null;
  #counts = new Map<string, number>();
  constructor(private readonly db: Database, private readonly now: () => number = Date.now) { this.runs = new OwnRuns(db); }

  list(): StandingCheckView[] { return (this.db.query("SELECT * FROM standing_checks ORDER BY created_at,id").all() as CheckRow[]).map(toCheck); }
  /** Read once for each change, because every arriving step asks. */
  enabled(): readonly StandingCheck[] { return this.#enabled ??= this.list().filter(check => check.enabled); }
  forget(): void { this.#enabled = null; this.#counts.clear(); this.#shared = null; }
  forgetRuns(): void { this.forget(); this.runs.forget(); }
  get(id: string): StandingCheckView {
    const row = this.db.query("SELECT * FROM standing_checks WHERE id=?").get(id) as CheckRow | null;
    if (!row) throw new EvaluationError("This live check was deleted", 404);
    return toCheck(row);
  }
  create(body: unknown): StandingCheckView {
    const draft = parseStandingDraft(body), id = randomUUID(), now = this.now();
    this.db.transaction(() => {
      if (this.list().length >= S.MAX_CHECKS) throw new EvaluationError(`You can have ${S.MAX_CHECKS} live checks. Delete one to add another.`, 409);
      this.db.query("INSERT INTO standing_checks(id,name,agent,rules,judging,enabled,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,1,?,?)")
        .run(id, draft.name, draft.agent, JSON.stringify(draft.rules), storedJudging(draft), Number(draft.enabled), now, now);
    }).immediate();
    this.#enabled = null;
    return this.get(id);
  }
  /**
   * A change to what is checked starts a revision, and so does turning the check on again: the runs in between were not
   * checked, and one trend across that gap would hide it. `updated_at` is when the check was last started or turned off.
   */
  update(id: string, body: unknown): StandingCheckView {
    parseId(id);
    const value = object(body, "live check");
    fields(value, [...DRAFT, "expectedRevision", "expectedTag"], "live check");
    const draft = parseDraft(value), expected = parseVersion(value.expectedRevision);
    this.db.transaction(() => {
      const before = this.get(id);
      if (before.revision !== expected || value.expectedTag !== undefined && value.expectedTag !== before.tag) throw new EvaluationError("This live check changed in another window. Close this and open it again to see the change.", 409);
      const restarts = before.agent !== draft.agent || JSON.stringify(before.rules) !== JSON.stringify(draft.rules) || before.judging?.samplePercent !== draft.judging?.samplePercent || draft.enabled && !before.enabled;
      if (before.enabled && !draft.enabled) this.#settle(before);
      const touched = restarts || draft.enabled !== before.enabled;
      this.db.query("UPDATE standing_checks SET name=?,agent=?,rules=?,judging=?,enabled=?,revision=?,updated_at=? WHERE id=?")
        .run(draft.name, draft.agent, JSON.stringify(draft.rules), storedJudging(draft), Number(draft.enabled), before.revision + Number(restarts), touched ? this.now() : before.updatedAt, id);
    }).immediate();
    this.#enabled = null;
    return this.get(id);
  }
  delete(id: string): void {
    if (!this.db.query("DELETE FROM standing_checks WHERE id=?").run(parseId(id)).changes) throw new EvaluationError("This live check was deleted", 404);
    this.forget();
  }

  /** Turning a check off would lose the runs it did not get to, so they are written down. No page looks back further than this does. */
  #settle(check: StandingCheck): void {
    const runs = this.#unchecked(Math.max(check.updatedAt, this.now() - (S.MAX_DAYS + 1) * 86_400_000), []);
    // A run with an older result keeps that. It is counted as outdated.
    const write = this.db.query(`INSERT OR REPLACE INTO standing_unchecked(check_id,revision,run_id,reason) SELECT ?1,?2,value,?3 FROM json_each(?4)
      WHERE NOT EXISTS(SELECT 1 FROM standing_results WHERE check_id=?1 AND revision=?2 AND run_id=value)`);
    for (const reason of ["missed", "unknownAgent"] as const) write.run(check.id, check.revision, reason, JSON.stringify(runs.filter(run => whyUnchecked(check, run) === reason).map(run => run.id)));
  }
  /** Writes what every enabled check says about this run. One that no longer covers the run loses its result. A check that is off keeps its own. `asking` holds the checks that wait for a model. */
  save(run: RunHead, outcomes: ReadonlyMap<string, StandingOutcome>, asking: ReadonlySet<string> = new Set()): void {
    const write = this.db.transaction(() => {
      for (const check of this.enabled()) {
        this.#write(run, check, outcomes.get(check.id) ?? null);
        this.db.query("DELETE FROM standing_unchecked WHERE check_id=? AND run_id=?").run(check.id, run.id);
        if (asking.has(check.id)) this.db.query("INSERT INTO standing_unchecked(check_id,revision,run_id,reason) VALUES(?,?,?,'missed')").run(check.id, check.revision, run.id);
        else if (whyUnchecked(check, run) === "unknownAgent") this.db.query("INSERT INTO standing_unchecked(check_id,revision,run_id,reason) VALUES(?,?,?,'unknownAgent')").run(check.id, check.revision, run.id);
      }
      this.db.query("UPDATE run_arrivals SET checked_writes=? WHERE run_id=?").run(run.writes, run.id);
    });
    try { write.immediate(); } catch (error) { this.#counts.clear(); throw error; }
  }
  /** Keeps the answer of a model, unless the run or the check has changed since it was asked. */
  saveJudged(run: RunHead, check: StandingCheck, outcome: StandingOutcome): void {
    const write = this.db.transaction(() => {
      const current = this.db.query("SELECT 1 FROM standing_checks c JOIN run_arrivals a ON a.run_id=? AND a.writes=? WHERE c.id=? AND c.revision=? AND c.enabled=1").get(run.id, run.writes, check.id, check.revision);
      if (!current) return;
      this.#write(run, check, outcome);
      this.db.query("DELETE FROM standing_unchecked WHERE check_id=? AND run_id=?").run(check.id, run.id);
    });
    try { write.immediate(); } catch (error) { this.#counts.clear(); throw error; }
  }
  /** The calls to a local model whose answers are saved. The ledger holds only calls that cost money. */
  localCalls(id: string, since: number): number {
    return (this.db.query(`SELECT count(*) n FROM standing_results s,json_each(s.record,'$.checks') c WHERE s.check_id=? AND s.checked_at>=?
      AND json_extract(c.value,'$.sent')=1 AND json_extract(c.value,'$.expected.provider')='local'`).get(id, since) as { n: number }).n;
  }
  /** Runs that still wait for a model after a restart. The limits are per day, so older ones stay missed. */
  unasked(since: number): Array<{ check: StandingCheck; run: RunHead }> {
    return this.enabled().filter(check => check.judging).flatMap(check => this.runs.select("a.writes=a.checked_writes AND a.last_at>=? AND r.id IN (SELECT run_id FROM standing_unchecked WHERE check_id=? AND revision=? AND reason='missed')", [since, check.id, check.revision])
      .filter(run => covers(check, run)).slice(0, S.MAX_RECOVERED).map(run => ({ check, run })));
  }
  #write(run: RunHead, check: StandingCheck, outcome: StandingOutcome | null): void {
    let count = this.#counts.get(check.id) ?? this.#count(check.id);
    count -= this.db.query("DELETE FROM standing_results WHERE check_id=? AND run_id=?").run(check.id, run.id).changes;
    if (outcome) {
      const record: StoredResult = { writes: run.writes, ...(outcome.notFinished ? { notFinished: true as const } : {}), checks: outcome.checks };
      this.db.query("INSERT INTO standing_results(check_id,revision,run_id,run_updated_at,status,record,checked_at) VALUES(?,?,?,?,?,?,?)")
        .run(check.id, check.revision, run.id, run.updatedAt, outcome.status, JSON.stringify(record), this.now());
      count++;
    }
    this.#counts.set(check.id, count > S.MAX_RESULTS ? this.#prune(check.id) : count);
  }
  #count(id: string): number { return (this.db.query("SELECT count(*) n FROM standing_results WHERE check_id=?").get(id) as { n: number }).n; }
  #prune(id: string): number {
    this.db.query("DELETE FROM standing_results WHERE rowid IN (SELECT rowid FROM standing_results WHERE check_id=? ORDER BY checked_at DESC,rowid DESC LIMIT -1 OFFSET ?)").run(id, KEEP_RESULTS);
    return this.#count(id);
  }

  /** Runs with steps that no check has seen. Whatever stopped a run from being checked, it stays here until it is. */
  #unchecked(since: number, queued: readonly string[]): RunHead[] {
    return this.runs.select("a.run_id IN (SELECT run_id FROM run_arrivals WHERE writes<>checked_writes AND last_at>=? UNION SELECT value FROM json_each(?))", [since, JSON.stringify(queued)]);
  }
  /** What has to be checked after a start, the run that arrived last first. */
  outdated(): RunHead[] {
    const checks = this.enabled();
    return checks.length ? this.#unchecked(Math.min(...checks.map(check => check.updatedAt)), []).sort((a, b) => b.arrivedAt - a.arrivedAt) : [];
  }

  /** `queued` runs have steps that no result covers yet. */
  trend(id: string, days: number, timeZone: string, queued: readonly string[], asking: ReadonlySet<string> = new Set(), now = this.now()): StandingTrendDetail {
    return this.db.transaction(() => {
      const check = this.get(id), waitingIds = new Set(queued);
      const edges = bucketEdges(dayStart(now, days, timeZone), now + 1, 86_400_000, { timeZone });
      const from = edges[0], buckets: StandingDay[] = edges.slice(0, -1).map(start => ({ day: localDay(start, timeZone), start, pass: 0, fail: 0, inconclusive: 0, missed: 0 }));
      // A clock that runs ahead must not hide a run. One that is dated before the period is counted apart.
      const bucket = (startedAt: number) => startedAt < from ? null : buckets[startedAt >= edges[edges.length - 1] ? buckets.length - 1 : bucketIndex(edges, startedAt)];
      const kept = this.db.query("SELECT count(*) retained,min(checked_at) oldest FROM standing_results WHERE check_id=?").get(id) as { retained: number; oldest: number | null };
      const rows = this.db.query(`SELECT s.run_id runId,s.status,s.revision,r.started_at startedAt,json_extract(s.record,'$.notFinished') notFinished,${CURRENT_SQL} current
        FROM standing_results s JOIN runs r ON r.id=s.run_id JOIN run_arrivals a ON a.run_id=s.run_id WHERE s.check_id=? AND (r.started_at>=? OR s.checked_at>=?)`)
        .all(id, from, from) as Array<{ runId: string; status: Status; revision: number; startedAt: number; notFinished: number | null; current: number }>;
      let earlier = 0, notFinished = 0, missed = 0, waiting = 0, unknownAgent = 0, outdated = 0, datedEarlier = 0;
      const miss = (startedAt: number) => { const day = bucket(startedAt); if (day) { day.missed++; missed++; } else datedEarlier++; };
      for (const row of rows) {
        if (row.revision !== check.revision) { earlier++; continue; }
        // While the check is on, the same run is found again below, as waiting or missed.
        if (!row.current) { if (!check.enabled) outdated++; continue; }
        const day = bucket(row.startedAt);
        if (!day) { datedEarlier++; continue; }
        day[row.status]++;
        if (row.notFinished) notFinished++;
      }
      // While the check is on, a run with new steps is found again below. Without it, the run may have named its agent since.
      const noted = this.db.query(`SELECT u.run_id runId,u.reason,r.started_at startedAt FROM standing_unchecked u JOIN runs r ON r.id=u.run_id JOIN run_arrivals a ON a.run_id=u.run_id
        WHERE u.check_id=? AND u.revision=? AND (r.started_at>=? OR a.last_at>=?) AND NOT (? AND a.writes<>a.checked_writes)`).all(id, check.revision, from, from, Number(check.enabled)) as Array<{ runId: string; reason: Unchecked; startedAt: number }>;
      for (const { runId, reason, startedAt } of noted) if (reason === "missed") { if (asking.has(runId)) waiting++; else miss(startedAt); }
      const unclaimed = noted.filter(({ reason }) => reason === "unknownAgent").map(({ runId }) => runId);
      if (unclaimed.length) for (const run of this.runs.select("r.id IN (SELECT value FROM json_each(?))", [JSON.stringify(unclaimed)])) {
        const reason = whyUnchecked(check, run);
        if (reason === "unknownAgent") unknownAgent++; else if (reason === "missed") miss(run.startedAt);
      }
      if (check.enabled) for (const run of this.#uncheckedNow(queued)) {
        const isQueued = waitingIds.has(run.id), reason = whyUnchecked(check, run);
        if (!reason || !isQueued && run.arrivedAt < check.updatedAt || run.arrivedAt < from) continue;
        if (reason === "unknownAgent") unknownAgent++;
        else if (isQueued) waiting++;
        else miss(run.startedAt);
      }
      return { checkId: id, revision: check.revision, from, to: now, retained: kept.retained, oldestRetainedAt: kept.oldest, waiting, missed, days: buckets,
        recent: this.#recent(check, from, false), recentFailures: this.#recent(check, from, true), notFinished, unknownAgent, outdated, datedEarlier,
        changedAt: check.enabled && check.revision > 1 ? check.updatedAt : null, earlier };
    })();
  }
  #shared: { changes: string; queued: string; runs: RunHead[] } | null = null;
  /** Every card on the page asks for the same runs, so they are read once until something is written. */
  #uncheckedNow(queued: readonly string[]): RunHead[] {
    const { changes } = this.db.query("SELECT total_changes()||':'||data_version changes FROM pragma_data_version").get() as { changes: string }, key = queued.join();
    if (this.#shared?.changes !== changes || this.#shared.queued !== key) {
      this.#shared = { changes, queued: key, runs: this.#unchecked(Math.min(...this.enabled().map(check => check.updatedAt)), queued) };
    }
    return this.#shared.runs;
  }
  #recent(check: StandingCheck, from: number, failuresOnly: boolean): StandingRun[] {
    const rows = this.db.query(`SELECT s.run_id runId,s.status,s.checked_at checkedAt,s.record,r.started_at startedAt,substr(coalesce(nullif(trim(r.display_name),''),nullif(trim(r.event_name),''),nullif(trim(r.name),''),substr(r.id,1,12)),1,200) runName
      FROM standing_results s JOIN runs r ON r.id=s.run_id JOIN run_arrivals a ON a.run_id=s.run_id WHERE s.check_id=? AND s.revision=? AND r.started_at>=? AND (s.status='fail' OR NOT ?)
      AND ${CURRENT_SQL} ORDER BY r.started_at DESC,s.run_id LIMIT 20`).all(check.id, check.revision, from, Number(failuresOnly)) as Array<Omit<StandingRun, "checks" | "notFinished"> & { record: string }>;
    return rows.map(({ record, ...row }) => { const saved = JSON.parse(record) as StoredResult; return { ...row, notFinished: !!saved.notFinished, checks: saved.checks }; });
  }
}

type Scope = Pick<StandingCheckDraft, "agent" | "judging"> & { id?: string };
/** The same run is always in or out, so a run with late steps is not drawn again. It decides about the whole check: with failures of every run and passes of only some, the numbers would be wrong. */
const sampled = ({ id, judging }: Scope, run: Pick<RunHead, "id">): boolean => !judging || !id || createHash("sha256").update(`${id}:${run.id}`).digest().readUInt32BE() / 2 ** 32 * 100 < judging.samplePercent;
/** Whether a run is one of those that a check is about. */
export const covers = (check: Scope, run: Pick<RunHead, "id" | "agent">): boolean => (check.agent === null || check.agent === run.agent) && sampled(check, run);
const whyUnchecked = (check: Scope, run: RunHead): Unchecked | null => !sampled(check, run) ? null : covers(check, run) ? "missed" : run.agent === null && !run.finished ? "unknownAgent" : null;
function dayStart(now: number, days: number, timeZone: string): number {
  // Midday, so that neither a 23-hour nor a 25-hour day moves the date.
  const [today] = bucketEdges(now, now + 1, 86_400_000, { timeZone });
  return bucketEdges(today + 43_200_000 - (days - 1) * 86_400_000, today, 86_400_000, { timeZone })[0];
}
export const localDay = (instant: number, timeZone: string) => new Date(instant + zoneOffsetMs(timeZone, instant)).toISOString().slice(0, 10);
