# Regression evaluations

The Evaluations workspace turns captured agent runs into repeatable quality checks. It uses the existing local Run Phantom daemon and SQLite database.

For a conversation that spans several runs, [check a scenario](../../docs/evaluation-scenarios.md) against scripted mock calls or a captured conversation. Each turn can require an exact reply and tool order.

To check every new run as it arrives, and to see which errors repeat, use [live checks](../../docs/live-checks.md).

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

Open a case to rate it, and choose **Pass** or **Fail** under **Human review**. Saving a case that leaves
the chosen filter moves on to the next case in it. Once a filter is empty,
all cases are shown again. Filtering or switching cases keeps unfinished
notes separate. They stay while you move between the Evaluations tabs, until
you leave Evaluations or reload the page. They also stay in place while the
daemon is briefly unavailable.
After rating a case with one model rubric, expand **Compare model scores
with human ratings**. A false pass means the model passed a case that a
person failed. A false failure means the reverse. Each preview groups
matching inputs by provider, model, rubric, threshold and grader version.
Missing scores, contradictory evidence and cases with other checks are
excluded. Changing the passing score recalculates agreement locally,
without sending any requests or changing the frozen experiment.

## From a trace to a regression check

1. Open an agent run and choose **Create regression case**. You can also open a dataset and choose to add a case, then paste a run or write one without a run.
2. Read the input and the response that will be judged. If several responses could represent the result, select the step yourself.
3. Keep, change or remove the suggested checks. Each shows whether this run passes it. A case built from a bad run should have at least one check that fails.
4. Name the case for what a good run must do, such as "One refund for each order", choose a dataset or create one, and save. Saving adds one dataset revision.
5. Choose **Run and compare** on the dataset. It takes the newest captured run with the same input for each case, or sends the cases to your agent. See [Run and compare](../../docs/dataset-runs.md).
6. Inspect each result and its evidence. Compare a baseline and candidate experiment against the same dataset revision, then add a separate human review where useful.

The [guide to checks](../../docs/evaluation-checks.md) describes every check and how your own code can report one.

To start from a tool call, open the step and choose **Create regression case**. The link carries only the run and span IDs. The tool is suggested as a check only when its step can be identified. If the capture is incomplete, redacted or truncated, the editor says what it could not read.

Evaluation scores captured evidence. **Captured runs** grades saved evidence and never calls your agent. **Run my agent** does call it. Neither reproduces the environment of the original run. The recorded candidate input must match the frozen case input; missing, redacted or different inputs make the case inconclusive. This prevents unrelated tasks from appearing to prove an improvement.

Input matching and response checks operate on captured text. Prompts whose normalization would discard images, audio or files are unavailable for matching; identical text alone does not establish that two multimodal requests are the same.

## Rules and evidence

Deterministic checks support output equality and containment, valid JSON and safe JSON-path equality, required/forbidden tools, ordered tool sequences, recorded errors, and token/duration/cost budgets. Tool order uses completed-call intervals; overlapping or unrecorded intervals cannot establish a strict sequence.

### When a tool counts as run, absent or unknown

One rule in `tool-evidence.ts` decides this for every check, including scenarios:

| State | Evidence |
| --- | --- |
| **Ran** | A recorded run states exactly this name. This stays certain whatever else is missing. |
| **Absent** | At least one model call of the agent was recorded, no recorded run could be this tool, every model span states a response that was understood in full, every request that could be this tool has its own recorded run, and no response states its name elsewhere in its data. |
| **Unknown** | Anything else. |

A recorded forbidden or unexpected call fails, even beside missing evidence. A pass, or a failure because a call is missing, also needs every tool that could change the answer to be settled. Otherwise the check is inconclusive. If only a hosted `web_search` or an output tool such as `final_result` has no recorded run, **required** `lookup_order` can still pass, while exact paths and tool-call budgets cannot.

