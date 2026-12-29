# Model judges

A judge check asks a model whether a run met your requirements. Use a code check when one can answer the question. It is free and gives the same answer every time.

## Write a judge check

Choose **Model judge** as the rule type of a case. There are three ways to judge:

| Choice | What the judge answers | What it sees |
|---|---|---|
| Separate requirements | Met, not met or cannot tell, for up to six requirements | What you choose below |
| One general rubric | Yes or no for the whole rubric | What you choose below |
| A score from 0 to 1 | One score, compared with your passing score | The case input, the response, and what the agent wrote to the user before it |

With the first two, the judge always receives the agent's own system prompt, the messages and the response. You choose whether it also receives the tool steps, the tool results and the expected answer of the case.

- One requirement that is not met fails the check. If none is broken and one cannot be decided, the result is inconclusive.
- **Say what must be true.** "The user confirmed the refund before it was made" is clear. "After asking for the refund, the user confirmed it" can be read as a condition, and a requirement about something that never happened counts as met.
- **Capture your agent's system prompt.** Without it, the judge cannot know your agent's rules. The form warns you before you save. A general rubric is then not judged at all, and written requirements say in the result that the prompt was missing.
- Messages from earlier turns and messages sent during the run are included. An image, or a conversation that is too long or whose order is not clear, makes the check inconclusive. Text of other model calls, such as one that sorts requests, is sent under its own name and does not count as a message from the user.
- The judge does not decide on part of the evidence. If a tool result was redacted, shortened or not captured, nothing is sent and the check is inconclusive. Only a long or sensitive text of a helper call is replaced by a note with its length.
- If a check says that not every tool step could be confirmed, turn off the tool steps in it. The judge can then still answer the requirements that do not depend on them.
- If a message that the agent wrote before its reply was not recorded, the judge is told so, and answers "cannot tell" when such a message could have broken a requirement. A score is given on what was recorded.
- With the tool steps, the judge also sees which calls failed, even when you leave the tool results out.
- If you leave the tool steps out, the judge is told so, and answers "cannot tell" when a requirement depends on them.
- Reasoning is medium for OpenAI reasoning models. You can choose low.

### When an agent makes several model calls

Run Phantom puts the conversation together from all model calls of the agent. These cases are uncommon, and it can get them wrong:

- A helper call, such as one that writes a title or grades the answer, has almost the same long instructions as the agent, or runs last. Its text can then appear as a message from the user.
- A helper starts with the same messages as the agent, and the user speaks again later. The new message can then appear as text of unknown origin.
- The agent drops old messages while it uses tools. Something it wrote can then appear after the tool step that followed it.

Give helpers their own short instructions, and open the cited step when an answer looks odd.

If the system prompt changes during the run, the judge receives every version, up to 32 KB together. Above that, versions that differ only in a date or a time count as one, and any other change makes the check inconclusive.

### In a dataset file

```json
{ "kind": "rubric", "provider": "openai", "model": "gpt-6-luna", "rubric": "Refund answer",
  "evidence": { "toolPath": true, "toolResults": true },
  "requirements": [ { "id": "amount", "text": "The reply states the refunded amount." } ] }
```

`rubric` is the name of the check when there are requirements. The terminal and the JSON and
JUnit reports name a requirement that was not met. What the judge wrote about it stays in the app.

## Limits and cost

Before an experiment starts, you see each model, what it receives, how many calls there are and the most they can cost. Nothing is sent until you allow it.

The highest possible price of a call is held before the call is sent. When the limit is reached, the remaining checks are inconclusive. If you cancel or the daemon stops during a call, the full held price counts as spent, and the result says that the request was sent. A model without a known price is refused, because a limit could not be enforced.

A dataset whose judge checks are all scores from 0 to 1 is different. It starts without a limit and without reuse, and you see an estimate instead.

**Reuse results for identical evidence** takes an earlier answer when the model, its settings, the full prompt and the evidence are exactly the same. Answers older than 30 days are not reused. The result links to the experiment it came from.

## Use a local model

Write `~/.runphantom/local-judge.json` yourself. Run Phantom reads it and never changes it.

```json
{ "version": 1, "enabled": true, "url": "http://127.0.0.1:11434/v1/chat/completions", "model": "llama3.3", "maximumOutputTokens": 1024 }
```

- Only you may have access to the file: `chmod 600 ~/.runphantom/local-judge.json`.
- The address must be `127.0.0.1` or `[::1]`, not a name such as `localhost`. Redirects are not followed, and no key is sent.
- The model must answer in the OpenAI chat format.
- Local answers are not priced and never reused. This is not available on Windows.

**Settings → Keys → Model judge** shows whether it is ready. **Try 3 examples** sends three invented conversations to the local model.

## Try a changed rubric

After you review cases of an experiment, choose **Try a changed rubric on the reviewed cases**. The trial judges the same saved evidence again and counts wrong passes and wrong fails before and after. It uses only cases whose single check is a judge, because a review covers the whole case. It changes nothing in your dataset.

These are the cases you tuned on, so expect a little worse on new ones.

## API

A start request with one of these checks needs `judgeConsent`, for example `{ "maxCalls": 20, "maxCostUsd": 0.05 }`, instead of `allowModelJudges`. Add `"reuseJudgeResults": true` to reuse answers. `POST /api/evaluations/judges/estimate` takes the same `datasetId`, `version` and `assignments` and returns what would be sent and the highest cost, without sending anything.
