import type { CapturedAgentDefinitions } from "../agent-definitions-protocol";
import type { SchemaVerdict } from "./json-schema";
/** Versioned evaluation contracts. Independent implementation of the documented research concepts. */
export const EVALUATION_VERSION = 1 as const;
export const SNAPSHOT_VERSION = 1 as const;
export const UNAVAILABLE_EVIDENCE = /\[(?:REDACTED|TRUNCATED|UNSERIALIZABLE|CIRCULAR|UNAVAILABLE)\]|__REDACTED__/i;
export const EVALUATION_LIMITS = {
  MAX_SPANS: 5000, MAX_TRACE_DEPTH: 128, MAX_PAYLOAD_BYTES: 64 * 1024, MAX_ACQUIRED_PAYLOAD_BYTES: 32 * 1024 * 1024, MAX_DATASETS: 50, MAX_REVISIONS: 200, MAX_REVISION_BYTES: 32 * 1024 * 1024,
  MAX_CASES: 50, MAX_RULES: 8, MAX_TAGS: 8, MAX_NAME: 128, MAX_UNRECORDED_TOOLS: 20, MAX_MENTIONED_BYTES: 8 * 1024, MAX_EXPECTED: 4096,
  MAX_RUBRIC: 2000, MAX_NOTE: 2000, MAX_REQUEST: 2 * 1024 * 1024, MAX_SNAPSHOT: 64 * 1024, MAX_SNAPSHOT_WITH_RESULTS: 128 * 1024,
  MAX_TEXT_BYTES: 16 * 1024, MAX_FROZEN_EXPERIMENT: 3 * 1024 * 1024, MAX_RESULT_BYTES: 2048,
  MAX_TOOL_ARGUMENT_BYTES: 8 * 1024, MAX_TOOL_ARGUMENT_TOTAL_BYTES: 16 * 1024,
  MAX_EXPERIMENT: 4 * 1024 * 1024, MAX_EXPERIMENTS: 200, MAX_REVIEWS: 1000,
  MAX_ACTIVE_JOBS: 2, MAX_REASON: 512, MAX_JUDGE_RESPONSE_BYTES: 64 * 1024, JUDGE_TIMEOUT_MS: 30_000,
  MAX_EXPECTED_CALLS: 20, MAX_TOOL_RESULT_BYTES: 16 * 1024, MAX_TOOL_RESULT_TOTAL_BYTES: 64 * 1024, MAX_EARLIER_TEXT_BYTES: 16 * 1024, MAX_REPORTED_CHECKS: 32,
  MAX_REQUIREMENTS: 6, MAX_REQUIREMENT: 240, MAX_JUDGE_CALLS: 400, MAX_JUDGE_COST_USD: 5, MAX_BASELINE_NOTE: 2000,
} as const;
export type Status = "pass" | "fail" | "inconclusive";
export type BudgetMetric = "inputTokens" | "outputTokens" | "totalTokens" | "durationMs" | "costUsd" | "toolCalls";
/** Arguments are compared as JSON values. `ignore` holds own-property dot paths removed from both sides first. In a list, `*` means every entry. */
export interface CallExpectation {
  name: string;
  args?: { match: "exact" | "partial"; value: unknown; ignore?: string[] };
  /** Only a call that did not fail counts. It needs a readable result, because many tools return an error as an ordinary one. */
  succeeded?: true;
}
/** `same` compares order. `any` finds a one-to-one pairing. `extra: "allow"` tolerates calls that are not listed. */
export interface CallsRule { kind: "calls"; order: "same" | "any"; extra: "forbid" | "allow"; calls: CallExpectation[] }

export type JsonSource =
  /** Without `inText` the whole response must be JSON. With it, one JSON value may stand in a code block or between words. */
  | { in: "responseJson"; path: string; inText?: true }
  | { in: "toolArgument" | "toolResult"; tool: string; path: string; calls: "any" | "every" | "last" };
export type ValueSource = { in: "response" } | JsonSource;

export type ValueTest =
  | { is: "equals"; value: unknown }
  | { is: "oneOf"; values: unknown[] }
  /** With `wholeWords`, "4" is not found in "14" or "4.5". With `ignoreTypography`, curly quotes and dashes equal the plain ones. */
  | { is: "contains" | "notContains"; text: string; ignoreCase?: true; wholeWords?: true; ignoreTypography?: true }
  | { is: "startsWith" | "endsWith"; text: string; ignoreCase?: true; ignoreTypography?: true }
  | { is: "containsAny"; texts: string[]; ignoreCase?: true; wholeWords?: true; ignoreTypography?: true }
  | { is: "pattern"; pattern: string; ignoreCase?: true }
  /** `min` is a percentage. It counts common words in the same order, so two texts can be close and still say the opposite. */
  | { is: "similar"; text: string; min: number }
  | { is: "atLeast" | "atMost"; number: number }
  | { is: "between"; min: number; max: number }
  | { is: "length"; min?: number; max?: number }
  | { is: "type"; type: "string" | "number" | "integer" | "boolean" | "null" | "array" | "object" }
  | { is: "exists" };