A trace without a model call of the agent leaves every absent tool unknown. That includes a trace with only an agent root, one whose only calls return embeddings, rankings, moderation labels, pictures or sound, and one whose only model calls are inside a tool or a marked subagent. A model call recorded on the agent root itself counts only if the root holds the model's response in attributes or events of its own. The final output of the agent is not that response, and a failed agent may have asked for a tool first. A batch waits the full trace time for a run without a model call, because the call may still arrive. A model call on the root also needs its answer if the root reports more output tokens than all other model calls together. An agent root nested in another one without a subagent mark counts too, because frameworks add such a span around the same agent. It does not count if both state an agent name and the names differ in more than spelling and words such as "agent", "assistant" or "bot", unless the library that wrote the outer agent also recorded the model call: then the missing call shows that the outer agent made none. Nothing in a trace without a model call shows which tools the model asked for, so **no tools expected**, **forbidden**, **required**, closed lists and call limits are inconclusive. Recorded tool runs do not change that: they prove that those tools ran, not that no other tool did. So a recorded forbidden or unexpected call still fails, a recorded required call still passes, and a call limit still fails once it is exceeded. The same holds for a tool path without other calls, a limit on tool time, and a check of every input or result of a tool. A regrade reads runs that were saved before this evidence was looked for in the same way: it keeps what the recorded calls break and leaves the rest inconclusive. A limit on model calls is inconclusive without a recorded call too, because zero recorded calls are not zero calls. The check, the conversation and the source preview all say that no model call was recorded. Turn on tracing of model calls in the exporter, for example by instrumenting the model library, and capture the run again. An agent that never calls a model cannot be checked for absent tools.

Requests are read from model responses, from span events such as `gen_ai.choice`, and from the messages after the last user message in a later model input. A request has its own run only if their ids and names agree:

- Two ids must be equal. The same tool under another id is another call.
- Two names must be equal. If the ids match, one of them can also carry the server namespace of the other, such as `mcp__billing__issue_refund` for `issue_refund`.
- A missing id or name agrees with anything, and each run covers one request. An OpenAI item id, `fc_...`, counts as missing, because it is not the id of the call.
- Two requests with the same id and name in one response, or in a span and the wrapper around it, describe one call. In separate steps they are two calls.

A request that is left over puts its tool in doubt. So does any tool it could mean under a namespace: `billing_issue_refund` leaves `issue_refund` unknown. A request without a name puts every tool in doubt, and so does a response that is redacted, cut off, dropped or withheld, or replaced as a whole by a mask such as `****` or by a hash, even in a trace that records its tools. Requests written before a cut still count. A recorded run named `mcp__billing__issue_refund`, or `Billing-issue_refund` as Semantic Kernel writes it, leaves `issue_refund` unknown as well, but `bulk_issue_refund` is taken as a different tool. **Allowed**, **exact** and **same calls** lists compare recorded names as written.

#### When a response is understood

Absence needs proof, so the reader does not look for known dangerous formats. Each part of a response ends as requests that were read, as proven free of requests, or as unreadable. Unreadable data leaves every absent tool in doubt.

