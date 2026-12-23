# Regression evaluations

The Evaluations workspace turns captured agent runs into repeatable quality checks. It uses the existing local Run Phantom daemon and SQLite database.

For a conversation that spans several runs, [check a scenario](../../docs/evaluation-scenarios.md) against scripted mock calls or a captured conversation. Each turn can require an exact reply and tool order.

## Review a sample

Open a completed experiment to filter by failed check type, missing inputs,
ungraded cases, review status or disagreement. Each failure group counts
distinct cases. One case may belong to multiple groups. Choose a 10%, 20%
or 50% sample. The sample size rounds up. Cases are ranked by experiment
and case IDs, so increasing the sample keeps all the cases already selected.
Adding ratings leaves the sample unchanged.

Agreement compares the most recent human rating per case with the overall
automatic verdict, excluding ungraded cases. Reviews never change a verdict.
Downloads still include the full experiment. Rubric templates are editable
starting points. Applying one makes no network request and never grants
permission to run a model.

Choose **Review** on a result to focus its rating. Saving a case that leaves
the chosen filter moves on to the next case in it. Once a filter is empty,
all cases are shown again. Filtering or switching cases keeps unfinished
notes separate. They stay while you move between the Evaluations tabs, until
you leave Evaluations or reload the page. They also stay in place while the
daemon is briefly unavailable. Clearing the workspace erases them, even if this
page was disconnected when it happened.
After rating a case with one model rubric, expand **Compare model scores
with human ratings**. A false pass means the model passed a case that a
person failed. A false failure means the reverse. Each preview groups
matching inputs by provider, model, rubric, threshold and grader version.
Missing scores, contradictory evidence and cases with other checks are
excluded. Changing the passing score recalculates agreement locally,
without sending any requests or changing the frozen experiment.

## From a trace to a regression check

1. Open an agent run and choose **More actions** > **Evaluate run**, or open **Evaluations** in the sidebar.
2. Inspect its captured input and selected response. If several responses could represent the result, select the relevant span explicitly.
3. Create a dataset and add a named case. Declare the expected output, JSON value, tool behavior or resource limit; review the expectation before saving.
4. Choose a captured candidate run for every case and start an experiment. A later replay can supply another candidate run after its trace finishes.
5. Inspect each result and its evidence. Compare a baseline and candidate experiment against the same dataset revision, then add a separate human review where useful.

To start from a tool call, open the span and choose **Create regression case**. Select a dataset or create one. The link carries only the run and span IDs. When the capture supports it, the editor suggests two checks that require the tool and allow zero recorded errors across the run. The response stays on automatic agent selection. Review the input, response and checks, then choose **Add case** and **Save new revision**. If the tool cannot be verified or the capture is incomplete, redacted or truncated, write your own checks or choose a different source.

Evaluation scores captured evidence. Starting an experiment does not automatically rerun registered agents or reproduce their environment. The recorded candidate input must match the frozen case input; missing, redacted or different inputs make the case inconclusive. This prevents unrelated tasks from appearing to prove an improvement.

Input matching and response checks operate on captured text. Prompts whose normalization would discard images, audio or files are unavailable for matching; identical text alone does not establish that two multimodal requests are the same.

## Rules and evidence

Deterministic checks support output equality and containment, valid JSON and safe JSON-path equality, required/forbidden tools, ordered tool sequences, recorded errors, and token/duration/reported-cost budgets. Tool order uses completed-call intervals; overlapping or unrecorded intervals cannot establish a strict sequence.

A trace without tool spans shows that no tool ran only if the model never asked for one. When a captured model response requests a tool, each request needs its own recorded execution. Otherwise tool rules and tool-call budgets are inconclusive. A response too damaged to read has the same effect in a trace that records no executions. Instrument tool execution as well as model calls before relying on **forbidden** rules.

Tool-argument rules compare a declared JSON path in the captured arguments of a named tool with an expected JSON value. Choose **at least one** or **every** matching call. No matching calls fail when identity coverage is complete. At least one proven match satisfies the first mode; one proven contradiction fails the second. Missing, malformed, redacted, or truncated arguments leave the remaining question inconclusive. JSON numbers that change during JavaScript parsing are rejected in expectations and unavailable in captured arguments; encode exact identifiers such as `9007199254740993` as strings. A completed tool call can have known arguments even if execution failed; use an error rule when execution success is required. Historical snapshots without argument evidence remain readable and unavailable for this check; they are never filled from later source edits.