export interface ValueRule { kind: "value"; from: ValueSource; test: ValueTest }

interface ShapeOptions { optional?: true; nullable?: true }
export type Shape = ShapeOptions & (
  | { type: "string" | "number" | "integer" | "boolean" | "null" | "any"; oneOf?: Array<string | number | boolean | null> }
  | { type: "object"; fields: { [name: string]: Shape }; extra?: "forbid" }
  | { type: "array"; items: Shape; minItems?: number; maxItems?: number });
export interface ShapeRule { kind: "shape"; from: JsonSource; shape: Shape }

/** At least one bound is required. `tool` is accepted only for the tool measures. `sameCalls` is the most calls of one tool with the same input, and takes only a maximum. */
export interface LimitRule {
  kind: "limit"; measure: "modelCalls" | "toolCalls" | "sameCalls" | "toolTimeTotalMs" | "toolTimeSlowestMs";
  tool?: string; min?: number; max?: number;
}
/** Every call of the tool, or of any tool, has an input that fits what the model was told about it. */
export interface ToolInputRule { kind: "toolInput"; tool?: string }
export interface ReportedRule { kind: "reported"; name: string; minScore?: number; checkerVersion?: string }
/** A rule without `evidence`, `requirements` or `local` is byte-identical to one saved before they existed. */
export interface RubricRule {
  kind: "rubric"; provider: "openai" | "anthropic" | "local"; model: string; rubric: string; threshold: number;
  evidence?: { toolPath?: true; toolResults?: true; expectedAnswer?: true };
  /** When present, only these are judged, and `rubric` is just a name for the check. */
  requirements?: Array<{ id: string; text: string }>;
  /** Left out, a reasoning model uses medium. */
  reasoning?: "low";
}
export type NewCodeRule = CallsRule | ValueRule | ShapeRule | LimitRule | ToolInputRule | ReportedRule;
export type Rule =
  | { kind: "output"; operation: "equals" | "contains" | "notContains"; value: string }
  | { kind: "json" }
  | { kind: "jsonPath"; path: string; equals: unknown }
  | { kind: "tools"; operation: "required" | "forbidden" | "sequence" | "allowed" | "unordered" | "exact"; names: string[] }
  | { kind: "toolCount"; name: string; groupBy: string; max: number }
  | { kind: "toolArgument"; name: string; path: string; equals: unknown; match: "any" | "all" }
  | { kind: "budget"; metric: BudgetMetric; max: number }
  | { kind: "errors"; max: number }
  | RubricRule | NewCodeRule;
/**
 * Provider usage for one model-judge request. Present only when a request may have reached the provider; a token
 * field or costUsd is null when the provider did not report it or the model has no frozen rate, never 0 as a stand-in.
 */
export interface JudgeUsage {
  provider: "openai" | "anthropic"; model: string; responseModel: string | null;
  inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; cacheWriteTokens: number | null; reasoningTokens: number | null;
  costUsd: number | null; rateRevision: string | null; costUnavailableReason: string | null;
}
/** Sum of known judge usage across an experiment. Experiments frozen before usage recording have no judgeSpend. */
export interface JudgeSpend {
  calls: number; costKnownCalls: number; costUnavailableCalls: number; costUsd: number | null;
  inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; cacheWriteTokens: number | null; reasoningTokens: number | null;
}
export interface RuleResult {
  status: Status; source: "code" | "llm"; evaluatorVersion: string; score: number | null;
  reason: string; actual: unknown; expected: unknown; spanIds: string[]; redacted: boolean; truncated: boolean;
  usage?: JudgeUsage;
  /** A request left for a judge, also when no usable answer came back. Older scores have only `usage`. */
  sent?: true;
  /** `spanId` is the step the judge cited, mapped and checked by the daemon. */
  requirements?: Array<{ id: string; met: "yes" | "no" | "unknown"; note?: string; spanId?: string }>;
  judgeKey?: string;
  reusedFrom?: { experimentId: string; judgedAt: number };
}
export interface PayloadUnavailable { input: boolean; output: boolean; attributes: boolean; otlpEvidence?: boolean }
/** Exact stored identities with acquisition-time payload withholding. No coalesced display metrics. */
export interface SnapshotRun {
  id: string; name?: string | null; display_name?: string | null; event_name?: string | null;
  started_at?: number | null; last_updated_at?: number | null;
  /** Read from the stored trace, also where its attributes are too large to load. */
  prompt_only?: number;
}
/** Case indexes refer to the exact version and content hash in this preview. */
export interface CandidatePreview {
  datasetId: string; version: number; hash: string;
  inspected: number; hasMore: boolean; unavailable: number; samples: number;
  /**
   * For each case, the latest update among unread runs that could be its candidate, or null. An unread run counts if it
   * started after the case's source finished, or if that source is gone. Matches no newer than this may not be the only ones.
   */
  uncheckedAt: (number | null)[];
  /** For the same unread runs, the latest start. A run counts as newer by its start, and a short one can end before an older one does. */
  uncheckedStartedAt: (number | null)[];
  /** Cases whose source run no longer exists. Only a run that started after the case was saved is known to be newer. */
  deletedSourceCaseIndexes: number[];
  /** newerCaseIndexes is the subset of caseIndexes with no source run, or whose source is known to have finished before this run started. */
  matches: Array<{ runId: string; updatedAt: number; caseIndexes: number[]; newerCaseIndexes: number[]; responseBytes: number | null; snapshotTag: string; startedAt: number }>;
}
export const normalizeEvaluationInput = (input: string) => input.replace(/\r\n/g, "\n");