- **Empty responses.** A model span without a reply or a call proves nothing, whatever its finish reason says. That includes empty text, an empty message, a `gen_ai.choice` event without content and reasoning without an answer. This holds for wrapper spans too, even if a model span inside them has a reply. An explicit empty list of calls, such as `ai.response.toolCalls` with `[]`, is enough. So is a reply that states why the provider withheld it, such as a Gemini safety block. Four kinds of span need no reply: a call that failed before any of its response arrived (no response id, first chunk, finish reason or output tokens), an embedding or rerank span, a step of LlamaIndex that only prepares a request, and a span whose response is certain to be on another one, as described below.
- **Content capture.** **If your exporter does not record response content, every check that needs an absent tool is inconclusive.** The check and the source preview then say that the exporter recorded no response content. Turn on content capture in the exporter and capture the run again to decide them. The same message appears for outputs that OpenInference was told to hide. Some exporters have no such setting for every call: OpenLLMetry for the OpenAI Agents SDK records no replies of Chat Completions models, and the Anthropic SDK's own tracing records none of streamed calls. Use another exporter for those.
- **One call on two spans.** An empty span relies on another span only if both name the same call. Google ADK puts the reply on `call_llm` and opens a `generate_content` span below it: both have the same event id or, for a streamed reply, the same invocation, token counts and finish reason. Logfire ends the span of a streamed request early and writes a "streaming response" record beside it, which has to repeat the request. If two libraries trace the same call, as when the Anthropic SDK traces itself beside another exporter, both state the response id that the provider gave. A model call inside another library's span can also be matched by that id in its output, or by the model and the number of output tokens if it is the only one there. Calls that both spans list count once. Mastra's exporter for Arize and Phoenix writes spans for the chunks of a call. A model span without a model, an input or usage of its own belongs to the one model call beside it. If the match is not certain, for example with two equal requests and one record, the empty span stays in doubt.
- **Provider and SDK responses.** Data that opens as a message, a part or a provider reply has to follow that shape. A part of an unknown type makes the response unreadable. An unknown field belongs to the vendor, as `x_groq` does, unless it could be a call: a name in program style beside an object, or a key, type or finish reason of tool use.
- **JSON answers.** Other JSON is the model's own answer, such as `{"refund": 249}`. It is readable unless a key or a type speaks of tool use, as `tool_name`, `toolName` and `tool-name` do, and no request can be read there.
- **Text.** Prose, markdown and code are readable. Text is unreadable if it stops inside a JSON document, ends with `[TRUNCATED]`, or shows a call, such as `<tool_call>`, a quoted `"tool_calls"` value or a printed `tool_calls=[...]`. A printed LangChain message has to reach its `id` or a later field. Calls that a prompt taught the model to write are read as requests: ReAct (`Action:` with `Action Input:`), LangChain JSON agents (`action` with `action_input`), harmony (`to=functions.name`), `<invoke name="...">` and Cline's `<use_mcp_tool>`.
- **Tool names.** A name in the data of a response that was not read as a request leaves that tool in doubt, whatever its field is called: `{"action": "issue_refund"}` or `issue_refund(249)`. Prose such as "I can call issue_refund" does not count. In a dump of a whole response, a name in program style beside an object can be a call and its arguments, so **allowed**, **exact** and **same calls** lists and call budgets are in doubt too.
- **Results.** A tool result shows that the tool ran. Without a recorded run it counts like a request.
- **Masks.** A name with a mask, an ellipsis or a word such as `REDACTED` is unknown. A recorded run with a masked name counts only as written and can be any other tool.
- **Lists of calls.** An attribute such as `ai.response.toolCalls` has to parse as calls or be empty. Anything else in it is unreadable and settles nothing about the rest of the span.
- **Repeated keys.** Every value of a repeated JSON key is searched, and a repeated key of tool use makes the response unreadable.
- **Exporters with their own attributes.** Pydantic AI and Logfire write the exchange to `events`, and OpenLIT names requested tools in `gen_ai.tool.name` on the model span. Both are read. So is Google ADK, if its spans hold the replies:
  - ADK 1.x writes them to `gcp.vertex.agent.llm_response` by default.
  - ADK 2.x records no replies on its spans by default, so checks are inconclusive. Set `OTEL_SEMCONV_STABILITY_OPT_IN=gen_ai_latest_experimental` and `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=SPAN_ONLY`, or `ADK_TELEMETRY_SCHEMA_VERSION_OPT_IN=1` for the older spans. The value `true` sends content to log records only, which is not enough.
  - If the model gives a call no id, ADK numbers it as `lookup_order_0`. Such an id is ignored unless a run repeats it.
- **Spans around the model.** Calls and results that a chain or agent span lists in `output.value`, `traceloop.entity.output`, `runphantom.output` or Pydantic AI's `all_messages` have to be covered by recorded runs as well.

The price is doubt about some complete replies:

- JSON about tools or functions (`{"tools": ["hammer"]}`) and examples of tool calls.
- Raw lists of stream events, and message parts of a type that is not known.
- Data nested more than 24 levels deep.
- For closed lists only, JSON that pairs a name in program style with an object (`{"intent": "refund_request", "entities": {}}`).
- A streamed ADK reply without token counts, because nothing else ties its two spans together.
- A streamed request that failed before its first chunk, if the exporter records it as a success with an empty reply, as OpenLLMetry can.
- Streamed calls in older Logfire versions. Up to at least 4.41 they record no tool calls for streamed Anthropic replies, and 4.10 records no reply at all for streamed OpenAI Responses calls. Version 6.3 records both. Text completions are not affected.
- Streamed LangChain replies if both LangChain and the SDK of the provider are instrumented by OpenInference, because the inner span has neither a reply nor an id. Instrument only one of them.
- Semantic Kernel for Python, because it writes replies to log records only.
- A check for a tool whose definition a span prints inside JSON, as in `Tool(name='issue_refund')`.
- Replies that an exporter prints as text inside JSON, as OpenInference does for Haystack 2.
- Replies of a server that gives every response the same id, if two libraries trace them.