Every check is **pass**, **fail** or **inconclusive**, with its expected and observed values and a reason. A case fails when a declared rule fails. If no rule fails but some evidence is unavailable, the case is inconclusive. Empty cases and datasets cannot produce a successful experiment.

Unknown usage is displayed as **Unavailable**. Cache and reasoning details are not added to totals a second time. Ambiguous nested usage is withheld instead of double-counted. Duration is the wall-time window of captured completed spans. Cost budgets use instrumentation-reported USD cost, with no assumption that an unpriced call was free. These are measurements of captured spans, not a guarantee of complete instrumentation or task correctness.

## Tool policies

Choose **Tool attempt limit** to count one named tool, including attempts that returned errors.
For instance, set the tool to `refund`, the limit to `1`, and the grouping argument to
`refundRequest.id`. Use a stable string shared by retries. A different ID on every attempt
will hide duplicates. Leave the argument blank to limit the tool across the whole run.
A maximum permits zero calls. Pair with **Required** if at least one must occur.

A missing, redacted or non-string grouping value makes the check inconclusive unless a
known group already exceeds the limit. The group values stay out of check results.
This checks captured attempts. Confirm durable writes separately with a server receipt.

**Exact order and counts** requires the entire named sequence without extra calls.
Overlapping intervals cannot establish exact order. **Same calls in any order** allows
parallel calls and preserves repeated names. **Allowed tools only** permits any number of
calls from a closed list. Existing ordered subsequences still allow extra calls.
Older installations may reject datasets containing these newer rules.

Tool names must fit in 128 UTF-8 bytes on a single line with no leading or
trailing whitespace. Missing or conflicting identities and repeated JSON keys
cannot establish that a tool was absent or that only allowed tools ran.
OpenTelemetry `execute_tool`, AI SDK `ai.toolCall` and OpenInference `TOOL` spans
need `gen_ai.tool.name`, `ai.toolCall.name` or `tool.name`. Their span labels
describe the operation and are never read as a tool name.
Snapshots still count these spans toward the overall tool-call budget.

JSON expectations and dataset imports reject duplicate object keys, including
escaped aliases. Captured arguments or responses with duplicate keys cannot
prove a JSON-path match. A syntax-only check still accepts valid JSON.

## Versioning and comparison

Saving a dataset edit appends a new revision; concurrent edits use an expected-version check. Each revision retains its source links, source snapshots, rules and content hash. Exported JSON contains portable definitions and can be imported as a new dataset without executing code.

Experiments freeze the selected revision, every candidate snapshot and the evaluator versions before scoring. Completed machine scores remain unchanged. Comparisons require compatible evaluator/snapshot versions and identical dataset revisions and case membership. Every case contributes to the denominator, including inconclusive results. A missing measurement yields an unavailable delta.

Tool arguments use `toolargs:2`, tool names and sequences use `trajectory:1`,
attempt limits use `toolcount:1`, and JSON-path checks use `jsonpath:1`.
Text, JSON syntax, budgets and recorded error checks retain `code:2`. Model
rubrics use `rubric:2` so that stricter handling of duplicate fields, rounded
scores and contradictory completion markers stays visible in the evidence.
The CLI still reads historical `code:1`, `code:2`, `rubric:1` and `toolargs:1`
results. Comparisons and repeated trials require the same
evaluator version for each corresponding rule. Re-evaluate both sides of a
comparison when a rule version has changed.

Human pass/fail reviews and notes are separate, append-only decisions. They do not rewrite automatic scores. Deleting a source run or dataset preserves frozen experiment history. Clearing all local data removes evaluation history and cancels active jobs.

## Repeated-trial evidence

The [trial matrix guide](./trial-matrix.md) covers recurring checks, unresolved cases, review disagreements and links back to individual experiments.

In **Evaluations → Experiments**, tick 2–20 completed or cancelled experiments from one frozen dataset revision and choose **View as repeats**. Every selected case and trial stays in the denominator. The same captured run cannot appear twice for a case, including when it was graded again under another experiment name. Distinct captures do not establish independent sampling or identical agent configuration.

The analysis shows passing, failing and inconclusive outcomes, the observed pass fraction, and resolved coverage. Unresolved-outcome bounds range from the fraction already known to pass to the fraction that could pass if all inconclusive outcomes passed. This range reflects missing evidence; it is not a confidence interval. A cancelled or errored experiment keeps its available case results but prevents the all-trial gate from passing.

