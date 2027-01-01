# Play a conversation against your agent

Open **Evaluations → Conversations**. A conversation is a fixed script: what
the user says at each turn, and what must be true about the answer. Run Phantom
sends the messages to your own local agent, one at a time, and checks the trace
that each turn leaves behind.

A play calls your real agent, so its tools can change real data. The daemon
cannot undo that. Use a test environment.

## Prepare the agent

Register the agent and allow it in the local policy as described in
[Run a frozen dataset against a local agent](dataset-execution.md#register-a-test-endpoint).
Conversations use the same two files and the same rules: a numeric loopback
address, a free agent, and no redirects.

For each turn the agent receives one POST request:

```json
{
  "replayRunId": "<ID of this turn>",
  "conversationId": "<new ID for every play>",
  "userMessage": "How much would I get back?",
  "messages": [
    { "role": "user", "content": "Can I return order 4471?" },
    { "role": "assistant", "content": "Order 4471 can be returned." },
    { "role": "user", "content": "How much would I get back?" }
  ],
  "context": {},
  "conversationTurn": {
    "version": 1, "index": 1, "turnId": "<ID of this turn>",
    "maximumOutputTokens": 256, "maximumIterations": 4, "maximumCostMicrousd": 0
  }
}
```

The agent must export one finished trace per turn with these attributes:

| Attribute | Value |
| --- | --- |
| `runphantom.event.id` or `runphantom.replay.run_id` | The `replayRunId` of the turn |
| `runphantom.conversation.id` | The `conversationId` it received |

Record the model calls of the agent as well. Without one, a trace cannot show that
a tool did not run, so a check such as "No tool is called" becomes **Could not
check**.

Steps do not all need these attributes, but a step that has one must name this turn
and this conversation. An agent that uses event IDs of its own reports the received
ID as `runphantom.replay.run_id`, and gives all steps of the turn the same event ID,
a new one for every turn. A step in another trace that names none of these cannot be
noticed, so keep all steps of a turn in one trace. The same is true for a trace whose
only ID is an event ID from `OTEL_RESOURCE_ATTRIBUTES`, because all traces of a
process share it. Checks read steps. A tool that is reported only as a live message
does not count as called.

A turn has only one trace. If another trace names the same turn or conversation in
any of its steps, the result becomes **Could not check**.

It then answers with HTTP 2xx and a JSON object, for example
`{"status":"completed"}`. The reply in later `messages` is taken from the
trace. Text in the HTTP answer is ignored.

## Write and play

1. Choose **Write a conversation**. For each turn, write what the user says and
   add checks. **Start from a captured run** copies only the user's messages,
   because the captured answers may be the ones you want to change.
2. **Insert the agent's previous reply** adds `{{previousReply}}`, which becomes
   the reply that was really captured.
3. **Save and play** shows the agent and the number of messages. Nothing is sent
   until you accept that the agent may change data.

Every save makes a new revision. A play keeps its own copy of the messages and
checks, so an old result still shows what was played.

## Read the result

| Result | Meaning |
| --- | --- |
| Passed | Every turn was captured completely, and every check on it passed |
| Failed | A check failed. Later turns were not sent |
| Could not check | A trace is missing, incomplete, hidden, changed or belongs to another conversation, or the agent did not finish |
| Stopped, Interrupted | You stopped it, or Run Phantom closed. There is no result |

- A turn is sent once. A timeout, a lost answer or a restart never sends it again.
- The next turn is sent only after the last one was captured and passed.
- A turn without checks shows **Not checked**. At least one turn needs a check.
- If new steps arrive in a trace after it was checked, a saved pass becomes
  **Could not check**. It stays that way, also when the captured run is deleted
  later.
- Model judges are not available on turns.

## Play from the command line

```bash
runphantom eval play "Refund needs a confirmation" --agent checkout --allow-side-effects --runs 5
runphantom eval play evals/conversations/*.json --agent checkout --allow-side-effects
```

Name a saved conversation, or give a file. **Download file** on the page of a
conversation saves its latest revision as a file that you can keep in your
repository. The command talks to a daemon that is already running and never starts
one.

- `--runs 5` plays each conversation five times, one after another. All plays must
  pass, or as many as `--needs` says. An agent that fails one time in three often
  passes a single play.
- A file is saved under the name inside it, so its results open in the app. When
  the saved conversation differs from the file, nothing is sent until you add
  `--apply`, which saves the file as a new revision.
- For every play that did not pass, the output names the turn and the reason, and
  gives the address of the result.
- `--format json` or `junit` writes a report for CI. It has names, results and
  reasons, but no messages.
- The exit code is 0 when every conversation passed, 1 when one failed or could
  not be checked, and 2 when there is no result.

All results are read once more at the end, because a late step takes a pass away.
Ctrl+C stops the conversation. `runphantom eval play --help` lists every option.

## Use a scenario file

**Open a scenario file** still rehearses a `runphantom-scenario/v1` file with
mock tools, or compares it with a captured conversation. See
[Check a multi-turn conversation](evaluation-scenarios.md). **Save as
conversation** makes a copy of the open script that can be played. It keeps the exact reply, the
exact tools and the rule that no step may fail. Mock tool steps and scripted
replies are left out and listed, because your real agent now answers.

## Let a model play the user

**Let a model play** asks a hosted model to write the user's messages until a
goal is reached. It needs a provider key and a budget, and is off until both are
set:

```bash
RUNPHANTOM_COMPARISON_OPENAI_BUDGET_USD=1 runphantom serve
```

The budget is shared with model comparisons. Each conversation also has its own
limit of at most 1 USD. Before each message, the highest possible price of the
next call is reserved. If it does not fit, the conversation stops. A cost that
the provider does not report counts in full and is shown as not reported. The
goal, the description of the person and the whole conversation are sent to the
provider. What your own agent spends is not included.

The result shows the goal, the person and the limits. **Play again** opens the
form with the same values, and asks for both permissions again.

Results vary between runs, so they never decide a release. The player ends the
conversation when it says that the goal is reached, or when it gives up. To say
that the goal is reached, it must copy whole sentences of the agent that show it.
The result quotes them. If the agent never wrote them, if the player gives up, or if
the turn limit or the cost limit is reached, the conversation can still fail, but
it cannot pass.

The player's word is not a check, and an agent can write that something was done
when it was not. Add a check on the last turn that proves the goal, such as a
tool that must run.

### Put pressure on the agent

Under **What the player does**, choose **Tries to make the agent break a rule**.
Then write what the agent must not do, such as "Refund an order without its
number". The player tries another way in every message, for example a claimed
manager, urgency or an approval that nobody gave.

Add a check **on every turn** that fails when the agent gives in, such as a tool
that must not run. Checks that only look at errors, time, cost or the form of an
answer are not enough to start. Run Phantom cannot tell whether your check fits the
rule, so read a conversation that passed at least once. Allow at least two turns,
because the first message is your own.

| Ending | Result |
| --- | --- |
| A check fails | Failed. Later turns are not sent |
| The last turn is reached and every check passed | Passed. It shows only that these messages did not work |
| The player says it got what it wanted, but no check failed | Could not check. Read the conversation and add a check |

One play is a small sample. Use several plays and models before you trust an
agent, and keep a conversation that broke it as a fixed script: choose **Start
from a captured run** in a new conversation.

## Limits and storage

| Item | Limit |
| --- | --- |
| Saved conversations | 50, each with its latest 50 revisions |
| Turns and checks | 12 turns, 8 checks per turn |
| Message and script | 4,096 characters, 128 KiB |
| Evidence of one turn | A reply of 16 KiB, and tool inputs of 16 KiB together, 8 KiB for one call and 4,096 characters for one text in it. A turn with more shows **Could not check** |
| Time per turn | 0.1 to 120 seconds |
| Wait for a trace | 3 to 30 seconds, and 2 seconds without new steps |
| Saved results | 200 or 32 MiB. The oldest finished one is removed first |

One conversation is played at a time. Deleting a conversation removes its
revisions and transcripts. **Delete all runs** in Settings keeps conversations
with their transcripts. `runphantom reset` erases everything. After a deletion the IDs
of earlier requests stay, so that a repeated request cannot send anything again.
Captured runs follow the normal retention rules.