These limits can still hide a call:

- Several model calls can share one span that shows only the last reply, as with the automatic function calling of the Google GenAI SDK. If the tool run is lost as well, nothing shows that it is missing. The same holds for calls that no span records, such as OpenAI Responses calls under older OpenLLMetry versions (0.40).
- A sentence is not searched for names. "Calling issue_refund now" is only text, and so is a call in Base64, percent encoding or another encoding that is not JSON.
- A call that a prompt taught the model to write as text can be cut before its marker is complete, such as `Action: issue_refund` without `Action Input:`. If the exporter does not mark the cut, it reads as prose.
- Some models write calls as text in other forms: Cline's own tools (`<issue_refund><amount>`), pythonic calls (`[issue_refund(amount=249)]`), DSPy fields and printed Vertex objects. These put a named tool in doubt, but **allowed** and other closed lists do not see them.
- Text that a response itself marks as text is what the model said. It can put a named tool in doubt, but **allowed** and other closed lists do not see it. The same holds for JSON answers in reply attributes, for a name without arguments, for a name used as a key, and for a one-word name such as `refund` in an unknown shape.
- A call listed under a field for sources, such as `citations`, `annotations` or `sources`, is taken as an earlier result that the reply cites. It puts the tool it names in doubt, but **allowed** and other closed lists do not see it.
- A span around the model counts only for calls in a known shape. Data there that is cut, unknown or only printed gives doubt about a tool only if its text names it as one, as in `tool_name='issue_refund'`.
- Some exporters use span types and names of their own. Model calls of MLflow, Langfuse and Semantic Kernel are recognized, and so are the outputs that Haystack's own tracer writes if its content tracing is on. If it is off, which is the default, a tool request without a recorded run is missed. The tool runs of these exporters are not recognized, except those of Semantic Kernel. A tool that they show stays in doubt instead of counting as run. Genkit spans (`genkit:output`) are not recognized at all. OpenLLMetry for CrewAI and AutoGen's own tracing write no model spans. Traces with only such spans have no recorded model call, so an absent tool stays unknown. If another library records one model call beside them, their tool requests are missed. Send the OpenTelemetry `gen_ai.*` attributes, or instrument the model library as well.
- DSPy chain spans with `next_tool_name` or `tool_name_0` are not read. The model span below them usually is.
- A field that labels a provider, a category, a reason or a format is not taken as the name of a call for closed lists, even beside an object.
- Attributes and events under names that do not speak of a response, an output, a completion or tool calls are not read. Events are kept only if their name starts with `gen_ai.`.
- A mask that looks like letters, such as `issue_xxxx`, reads as a name.

One more reading is deliberate: a complete reply that ends with the literal text `[TRUNCATED]` looks the same as a cut one, so it is unreadable. A reply with a stray quote, such as `{"width": 5", "h": 3}`, is readable if its brackets close and only prose without quotes or brackets follows.

One case costs more doubt than it should. A chain whose output keeps earlier turns under `chat_history` or a nested key such as `{"agent": {"messages": []}}`, or ends without a new user message, can count the calls of those turns again.

Every model input that repeats the conversation is read again, so the time grows with its size. On an Apple laptop, a trace of 4,801 spans took roughly 0.1 s without recorded inputs, 0.3 s with 5 earlier steps in each input (6 MB) and 1.2 s with 30 (27 MB). The slowest traces that we built took much longer on a four-core Linux machine: 5 to 6 s for 450 inputs that hold nothing but tool calls (18 MB), and 8 to 13 s for 270 to 280 replies of 40 to 60 KB each that are one large JSON answer or dense key-value text. Ordinary code and prose of that size took 3 s. The daemon answers no other request during that time. The time is linear in the size of the text, and one reply of the largest stored size takes about 0.1 s at most.

Names are kept with the snapshot, up to 8 KiB. A trace whose responses state more than that leaves every absent tool in doubt.

Exporters report what they drop from a span:

- **Dropped attributes** make a model response unreadable unless one attribute lists the whole response, such as `gen_ai.output.messages`. Reply text or indexed fields alone do not show that no tool call was dropped beside them. A span that lost attributes and no longer states its role counts as unreadable too.
- **Dropped events** count if a model event is left, or if no attribute holds any of the response. Streaming SDKs drop chunk events and still write the reply to the attributes, so those traces stay decisive. A tool call that only a dropped event held is then missed.
- **Long events** are stored up to 4,096 characters for each value. A longer response that is sent only as an event is unreadable, even with the finish reason `stop`, because some providers report `stop` for tool calls as well.

Some gaps leave no trace and cannot be detected: a finish reason that stands for several calls, and a model input that was cut. Shared project checks do not store span events, so a response recorded only as events counts as unreadable there. Every tool check needs a finished trace; an unfinished one is inconclusive even if it already holds a violation. Instrument tool execution as well as model calls before relying on **forbidden** rules.

Tool-argument rules compare a declared JSON path in the captured arguments of a named tool with an expected JSON value. Choose **at least one** or **every** matching call. No matching calls fail when identity coverage is complete. At least one proven match satisfies the first mode; one proven contradiction fails the second. Missing, malformed, redacted, or truncated arguments leave the remaining question inconclusive. JSON numbers that change during JavaScript parsing are rejected in expectations and unavailable in captured arguments; encode exact identifiers such as `9007199254740993` as strings. A completed tool call can have known arguments even if execution failed; use an error rule when execution success is required. Historical snapshots without argument evidence remain readable and unavailable for this check; they are never filled from later source edits.

Every check is **pass**, **fail** or **inconclusive**, with its expected and observed values and a reason. `run-ending.ts` reads how the agent stopped, and every result goes through `withholdPass`: only a run that finished can pass. An error on the outermost step, a last model call that failed without a later one that worked, and a reply that was cut off or filtered leave a pass inconclusive, whatever kind of check it is. The call that wrote the reply decides, so a title or a guardrail call that was cut beside it changes nothing, unless it was cut before its first word. That call is only known if the outermost step holds the reply as the model wrote it. Otherwise the last model call decides, and a text that was cut before it counts too, unless a later call made up for it: one that was shown exactly the same, or a longer answer that goes on from the cut text or follows a mere word. Three more limits: a side call that fails after the reply leaves the run open, because an agent can also repeat an old text after a failure. If the real call failed for good and only a later side call worked, the trace looks like a retry. A run that stopped at a step limit counts as finished. So does a run in which a step beside the reply failed and the step around both ended well, because the agent may have dealt with it: add an error rule for that. A failed chain that stands directly below a web request, beside the answer, is different: it looks the same as a failed answer, so the run is held. A failure stays a failure. A judge is still asked, because it can find one. A score from 0 to 1 stays on the result, and written requirements that seem met count for nothing. Saved runs from before this was recorded are read again when they are regraded, and stay inconclusive if their trace is gone or has changed. A case fails when a declared rule fails. If no rule fails but some evidence is unavailable, the case is inconclusive. Empty cases and datasets cannot produce a successful experiment.

An empty reply is judged only when the capture proves it: the exporter recorded every model call and they only asked for tools, the last model call recorded a whole empty provider response or reports 0 output tokens, or Run Phantom recorded a prompt run itself. Otherwise the reply may simply not have been captured, so every check of it is inconclusive and the reason says to turn on content capture. It is also inconclusive if a model call wrote an answer, which the last one does not take back by stating an empty reply, and the agent span holds an empty reply, because a wrapper around a stream often records none. `""` and `null` count as empty as well.

The reply has to be the whole reply. Checks of it are inconclusive if the capture stops in the middle of a message or inside a sentence that a model call wrote in full, or if a hash stands in its place that no tool returned. What a model only thought, and the bytes of a file, are no part of it. If no reply of the agent was recorded and the last model call asked for a tool, as when a loop reaches its limit, the agent did not finish, so the run passes no check. A tool that the provider ran itself and answered from, an object generated through a forced tool, and output tools such as `final_result` are answers and not such a request. An agent that ends on purpose with any other tool call has to record its reply on its own span.

Unknown usage is displayed as **Unavailable**. Cache and reasoning details are not added to totals a second time. Ambiguous nested usage is withheld instead of double-counted. Duration is the wall-time window of captured completed spans. Cost budgets count the same model calls as the runs table, each with its reported USD cost or else its list price. If one of them has neither, or its reported costs conflict, the cost is unknown and the check is inconclusive. These are measurements of captured spans, not a guarantee of complete instrumentation or task correctness.