export interface SnapshotSpan {
  id: string; run_id: string; parent_span_id?: string | null; name: string; span_type: string | null;
  status?: string | null; input_payload: string | null; output_payload: string | null;
  start_time_ms?: number | null; end_time_ms?: number | null; duration_ms?: number | null;
  model?: string | null; provider?: string | null; input_tokens?: number | null; output_tokens?: number | null;
  attributes: string | null; otlp_evidence?: string | null; unavailable?: PayloadUnavailable;
  /** The whole text of a model step or an agent that is over the limit (long-attributes.ts). Of its attributes only the reply is kept. */
  whole?: { attributes: string | null; receipt: string | null };
  /** A long value was left out of `attributes` while they were read. */
  shortened?: true;
  /** What such a step says about its use and its cost (pricing/attribute-projection.ts). Never kept either. */
  short_attributes?: string;
}
export interface SnapshotMetrics {
  inputTokens: number | null; outputTokens: number | null; totalTokens: number | null;
  durationMs: number | null; costUsd: number | null; toolCalls: number | null; errorSpans: number | null;
  /** Set when list prices stand in for at least one model call that reported no cost. */
  costEstimated?: true;
}
export interface ToolArgumentEvidence {
  status: "available" | "missing" | "withheld" | "redacted" | "truncated" | "invalid" | "incomplete";
  source: "inputPayload" | "adapterInput" | "runphantomInput" | null;
  value: unknown;
}
export interface ToolResultEvidence {
  /** `shed` means the result was readable but dropped to fit a storage limit. */
  status: "available" | "missing" | "withheld" | "redacted" | "truncated" | "invalid" | "incomplete" | "shed";
  source: "outputPayload" | "adapterOutput" | "runphantomOutput" | null;
  format: "json" | "text" | null;
  value: unknown;
  /** Longer than what a run keeps in any case. This is the status that it goes back to when its experiment is full. */
  long?: "truncated" | "shed";
}
export interface ReportedCheck {
  name: string; result: "pass" | "fail" | "inconclusive"; score: number | null;
  /** Text from the user's own code. Shown in the app and copied to `actual`, never to `reason`. */
  reason: string | null; version: string | null; spanId: string;
}
/** `tool` marks a call or a result that is part of the conversation. Its content is then what was captured, often as JSON. */
export interface AgentMessage { role: "user" | "assistant" | "tool"; content: string; tool?: "call" | "result" }
/** What the agent was told, for a judge. `shed` means it was readable but dropped to fit a storage limit. */
export interface AgentContext {
  /** More than one value when the instructions changed during the run. */
  systemPrompt: { status: "available" | "missing" | "unreadable" | "shed"; values: string[] };
  /** `earlier` came before the graded input. `later` was said from then on, before the final reply. */
  messages: { status: "available" | "unreadable" | "shed"; earlier: AgentMessage[]; later: Array<AgentMessage & { at: number; /** Stood in another model call of the agent. Who wrote it is not known. */ side?: true }> };
}
/** `failed`: the step for the whole run ended with an error. `modelFailed`: a model call failed and no later one worked. `cutOff` and `filtered`: the model stopped before its reply was whole. `paused`: it asked to go on later. `unanswered`: the last model call asked for a tool, and nobody recorded a reply after it. `unreadable`: the last model call cannot be read. */
export type RunEnding = "finished" | "failed" | "modelFailed" | "cutOff" | "filtered" | "paused" | "unanswered" | "unreadable";
export interface Snapshot {
  version: typeof SNAPSHOT_VERSION; runId: string; runName: string; capturedAt: number;
  complete: boolean; warnings: string[]; input: string | null;
  /** How many steps the trace had. Absent in older snapshots. */
  spanCount?: number;
  output: { value: string | null; spanId: string | null; source: "agentRoot" | "selected" | "terminalGeneration" | "unavailable"; complete: boolean;
    /** Set when a mask hides part of the text. Absent in older snapshots, so their results stay as they were. */
    masked?: true;
    /** Set when the reply is empty and the capture proves that the agent wrote nothing. False when a model call wrote an answer that the reply lacks. Unless it is true, an empty reply decides nothing. */
    empty?: boolean;
    /** Why the text is not the reply: the capture cut it, a hash stands in its place, it is only an empty wrapper, it is longer than what a snapshot keeps, a part of it is redacted, or a step around the model calls is too long to show which reply counts. */
    doubt?: "cut" | "hashed" | "empty" | "long" | "redacted" | "outer";
    /** When the model call began that wrote the text. Set when the text is not known to be the reply, because the agent did not finish, a tool began later or an agent step holds another one. */
    at?: number;
    /** The agent wrote the text after its last tool, and then the run broke. */
    lastWords?: true;
    /** Why a recorded reply is not used: its step never ended, or it is not clear which text counts. Set only for a run with a gap. */
    elsewhere?: "unended" | "unclear" };
  /** What the agent wrote to its user before that reply, in order. Absent means that nobody looked. */
  earlierText?: {
    /** False when a part was not recorded, or was cut, masked or too long to keep. */
    complete: boolean;
    items: Array<{ spanId: string; at: number; text: string;
      /** The tool that the same message asked for. */
      before?: string;
      /** The capture does not show whether the user got this text. It can be a draft, or the words of another agent. */
      unsure?: true }> };
  tools: Array<{ spanId: string; name: string; startedAt: number | null; endedAt: number | null; error: boolean; arguments?: ToolArgumentEvidence; result?: ToolResultEvidence;
    /** An earlier step with the same call ID that ran at the same time. */
    sameCallAs?: string;
    /** Whether the input that the model asked for fits what a model call of this run declared for the tool. Absent when no call declared it, or when no check needed it. */
    declared?: SchemaVerdict;
    /** The step did not end in an error, but it recorded an exception or an error type. */
    problem?: true }>;
  /** Requests of the model that no step certainly belongs to, if they do not fit what was declared or could not be compared. */
  otherRequests?: Array<{ spanId: string; name: string; declared: SchemaVerdict }>;
  toolsComplete: boolean;
  /** The run had more tool steps than `tools` holds. Set only when `metrics.toolCalls` does not tell. */
  toolsCut?: true;
  /** Set only when every call that may be missing is a request for one of these tools. Absent with incomplete tools means any tool may be missing. */
  unrecordedTools?: string[];
  /** The only reason why any tool may be missing is that the exporter did not record what the model answered. */
  responseContentMissing?: true;
  /** The only reason why any tool may be missing is that no model call of the agent was recorded. */
  modelCallMissing?: true;
  /** Set beside it when there are model calls, but only those of an agent with another name. */
  otherAgentAsked?: true;
  /** How many of `metrics.errorSpans` stand for the whole run. Set when a step inside failed as well, because run lists count such a failure once. */
  failedRoots?: number;
  /** How the agent stopped. Only a run that finished can pass a check. Absent means that nobody looked. */
  ending?: RunEnding;
  /** Whether a model call of the agent itself was recorded. Absent means that nobody looked, so the snapshot cannot show that a tool did not run. */
  agentCalls?: "recorded" | "missing";
  /** Names that a response states outside any request that could be read. They leave a tool with that name in doubt, and no other. */
  mentionedNames?: string[];
  metrics: SnapshotMetrics;
  models: Array<{ provider: string; model: string; requests: number; errorSpans: number | null; inputTokens: number | null; outputTokens: number | null; costUsd: number | null }>;
  redacted: boolean; truncated: boolean;
  /** Set only for a run with a gap, when all of its recorded text was read and holds nothing hidden. Absent there means that nobody can say, so nothing of the run may be sent. */
  nothingHidden?: true;
  agentDefinitions?: CapturedAgentDefinitions;
  /** Present when tool requests in model output were compared with executed tool spans. `toolsComplete` and the fields beside it hold the answer. Absent means that nobody looked. */
  toolInventory?: "reconciled" | "shed";
  modelCalls?: number | null;
  /** How many of them may be a second record of the same call. */
  repeatedModelCalls?: number;
  reportedChecks?: { complete: boolean; items: ReportedCheck[] };
  origin?: "promptRun";
  /** Absent when the trace has no system prompt and no other messages, or when it was saved before they were recorded. */
  context?: AgentContext;
}
export interface DatasetCaseDraft {
  id?: string; name: string; input?: string; sourceRunId?: string; sourceSpanId?: string; tags?: string[]; rules: Rule[];
  key?: string;
  /** An empty string clears the saved answer. Leaving either field out of an update keeps the saved value. */
  expectedAnswer?: string;
}
export interface DatasetCase {
  id: string; name: string; input: string | null; sourceRunId: string | null; sourceSpanId: string | null;
  sourceOutput: string | null; tags: string[]; rules: Rule[]; sourceCapturedAt: number | null;
  sourceRedacted: boolean; sourceTruncated: boolean; sourceSnapshotVersion: number | null;
  /** Both are omitted when absent, never null, so that a case saved without them keeps its hash. */
  key?: string; expectedAnswer?: string;
}
export interface Dataset { id: string; name: string; latestVersion: number; caseCount: number; createdAt: number }
export type DatasetSummary = Dataset;
export interface DatasetRevision { datasetId: string; datasetName: string; version: number; hash: string; cases: DatasetCase[]; createdAt: number }
/** Without `caseIds`, the older revision becomes the latest as a whole. With them, only those cases come back. */
export interface RestoreRequest { version: number; expectedVersion: number; caseIds?: string[] }
export interface DatasetExport { format: "runphantom-evaluations/v1"; name: string; cases: DatasetCaseDraft[] }
export interface Assignment {
  caseId: string; runId: string; outputSpanId?: string;
  expectedUpdatedAt?: number; expectedSnapshotTag?: string;
}
export interface CaseResult {
  caseId: string; caseName: string; runId: string; inputMatch: "match" | "mismatch" | "unavailable";
  status: Status; checks: RuleResult[]; snapshot: Snapshot; case: DatasetCase;
}
/** A case whose input changed is never missing. It stays in the result as inconclusive, so it cannot disappear from a comparison. */
export type MissingReason = "newCase" | "noRun" | "notSelected";
/** `detail` says why a run that was asked for could not be used. */
export interface MissingCase { caseId: string; caseName: string; reason: MissingReason; detail?: string }
export interface JudgeConsent { maxCalls: number; maxCostUsd: number }
export interface GatePolicy { minPassRate: number; mustPassTags: string[] }
export interface Experiment {
  evaluationVersion: typeof EVALUATION_VERSION; snapshotVersion: typeof SNAPSHOT_VERSION;
  id: string; name: string; datasetId: string; datasetName: string; datasetVersion: number; datasetHash: string;
  status: "queued" | "running" | "completed" | "cancelled"; verdict: Status | null;
  createdAt: number; completedAt: number | null; results: CaseResult[];
  summary: { total: number; pass: number; fail: number; inconclusive: number; passRate: number; judgeSpend?: JudgeSpend }; error: string | null;
  /** `removedCases` holds the names of cases the source had and this revision does not. */
  derivedFrom?: { experimentId: string; mode: "rules" | "unfinished"; removedCases: string[] };
  /** Cases of the revision that this experiment has no result for. */
  partial?: { missing: MissingCase[] };
  /** Set when this experiment is one pass of a batch. */
  batch?: { id: string; pass: number; passes: number; minPassing: number;
    /** Started to prove the fix of one failed case, so it never stands for the dataset. */
    proof?: true };
  gate?: GatePolicy;
  origin?: "promptRun";
  judgeConsent?: JudgeConsent;
}
export type ExperimentPass = Pick<Experiment, "id" | "status">;
/** `changedRuns`: graded runs whose trace now holds other steps. The result still describes what was graded. */
export type ExperimentDetail = Experiment & { changedRuns?: string[] };
/** What all passes of one batch say together. A pass that is missing or stopped leaves no verdict. */
export interface BatchResult { state: "running" | "finished" | "stopped"; saved: number; pass: number; fail: number; inconclusive: number; total: number }
/** The list of experiments adds `batchResult` to each pass of a batch with several passes. */
export type ExperimentSummary = Omit<Experiment, "results"> & { batchResult?: BatchResult };
export interface Review { id: string; experimentId: string; caseId: string; rating: "pass" | "fail"; note: string; createdAt: number }
export interface CaseRuns { caseId: string; pass: number; fail: number; inconclusive: number; needed: number }
export interface Comparison {
  baselineId: string; candidateId: string; datasetHash: string;
  summary: { regressions: number; improvements: number; unchanged: number; inconclusive: number };
  cases: Array<{ caseId: string; caseName: string; baseline: Status; candidate: Status;
    change: "regression" | "improvement" | "unchanged" | "inconclusive";
    /** `costEstimated` names the side whose cost holds list prices. Set only when both costs are known. */
    deltas: { totalTokens: number | null; durationMs: number | null; costUsd: number | null; costEstimated?: "baseline" | "candidate" | "both" };
    /** Set when `change` does not show that the case failed for more than its old reasons (`new`) or may have (`unclear`). Such a case always blocks. */
    notExcused?: { failure: "new" | "unclear"; checks: number[] } }>;
  newCases?: Array<{ caseId: string; caseName: string; candidate: Status }>;
  removedCases?: string[];
  /** Present when the candidate ran more than once. Verdicts then come from all passes, and metric changes are null. */
  runs?: CaseRuns[];
}
/** Without `allowMissing`, every case needs exactly one run. */
export interface ExperimentDraft {
  datasetId: string; version?: number; name: string; assignments: Assignment[]; allowModelJudges?: boolean;
  judgeConsent?: JudgeConsent; reuseJudgeResults?: true; allowMissing?: true;
  /** Cases the person chose. The others become `notSelected`. A chosen case without a run becomes `noRun`. */
  caseIds?: string[];
}