Download the versioned JSON analysis to retain its exact selection, dataset hash, evaluator versions and compact outcomes. The operation reads frozen experiments without replay or provider calls. Missing history, active experiments, incompatible definitions and selections exceeding 8 MiB of stored evidence reject as a whole; the report is capped at 1 MiB. The HTTP operation is `POST /api/evaluations/analyses/repeated-trials` with `{ "experimentIds": ["FIRST_ID", "SECOND_ID"] }`; MCP uses `eval_run` with `action: "analyze"` and the same `experimentIds`.

## Numeric distributions and trends

Use the **Score distribution** section of Evaluations to analyze one precise frozen check or one captured metric across 1–20 compatible finished experiments. Actual zero stays known; unavailable observations remain excluded. Numeric preferences describe the selected direction and never change automatic verdicts. The current analysis can be downloaded without raw trace payloads or private compatibility hashes. See the [distribution guide](./distributions.md) for selection, units, keyboard scrolling, API fields and limits.

## Optional model grading

A rubric rule can request an OpenAI or Anthropic score using credentials configured through Run Phantom's existing Settings or environment. Starting such an experiment requires an explicit opt-in to send the selected, bounded trace data to that provider. Local rules and browsing need no provider call.

The result records the rubric, provider, model, threshold, score and explanation. Model judgment is advisory evidence. Missing credentials, unavailable input/output, invalid responses, cancellation and provider failures produce an inconclusive check. Judge calls cannot run tools, execute test-definition code or select an arbitrary endpoint.

Anthropic grading uses its JSON-schema output format and requires a compatible model; Haiku 4.5 was exercised in live acceptance. OpenAI grading requests JSON-object output. Both providers' responses still undergo local score, explanation and completion validation. See [Anthropic's structured-output documentation](https://platform.claude.com/docs/en/build-with-claude/structured-outputs) for model compatibility.

Jobs expose progress and cancellation. Restarting the daemon preserves completed checks and marks unfinished work inconclusive; it does not silently resume external calls. A completed failure remains visible when another case is interrupted.

## MCP and API

The existing MCP server includes `eval_dataset`, `eval_run`, `eval_compare` and `eval_review`. These use the same `/api/evaluations` service as the UI. Starting a job returns its ID and state; clients can poll or cancel it. Model grading remains opt-in through MCP as well.

`eval_run` with `action: "report"`, `experimentId`, and optional `baseline` returns a compact report and strict quality gate. The HTTP equivalent is `GET /api/evaluations/experiments/:id/report?format=json`; use `format=junit` for XML and `baseline=ID` or `baseline=approved` for a compatible comparison. Reports include identity, versions, case counts, verdicts, and bounded code-check reasons. They omit raw prompts, responses, rule expectations/actual values, and free-form model explanations. Report generation does not change saved scores or make provider calls.

From the repository, `bun scripts/check-evaluation.ts --experiment ID --format junit --output results.junit.xml` writes a new report file and returns 0 only for a complete passing experiment. Failed and inconclusive outcomes return 1; an unfinished or interrupted experiment, operational errors, incompatible comparisons, an experiment that ran only some chosen cases, and results from an unknown check version return 2, because no decision is possible. A case that has no run counts as inconclusive. An existing output file is not overwritten. JUnit uses failures for contradicted checks and errors for inconclusive evidence or an unfinished experiment gate. All cases remain in the denominator. Optional baseline comparison does not excuse preexisting candidate failures.

Dataset and experiment sizes, input acquisition, retained evidence, job count and provider responses are bounded. Redacted or truncated evidence is identified explicitly. The original trace replay and the application verification tools keep their existing roles.

## Inspect a change

The [experiments guide](../../docs/evaluation-experiments.md) covers regrading, approved baselines, the release gate and the history of a case.

Select a regression or improvement count in the experiment list. Focus a case
and use the arrow keys or J and K to move through the filtered group. Changed
verdicts show the candidate reason. A word diff is available only for complete
responses with matching inputs. Tool links open the original span when it is
still available. A changed answer or tool path does not establish causality.

The list uses `POST /api/evaluations/compare-summaries` with one to eight
`{baseline, candidate}` ID pairs inside `pairs`. Counts follow request order.
A missing or incompatible pair returns null in its slot. Malformed requests
fail as a whole. The response contains no case names or trace contents.