## Tool policies

Choose **A tool is called at most a number of times** to count one named tool, including
attempts that returned errors. For instance, set the tool to `refund`, **At most** to `1`,
and **With the same (optional)** to `refundRequest.id`. Use a stable string shared by
retries. A different ID on every attempt will hide duplicates. Leave it empty to count
every call to that tool in the run. This check also passes with zero calls. Add
**A tool is called** if at least one must occur.

A missing, redacted or non-string grouping value makes the check inconclusive unless a
known group already exceeds the limit. The group values stay out of check results.
This checks captured attempts. Confirm durable writes separately with a server receipt.

For a list of tools, add **A tool is called** and pick a **Condition**:

- **are the exact calls, in order** requires the entire named sequence without extra
  calls. Steps that overlap in time cannot establish an exact order.
- **are the exact calls, in any order** allows parallel calls and preserves repeated names.
- **are the only tools that may be called** permits any number of calls from a closed list.
- **are called in this order** still allows extra calls.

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

**What changed in revision N** on the dataset page compares the latest revision with the one before it. Choose an older revision to see everything that changed since, case by case. **Bring back** adds a deleted case again, **Undo changes** puts one case back as it was, and **Use revision N again** does so for the whole dataset. Each of them saves one new revision and leaves every other revision and experiment as it is. A case that comes back keeps its frozen source response, even when the source run is gone. If the dataset has stable keys, a single case that comes back never takes the key of another case, and a whole revision gets the keys it had. The request is `POST /api/evaluations/datasets/:id/restore` with `{ version, expectedVersion, caseIds? }`.

Experiments freeze the selected revision, every candidate snapshot and the evaluator versions before scoring. Completed machine scores remain unchanged. Comparisons require compatible evaluator/snapshot versions and identical dataset revisions and case membership. Every case contributes to the denominator, including inconclusive results. A missing measurement yields an unavailable delta.

Tool arguments use `toolargs:3`, tool names and sequences use `trajectory:2`,
attempt limits use `toolcount:2`, or `toolcount:3` for each value of an argument, tool-call budgets use `toolbudget:1`, and
JSON-path checks use `jsonpath:1`. Text, JSON syntax, other budgets and recorded
error checks retain `code:2`. Tool paths, limits, values and answer shapes use
`calls:2`, `limit:2`, `value:2` and `shape:2`. A text that must not appear uses `forbidden:1`, or
`value:3` with options, because it is looked for in every message to the user and not only in the last reply. The tool versions changed when these checks began to
need proof that a tool did not run. Results with the earlier versions still open,
but they cannot be compared with newer ones, and the comparison says so. A tool path
whose ignored paths name every entry of a list with `*` uses `calls:3`, because `*` matched
nothing in a list before. Other tool paths stay on `calls:2`. Model
rubrics use `rubric:2` so that stricter handling of duplicate fields, rounded
scores and contradictory completion markers stays visible in the evidence.
The CLI still reads historical `code:1`, `code:2`, `rubric:1`, `toolargs:1`,
`toolargs:2`, `toolcount:1`, `toolcount:2`, `trajectory:1`, `calls:1`, `limit:1`, `value:1` and
`shape:1` results. A regrade does not certify older tool evidence: a run saved before
Run Phantom looked for a model call keeps its recorded failures, and any check that
needs an absent tool asks for a new run. Comparisons and repeated trials require the same
evaluator version for each corresponding rule. Re-evaluate both sides of a
comparison when a rule version has changed.

Human pass/fail reviews and notes are separate, append-only decisions. They do not rewrite automatic scores. Deleting a source run or dataset preserves frozen experiment history. Clearing all local data removes evaluation history and cancels active jobs.

## Repeated-trial evidence

The [trial matrix guide](./trial-matrix.md) covers recurring checks, unresolved cases, review disagreements and links back to individual experiments.

In **Evaluations → Experiments**, tick 2–20 completed or cancelled experiments from one frozen dataset revision and choose **View as repeats**. Every selected case and trial stays in the denominator. The same captured run cannot appear twice for a case, including when it was graded again under another experiment name. Distinct captures do not establish independent sampling or identical agent configuration.