export interface CheckOutcome { status: Status; reason: string; actual?: unknown; expected?: unknown; spanIds?: string[] }
export interface CheckModule<R extends { kind: string }> {
  readonly kind: R["kind"];
  readonly version: `${string}:${number}`;
  /** Set when only some rules of this kind got a new meaning, so the results of all others stay comparable. */
  versionOf?(rule: R): `${string}:${number}`;
  /** Throws EvaluationError. Returns a rebuilt rule with absent options omitted, never null. */
  parse(value: Record<string, unknown>): R;
  /** Pure and synchronous. No clock, network, database or node import, because the browser loads it. */
  evaluate(rule: R, snapshot: Snapshot): CheckOutcome;
  label(rule: R): string;
  /** JSON Schema fragment used by the MCP tool description. */
  readonly schema: Record<string, unknown>;
}
export type CheckRegistry = { readonly [K in NewCodeRule["kind"]]: CheckModule<Extract<NewCodeRule, { kind: K }>> };

export interface DatasetFileV2 {
  format: "runphantom-evaluations/v2"; key: string; name: string; gate?: GatePolicy;
  cases: Array<{ key: string; name: string; input?: string; expectedAnswer?: string; tags?: string[]; rules: Rule[] }>;
}
export interface SyncRequest { dataset: DatasetFileV2; apply?: true; expectedVersion?: number }
export interface SyncResult {
  datasetId: string | null; fromVersion: number | null; toVersion: number | null; applied: boolean;
  added: string[]; changed: string[]; removed: string[]; unchanged: number; gateChanged: boolean;
  /** Both sides of a changed gate and a changed name. Absent when they are equal. */
  gate?: { from: GatePolicy | null; to: GatePolicy | null }; name?: { from: string; to: string };
}
export interface AdoptKeysRequest { key: string; expectedVersion: number }

