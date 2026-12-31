# Evaluation checks

A case is one input with the checks a good run must pass. Each check says
**Passed**, **Failed** or **Could not check**. The last one means that the
captured run did not hold enough evidence to decide. It never counts as a pass.

## Create a case from a run

Open a run and choose **Create regression case**. The input is copied from the
run, and Run Phantom suggests checks from what happened in it. If a passing run
with the same input exists, you can compare with it: the suggestions then name
the calls that differ. Beside a check on a tool that failed or ran too often,
Run Phantom suggests that the tool is called at all. Otherwise an agent that never
calls it would pass. Remove that check if the right fix is not to call the tool,
for example because the agent has to ask first.

Each check shows its result for the open run while you edit. This preview uses
the same code as an experiment, saves nothing and never asks a model. A case
made from a bad run should have at least one failed check. If every check
passes, the case would not have caught the problem.

If the run does not show what it was asked, for example because several agents took
part, write the input yourself. A case without an input could never be checked. See
[Agents that are built with a framework](run-your-own-command.md#agents-that-are-built-with-a-framework).

Saving adds one revision to the dataset. If someone else changed that case in
the meantime, you choose which version to keep.

## Checks

| Check | What it compares |
| --- | --- |
| Response | Exact text, contains, does not contain, starts or ends with, a pattern, or similar to a text. |
| JSON field | One field of the response: equal, one of several values, a range, a length, a type, or that it exists. |
| Shape | Fields and types of a response, tool input or tool result. Learn it from a run, then edit it. |
| Tool is called, never called, or the only one allowed | Tool names. Calls that ended in an error count too. |
| Tool path | The calls in order or in any order, with all, some or none of their arguments. Extra calls can be refused. |
| Tool is called and works | At least one call that did not end in an error and did not return one. |
| Number of calls | At most a number of calls, for the whole run or for each value of one argument, such as one refund for each order. |
| Calls with the same input | At most a number of calls of one tool with exactly the same input. It finds an agent that goes in circles, whichever tool it calls. |
| Tool input or result | One field, for every call, at least one call or the last call. |
| Tool input fits its declaration | Every call of one tool or of any tool: fields that are missing or of a wrong type, values outside the declared limits, and invented fields if the declaration forbids extra fields. |
| Limits | Tokens, time, cost, model calls, tool calls, or the time that tools take. Cost is what the model calls reported. For a call that reported none, it is the list price of its model, and the result says so. |
| Steps that fail | None, or a fixed number. |
| Your own check | A result that your code adds to the trace. See below. |
| Model judge | A score from a model. An experiment asks before it sends data to a provider. |

Some rules apply to all of them:

- Only a run that finished can pass. If the run ended with an error, its last model call failed (a used-up quota, for
  example), or the reply was cut off at the output limit or by a content filter, the agent may have stopped before it could
  make the mistake. Such a run can fail a check but never pass one, and the reason says what happened. A model call that failed and then worked is
  no problem, and neither is a failed tool that the agent dealt with.
- An agent can put its reply together from what several model calls wrote. The run cannot pass if the text of a cut call
  stands in the reply, has 20 letters or more and no later call went on with it. Of a part that is missing, because its call
  failed or was stopped before its first word, Run Phantom knows only if at least two other parts are there, one of them had
  the same instructions, and all were asked something different.
- If a tool fails and no model call follows, the run cannot pass, unless the same tool worked afterwards with the same input.
  That is also so when the agent returns the text of the failed tool.
- If a model call states no reason for its end, only clear signs of a break are noticed, such as a comma, "and", "the" or an
  open code block at the end of its text.
- An exception that is recorded without a status counts as an error if the model call has no reply and states no reason for its end, or if it is on the agent
  and nothing went on after it. The SDK for Python marks every exception that is recorded by hand as caught, so set the status
  of the agent as well.
- Record the reply on the step of the agent. Without it, Run Phantom has to find the reply among the model calls. If the
  agent asked for a tool and a later call shows no clear trace of that request or its result, that call may only have
  written a title, so the run cannot pass. The same goes for a failed model call when the later calls were asked something else.
- Record the question on that step too. A long prompt does not get in the way of limits on tokens and failed steps, but if the question stands
  only in a prompt of more than 64 KB, an experiment cannot tell what the run was asked and decides nothing. The preview of a check
  still works. If a step around the model calls, such as a graph that repeats all messages, is longer than 64 KB, checks of the
  reply cannot decide either.
- If a graph or a workflow states as its result what an earlier model call wrote, that call is checked, and not a title made after it.
  If the last text stands in the result as well, beside the messages, choose the response step yourself. If the result does not
  show which call replied, the last model call counts.
- Record what the model calls were shown and wrote. If a model call failed and another model followed, Run Phantom cannot
  tell a second try from a title without it, and such a run may not pass.
- If a second agent got the same question and its reply is not recorded, choose the response step yourself.
- The response is what the agent wrote after its last tool result. Words before a tool call, such as "I will look that up", are not part
  of it. Exact text, "contains", patterns and JSON read only this response.
- "Does not contain" reads everything that the agent wrote to its user in the run, also before a tool call. If the text is there, the
  check fails and names the step. If a part of these messages was not recorded, or is masked or cut, the check cannot decide. So
  record what every model call answers. A call that failed before anything arrived wrote nothing. What the model only thought, tool results, titles from side calls and the words of a
  sub-agent do not count. If the text stands in a draft, in another answer to the same question, or in the words of another agent that may have spoken to the user, the
  check cannot decide either.
- Text and numbers are different. The text `"129"` does not equal the number `129`.
  "Number of calls" for each value is the exception: there `7` and `"7"` are the same.
- Text is compared the way it looks. The two ways to store `é` are the same letter, special spaces count as spaces, and characters that take no room are skipped. Exact text only ignores how accents are stored.
- A field path uses dots, such as `order.items.0.sku`. A path that is not there fails the check.
- If the model asked for a tool and the trace has no step for it, checks on that tool cannot be decided. If a reply was
  cut, withheld or not captured at all, it might hide such a request, so no tool can be proven unused.
- "Response is valid JSON" needs the whole response to be JSON. Fields and shapes do too, unless you allow JSON in a code
  block or between other text (`"inText": true` in a file). Then the one JSON object or list of the response is read. The check cannot
  decide when there are two, in a code block or not, or when the text around it looks like more JSON. Broken or cut JSON fails.
  Between words, `{}` and a list without objects, such as `[1]`, do not count as JSON.
- An ignored argument of a tool path can name every entry of a list with a star: `items.*.lineId` ignores the line ID of each item
  and still compares the rest. The number of entries is compared too. To leave out the whole list, ignore `items`.
- If the checked text is JSON, "contains" and "does not contain" also read the texts inside it, so `€129` is found where JSON writes `\u20ac129`.
- "Contains" finds text inside longer words too: `4` is found in `14`. With "Whole words and numbers only" (`"wholeWords": true`)
  it is not, nor in `4.5`, `-4` or `4k`, but `4` is found in `4 kg` and `4kg`, and `129` in `129.00`. In `4,5`, which can be one number or
  two, and beside a mask the check cannot decide. Chinese, Japanese, Korean, Thai, Arabic and Hebrew
  text is searched as before, because its words have no such edge. Expected answers from an imported file use this option, unless you choose an exact match or the answer has fields.
- Models often write `can’t` with a curly quote or a long dash for a hyphen. `"ignoreTypography": true` treats these like the plain
  characters. A failed "contains" check says when only the letter case, such characters or a longer word stood in the way.
- Unreadable, redacted, masked or cut-off values cannot be checked. They are never treated as empty.
- A response of up to 16 KB can be checked. A longer one is **Could not check**, and the reason says so. Only "does not contain"
  still fails, if the text stands in the first 16 KB of a response of up to 64 KB.
- A response that holds `[REDACTED]`, `[TRUNCATED]` or `[UNAVAILABLE]` cannot be checked, because these mean that a part of it is missing.
- A mask is a marker in brackets such as `<masked>` or `<EMAIL_ADDRESS>`, four or more stars, or a crossed-out
  group such as `XXX-XX-1234` or `***-**-1234`, and the word `REDACTED` in capitals. A mask in another form is read as ordinary text. Text beside a mask still counts.
- **A call that must work.** "Tool is called" also counts a call that failed. Choose **Must work** for a call in a tool
  path, or add **A tool is called and works**. A step marked as failed does not count, and neither does a result that
  reports an error, such as `{"success": false}`. A retry that works is enough. The check is **Could not check** if the
  result was not captured, is longer than 16 KB, hides its state behind a mask, or only reads as if something went wrong.
  The wording of a result is read in English only. A tool that reports errors in another language has to return a success flag
  or a field named `error`, or end its step with an error.
  For a tool that looks something up, only the frame around its answer can prove a failure. A pass means that no failure
  was recorded. An empty answer or the state "pending" passes too, so it does not prove that the work was done. Evidence that an
  older version saved does not show whether a step recorded an error without ending in one.
- "Similar" counts the words that both texts have in the same order (ROUGE-L). Upper case, punctuation, signs and symbols
  do not count, so "-5" and "5" or "$5" and "€5" are 100% alike. It says nothing about meaning: "was refunded" and "was not
  refunded" are 80% alike. Use a model judge for meaning.
- A tool declares its input as a JSON Schema, and most libraries record it with each model call. Types, required and extra
  fields, allowed values, lengths, ranges, lists and nested forms are compared. If the schema uses anything else, such as a
  pattern or a format, or if no model call recorded it, a call that has no other fault cannot be decided, and the reason
  says why. An extra field is a fault only if the schema has `additionalProperties: false`.
- What counts is the input that the model asked for, also when the library refused the call or changed the input before the
  tool ran. The input of the tool step is compared only if the request was not recorded. It can hold a `_meta` field that the
  library added, so if the schema forbids that field, the call cannot be decided.
- The calls are compared when a run is graded with this check. If you add the check later, grade the run itself again. A
  regrade of the saved results cannot decide it.
- Calls have the same input when every argument is the same. The order of the fields does not matter. If an input was
  lost, hidden, shortened or could not be read, and it could change the answer, the check is **Could not check**. So is a
  repeat that may be one call recorded by two steps, one inside the other.
- If two steps may be two records of one call, a check that counts calls decides only when one call and two calls give the same answer. That is so if they ran at the same time and share a call ID, or come from two tracing libraries with the same tool and input.
- The reasons in JSON and JUnit reports contain no captured text. The app shows the recorded value next to a failed check.

### Patterns

A pattern is text with slots. It must match the whole text, so add `{any}` at
both ends to find something inside a longer reply:

```text
{any}refunded ${number}{any}
```

The slots are `{number}`, `{integer}`, `{word}`, `{space}` and `{any}`. Write
`{{` and `}}` for braces. A pattern reads at most 16 KiB of text. This is not a
regular expression, so no pattern can stall the daemon.

## Report a check from your own code

Your agent can report a result that only your code can know, such as whether a
ledger matches. Add an OpenTelemetry span event named `runphantom.check` to any
span of the run:

```ts
span.addEvent("runphantom.check", {
  "runphantom.check.name": "refund-matches-ledger",
  "runphantom.check.result": "pass",
  "runphantom.check.score": 1,
  "runphantom.check.reason": "One ledger entry of 129.00",
  "runphantom.check.version": "3",
});
```

| Attribute | Value |
| --- | --- |
| `runphantom.check.name` | Required. At most 128 bytes on one line. |
| `runphantom.check.result` | Required. `pass`, `fail` or `inconclusive`. |
| `runphantom.check.score` | Optional. A number from 0 to 1. |
| `runphantom.check.reason` | Optional. The first 240 characters are kept and shown in the app. |
| `runphantom.check.version` | Optional. At most 64 characters. A case can require one version. |

Report each check once in a run. A check that is reported twice cannot be
decided, even if the last report passed. Otherwise an agent could repeat a
check until it passes. An export that sends the same span again replaces the first
copy, so only the last report of that span is known. If a run has more than 32
reports, none of them can be decided.

## In a dataset file or through MCP

The same checks work in dataset files and in the `eval_dataset` MCP tool. To see how
a check is written, make it in the app and download the dataset file. The schema of
the MCP tool holds every kind with its fields. The case editor saves a new
check as an older kind when that kind can express it. A saved check stays as it is
until someone edits it.