The analysis shows passing, failing and inconclusive outcomes, the observed pass fraction, and resolved coverage. Unresolved-outcome bounds range from the fraction already known to pass to the fraction that could pass if all inconclusive outcomes passed. This range reflects missing evidence; it is not a confidence interval. A cancelled or errored experiment keeps its available case results but prevents the all-trial gate from passing.

Download the versioned JSON analysis to retain its exact selection, dataset hash, evaluator versions and compact outcomes. The operation reads frozen experiments without replay or provider calls. Missing history, active experiments, incompatible definitions and selections exceeding 64 MiB of stored evidence reject as a whole; the report is capped at 1 MiB. The HTTP operation is `POST /api/evaluations/analyses/repeated-trials` with `{ "experimentIds": ["FIRST_ID", "SECOND_ID"] }`; MCP uses `eval_run` with `action: "analyze"` and the same `experimentIds`.

## Numeric distributions and trends

Use the **Score distribution** section of Evaluations to analyze one precise frozen check or one captured metric across 1–20 compatible finished experiments. Actual zero stays known; unavailable observations remain excluded. Numeric preferences describe the selected direction and never change automatic verdicts. The current analysis can be downloaded without raw trace payloads or private compatibility hashes. See the [distribution guide](./distributions.md) for selection, units, keyboard scrolling, API fields and limits.

## Optional model grading

A [model judge](../../docs/evaluation-judges.md) can check written requirements against the tool path (`rubric:3`), with a call and a cost limit. An older rubric rule (`rubric:2`) can request an OpenAI or Anthropic score using credentials configured through Run Phantom's existing Settings or environment. Starting such an experiment requires an explicit opt-in to send the selected, bounded trace data to that provider. Local rules and browsing need no provider call.

The result records the rubric, provider, model, threshold, score and explanation. Model judgment is advisory evidence. Missing credentials, unavailable input, invalid responses, cancellation and provider failures produce an inconclusive check. A `rubric:3` judge is also asked about a run that was not recorded in full. It is told what is missing, and only a failure stands. `hidden-values.ts` first reads all recorded text of such a run, and without its mark `nothingHidden` nothing is sent. A `rubric:2` score still needs the whole reply. Judge calls cannot run tools, execute test-definition code or select an arbitrary endpoint.

Anthropic grading uses its JSON-schema output format and requires a compatible model; Haiku 4.5 was exercised in live acceptance. OpenAI grading requests JSON-object output. Both providers' responses still undergo local score, explanation and completion validation. See [Anthropic's structured-output documentation](https://platform.claude.com/docs/en/build-with-claude/structured-outputs) for model compatibility.

Jobs expose progress and cancellation. Restarting the daemon preserves completed checks and marks unfinished work inconclusive; it does not silently resume external calls. A completed failure remains visible when another case is interrupted.

## MCP and API

The existing MCP server includes `eval_dataset`, `eval_run`, `eval_compare` and `eval_review`. These use the same `/api/evaluations` service as the UI. Starting a job returns its ID and state; clients can poll or cancel it. Model grading remains opt-in through MCP as well.

`eval_run` with `action: "report"`, `experimentId`, and optional `baseline` returns a compact report and strict quality gate. The HTTP equivalent is `GET /api/evaluations/experiments/:id/report?format=json`; use `format=junit` for XML and `baseline=ID` or `baseline=approved` for a compatible comparison. Reports include identity, versions, case counts, verdicts, and bounded code-check reasons. They omit raw prompts, responses, rule expectations/actual values, and free-form model explanations. Report generation does not change saved scores or make provider calls.

`runphantom eval check --experiment ID --format junit --output results.junit.xml`, or `bun scripts/check-evaluation.ts` with the same options in the repository, writes a new report file and returns 0 only for a complete passing experiment. Failed and inconclusive outcomes return 1; an unfinished or interrupted experiment, operational errors, incompatible comparisons, an experiment that ran only some chosen cases, and results from an unknown check version return 2, because no decision is possible. A case that has no run counts as inconclusive. An existing output file is not overwritten. JUnit uses failures for contradicted checks and errors for inconclusive evidence or an unfinished experiment gate. All cases remain in the denominator. Optional baseline comparison does not excuse preexisting candidate failures.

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