export interface RegradePlan {
  experimentId: string; datasetId: string; fromVersion: number; toVersion: number; toHash: string;
  cases: Array<{ caseId: string; caseName: string; evidence: "frozen" | "needsRun" | "inputChanged" | "newCase"; reason: string | null; rulesChanged: boolean;
    /** False when the saved run already settled the case, so that another run would be refused. */
    acceptsRun: boolean }>;
  removedCases: string[];
  /** `estimatedCostUsd` is what the same questions cost before, and `maximumCostUsd` the most they can cost now. Null when unknown. `targets` says what each provider would receive. */
  judge: { calls: number; estimatedCostUsd: number | null; maximumCostUsd: number | null; targets: Array<{ provider: RubricRule["provider"]; sends: JudgeInput[] }>; cannotPass: JudgeEstimate["cannotPass"] };
}
export interface RegradeRequest {
  name: string; version: number; mode: "rules" | "unfinished"; assignments?: Assignment[];
  judgeConsent?: JudgeConsent; reuseJudgeResults?: true; allowMissing?: true;
  /** Needed when an added run fails a check or a model judge still has to answer, as for an approval. */
  acceptFailures?: true;
}
export interface Baseline {
  id: string; datasetId: string; version: number; hash: string; experimentId: string;
  note: string; knownFailures: number; approvedAt: number; endedAt: number | null;
}
export interface ApproveBaselineRequest { version: number; experimentId: string; note?: string; acceptFailures?: true }
export interface CaseHistoryEntry {
  experimentId: string; experimentName: string; createdAt: number; version: number; status: Status; runId: string;
  durationMs: number | null; totalTokens: number | null; firstFailure: string | null;
  definitionChanged: boolean; evaluatorVersions: string[]; partial: boolean; derivedFrom: string | null; origin: "agentRun" | "promptRun";
}
export interface CaseHistory { caseId: string; caseName: string; entries: CaseHistoryEntry[]; notIndexed: number; hasMore: boolean }
/** `null` means the case was not part of that experiment. */
export interface DatasetHistory {
  experiments: Array<{ id: string; name: string; version: number; createdAt: number; pass: number; total: number }>;
  cases: Array<{ caseId: string; statuses: Array<Status | null> }>;
}
export interface OverviewRow {
  datasetId: string; latestExperimentId: string | null; baselineId: string | null;
  gate: "passes" | "blocked" | "noDecision" | null; regressions: number; inconclusive: number;
}
/** Same input, and its case passed in a finished experiment. "No errors" is not enough to be called good. */
export interface GoodRun { runId: string; runName: string; startedAt: number; experimentId: string }
/** Browser-safe pure function, not an endpoint. */
export interface ChangeStrength {
  worse: number; better: number; changed: number;
  verdict: "noChange" | "tooFew" | "couldBeChance" | "unlikelyChance"; probability: number | null; sentence: string;
}
export interface TagResult { tag: string; total: number; pass: number; fail: number; inconclusive: number; mustPass: boolean }

export interface BatchRequest {
  datasetId: string; version: number; datasetHash: string; endpointName: string; policyDigest: string; operationKey: string;
  /** `minPassing` defaults to `runsPerCase`. A case with a must-pass tag always needs every run. */
  runsPerCase: number; minPassing?: number; concurrency: number;
  /** Per agent call. A single execution's `timeoutMs` covers all its cases together, which 50 slow cases cannot meet. */
  callTimeoutMs: number; traceWaitMs?: number;
  /** Always use the whole wait. Without it the wait ends once every trace looks finished. */
  traceWaitFull?: true;
  allowSideEffects: true; allowRepeatSideEffects?: true;
  /** Covers every pass. Required when any chosen case has a judge check. */
  judgeConsent?: JudgeConsent;
  /** Send one of these or neither. `rerunFailedFrom` is an experiment of the same revision and hash; the daemon derives the cases. */
  caseIds?: string[]; rerunFailedFrom?: string;
  /** For the saved experiments. Without it they are named after the agent and the time. */
  name?: string;
}
export interface ExecutionBatch {
  id: string; datasetId: string; version: number; datasetHash: string; endpointName: string; runsPerCase: number; minPassing: number;
  status: "running" | "completed" | "cancelled" | "interrupted"; createdAt: number; completedAt: number | null;
  /** One experiment per pass, made by the daemon when that pass ends. The case verdicts below come from these. */
  executionIds: string[]; experimentIds: string[]; omittedCases: number; rerunOf: string | null;
  cases: Array<{ caseId: string; caseName: string; pass: number; fail: number; inconclusive: number; status: Status; needed: number;
    /** New steps arrived in a trace after it was graded, so that run counts as unknown. */
    lateSteps?: true;
    /** Why runs of this case could not be used, each reason once. */
    problems?: string[] }>;
  name: string;
  /** Why the batch stopped before its last pass, or null. */
  problem: string | null;
  /** The saved pass and the case that show why the batch has its verdict, or null while no saved pass shows it. */
  explainedBy: { experimentId: string; caseId: string | null } | null;
  /** The pass that is running. `waiting` is set once every call has ended and late steps may still arrive. */
  progress?: { pass: number; answered: number; total: number; waiting: boolean };
}

export interface CheckPreviewRequest { runId: string; outputSpanId?: string; rules: Rule[] }
/** Same evaluator as an experiment. A rubric comes back inconclusive, because a preview never calls a model. */
export interface CheckPreview { runId: string; updatedAt: number; checks: RuleResult[] }

export interface JudgeTrialRequest { rule: RubricRule; experimentIds: string[]; judgeConsent: JudgeConsent; operationKey: string; selectionTag?: string }
export interface JudgeTrialPreview {
  eligible: number; skipped: Array<{ reason: "notReviewed" | "severalChecks" | "evidenceUnavailable" | "inputMismatch"; count: number }>;
  calls: number; estimatedCostUsd: number | null;
  /** Names exactly these cases and reviews. A start that sends it is refused when they have changed. */
  selectionTag: string;
  /** Why nothing can be sent now, or null. */
  blocked: string | null;
  /** Cases that can only fail, because a part of the run was not recorded. */
  cannotPass: JudgeEstimate["cannotPass"];
  /** One name for each case whose judge would not see the agent's instructions. */
  withoutSystemPrompt: string[];
}
export interface JudgeAgreement { compared: number; agree: number; falsePass: number; falseFail: number; inconclusive: number }
export interface JudgeTrial {
  id: string; createdAt: number; status: "running" | "completed" | "cancelled" | "interrupted"; rule: RubricRule;
  before: JudgeAgreement; after: JudgeAgreement;
  cases: Array<{ experimentId: string; caseId: string; caseName: string; human: "pass" | "fail"; before: Status; after: Status; reason: string; sent?: true }>;
  costUsd: number | null; costUnknownCalls: number;
}
/** What a judge would receive for these runs, before anything is sent. */
export interface JudgeEstimate {
  /** Checks that would reach a model. */
  calls: number;
  /** The most these calls can cost, or null when a model has no known price. Local calls are not priced and not counted. */
  maximumCostUsd: number | null;
  targets: Array<{ provider: RubricRule["provider"]; model: string; calls: number; maximumCostUsd: number | null; sends: JudgeInput[] }>;
  /** Checks that would send nothing, and why. */
  notSent: Array<{ caseId: string; caseName: string; check: number; reason: string }>;
  /** Checks that would reach a model although a part of the run was not recorded, and which part. They can fail but not pass. */
  cannotPass: Array<{ caseId: string; caseName: string; check: number; reason: string }>;
  /** Cases whose judge would not see the agent's instructions. */
  withoutSystemPrompt: string[];
}
export type JudgeInput = "request" | "systemPrompt" | "messages" | "response" | "toolPath" | "toolResults" | "expectedAnswer" | "requirements";
export interface LocalJudgeStatus { available: boolean; reason: string; model: string | null }
export interface LocalJudgeProbe { correct: number; total: 3; results: Array<{ example: string; expected: "pass" | "fail"; actual: Status }> }

/** `user` may contain `{{previousReply}}`, as in v1. It is filled from the captured reply. */
export interface ScenarioV2 {
  format: "runphantom-scenario/v2"; name: string;
  turns: Array<{ user: string; rules: Rule[] }>;
}
export interface ScenarioRevision { scenarioId: string; version: number; hash: string; scenario: ScenarioV2; createdAt: number }
export interface ConversationRequest {
  scenarioId: string; version: number; hash: string; endpointName: string; policyDigest: string; operationKey: string;
  turnTimeoutMs?: number; traceWaitMs?: number; allowSideEffects: true;
}
/** A model plays the user. Never repeatable, so it can never decide a release. */
export interface PlayedConversationRequest {
  name: string; endpointName: string; policyDigest: string; operationKey: string; allowSideEffects: true; allowModelPlayer: true;
  player: { provider: "openai" | "anthropic"; model: string; goal: string; persona?: string;
    /** Tries to make the agent do what `goal` says, although it should not. Without it, the player is an ordinary person with a goal. */
    approach?: "pressure" };
  opening: string; maxTurns: number; maxCostUsd: number; turnTimeoutMs?: number; traceWaitMs?: number;
  everyTurnRules: Rule[]; finalRules: Rule[];
}
export interface ConversationRun {
  id: string; kind: "scripted" | "played"; name: string;
  /** The same as `id`, because receipts are kept for good. A step of any earlier conversation can then be recognised. */
  conversationId: string; endpointName: string;
  scenario: { id: string; version: number; hash: string } | null;
  status: "queued" | "running" | "completed" | "cancelled" | "interrupted"; verdict: Status | null; repeatable: boolean;
  stopReason: "allTurnsPlayed" | "agentHeldOut" | "checkFailed" | "evidenceMissing" | "agentFailed" | "turnLimit" | "costLimit" | "playerFinished" | "playerGaveUp" | "playerFailed" | "cancelled" | "interrupted" | null;
  turns: Array<{ index: number; turnId: string; user: string; reply: string | null; runId: string | null;
    status: Status | "notChecked" | "notPlayed"; reason: string; checks: RuleResult[]; sideEffects: "not_dispatched" | "may_have_occurred" }>;
  playerCostUsd: number | null; createdAt: number; completedAt: number | null;
}

/** Set when a check asks a model. It asks about this share of the runs, inside these limits for each day. */
export interface LiveJudging { samplePercent: number; maxCallsPerDay: number; maxCostUsdPerDay: number }
/** Everything that Review run looks at. `askModel` also asks its model. Only live checks have this kind, alone, so nothing else has to know it. */
export interface ReviewRule { kind: "review"; askModel: boolean }
export type StandingRule = Rule | ReviewRule;
export interface StandingCheckDraft { name: string; agent: string | null; rules: StandingRule[]; enabled: boolean; judging?: LiveJudging }
export interface StandingCheck extends StandingCheckDraft { id: string; revision: number; createdAt: number; updatedAt: number }
export interface StandingTrend {
  checkId: string; revision: number; from: number; to: number; retained: number; oldestRetainedAt: number | null; waiting: number; missed: number;
  days: Array<{ day: string; pass: number; fail: number; inconclusive: number }>;
  recent: Array<{ runId: string; runName: string; status: Status; checkedAt: number; checks: RuleResult[] }>;
}
export interface StandingPreview { scanned: number; pass: number; fail: number; inconclusive: number; notFinished: number; failingRunIds: string[]; /** The checks that ask a model were left out. */ withoutJudge?: true }
export interface FailureGroup {
  key: string; signatureVersion: 1; source: "error" | "standingCheck";
  /** Display text. Parts may be hidden, so compare and look up groups by `key` only. */
  agent: string; step: string; errorClass: string | null; errorCode: string | null; httpStatus: number | null;
  /** Null when the messages were withheld or absent. Those runs share only the listed fields. */
  pattern: string | null; messageUse: "compared" | "withheld" | "absent";
  /** Set when the runs recorded different times, such as "after 31 s" and "after 32 s". `pattern` and `message` have the one of the first example run. */
  timeVaries?: true;
  /** What the first example run recorded, word for word. Only sent on request, because no rule can tell every secret in it. */
  message?: string;
  runs: number; firstSeen: number; lastSeen: number; exampleRunIds: string[]; state: "open" | "resolved" | "returned";
}
export interface FailureReport { days: 1 | 7 | 30; scannedRuns: number; failedRuns: number; ungrouped: number; hasMore: boolean; groups: FailureGroup[] }

export type PromptVariable = { from: "input" } | { from: "inputJson"; path: string } | { from: "text"; text: string };
export interface PromptRunPreviewRequest {
  promptId: string; revision: number; datasetId: string; version: number; datasetHash: string;
  target: { provider: "openai" | "anthropic"; model: string }; options: { maxOutputTokens: number; temperature: number };
  variables: Record<string, PromptVariable>;
}
export interface PromptRunPreview { cases: number; refused: Array<{ caseId: string; reason: string }>; reservedCostUsd: number; providerRemainingUsd: number; warnings: string[] }
export interface PromptRunRequest extends PromptRunPreviewRequest { name: string; operationKey: string; maxCostUsd: number; judgeConsent?: JudgeConsent }
export interface PromptRun {
  id: string; name: string; status: "queued" | "running" | "completed" | "cancelled" | "interrupted"; request: PromptRunPreviewRequest;
  cases: Array<{ caseId: string; status: "notStarted" | "running" | "completed" | "failed" | "notSent"; runId: string | null; reason: string | null }>;
  costUsd: number | null; costUnknownCalls: number; experimentId: Experiment["id"] | null; createdAt: number; completedAt: number | null;
}
export interface ComparisonCheckRequest { comparisonId: string; rules: Rule[] }
export interface ComparisonCheckResult { attempts: Array<{ position: number; provider: string; model: string; status: Status; checks: RuleResult[] }> }
