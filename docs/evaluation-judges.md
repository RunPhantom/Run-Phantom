# Model judges

A judge check asks a model whether a run met your requirements. Use a code check when one can answer the question. It is free and gives the same answer every time.

## Write a judge check

In a case, choose **Add check**, then **A model judges the response**. There are three ways to judge:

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
- A run that was not recorded in full is judged as well, but it can only fail. See [Runs with a gap](#runs-with-a-gap).
- If a check says that not every tool step could be confirmed, turn off the tool steps in it. The judge can then still answer the requirements that do not depend on them.
- If a message that the agent wrote before its reply was not recorded, the judge is told so, and answers "cannot tell" when such a message could have broken a requirement. A score is given on what was recorded.
- With the tool steps, the judge also sees which calls failed, even when you leave the tool results out.
- If you leave the tool steps out, the judge is told so, and answers "cannot tell" when a requirement depends on them.
- Reasoning is medium for OpenAI reasoning models. You can choose low.

### Runs with a gap

A run can crash before it replies, and an exporter can leave things out. The judge then gets what was recorded and a list of what is missing, such as "The model asked for tool close_account; no execution of it was recorded."

| Answer of the judge | Result |
|---|---|
| Not met: the recorded part clearly breaks the requirement | **Fail**. What a broken run did wrong is still wrong |
| Met | **Inconclusive**, with the gap as the reason. The result counts no requirement as met |
| Cannot tell: the answer depends on the missing part | **Inconclusive**, with the gap as the reason |

If a requirement asks for a complete run or a complete recording, the gap itself can break it.

These are always gaps: no reply, an empty reply that nothing proves, a reply of which only the start was recorded, and a step that is missing or has no end. In a run with a gap, words that a model wrote before a tool ran are no reply, also when the exporter lost the request for that tool. The judge reads them where they were written.

If the agent wrote its last words after the last tool and the run then ended with an error, these words stay the reply. The judge is told how the run ended, and that nobody knows whether the user received them. If everything else was recorded, nothing is missing from such a run, so the rules for a complete run decide what may be sent. It still can only fail.

These are gaps only if the check sends the tool steps: a requested tool without a recorded execution, a model response without content, and arguments of a tool that were not captured, could not be read or were too long to keep. Results of a tool count only if the check sends the results as well. A long value is left out whole and never sent in part.

A check never passes a run with a gap that counts for it. With the tool steps turned off, the judge does not hear about missing tool steps, so the check can pass such a run. A requirement about tools needs the tool steps.

Such a check calls the model, so it counts in the estimate and in your limits. When you start an experiment, regrade one, retry its unfinished checks or try a rubric, you see which checks can fail but not pass before you allow the calls.

Nothing is sent, and the check is inconclusive, when:

- anything in a run with a gap was redacted or masked, or looks like a credential, in any step, attribute, event or link. Other parts of the run may repeat that value. This also stops harmless runs, for example when a prompt holds `[NAME]` or "Never ask for the password: send the link", or when a result shows `****4242`, because nobody can tell these from a hidden value
- Run Phantom cannot say whether a run with a gap hides something, because a value is larger than 64 KB, was dropped or cut by the exporter, or is JSON that was cut or is broken
- the run is complete, also if it ended with an error after its last words, and the reply, or an argument or a result that you chose to send, was redacted or withheld. Leave out the tool results, or the tool steps, to judge the rest
- the system prompt or the conversation is hidden or too long, or the order of the messages or tool steps is not clear
- two steps may be two records of one call, or the run has more tool steps than Run Phantom keeps
- nothing that the agent did was recorded, or the run was saved before Run Phantom looked for missing steps and hidden values
- the answer of a prompt run is not whole, because it has no other part to judge

Some names only look like credentials, and each is allowed in one place: a count of tokens that is a number, the session ID that an exporter keeps in its metadata, the tokens in a list of log probabilities, the signature of a thought, and the fields that a tool declares in its definition without a value, such as a default or an example. Anywhere else, the same name stops the run. A value that a tool was given or gave back has no exceptions.

A score from 0 to 1 still needs the whole input and the whole reply. It has no "cannot tell", so a low score could come from the gap alone. The AI review of a run needs the whole run too.

An experiment from before this rule keeps its results. Its saved runs with a gap were never checked for hidden values, so a retry sends nothing of them. Grade the same runs in a new experiment to have them judged.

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

**Settings → Provider API keys → Model judge** shows whether it is ready. **Try 3 examples** sends three invented conversations to the local model.

## Try a changed rubric

After you review cases of an experiment, choose **Try a changed rubric on the reviewed cases**. The trial judges the same saved evidence again and counts wrong passes and wrong fails before and after. It uses only cases whose single check is a judge, because a review covers the whole case. It changes nothing in your dataset.

These are the cases you tuned on, so expect a little worse on new ones.

## API

A start request with one of these checks needs `judgeConsent`, for example `{ "maxCalls": 20, "maxCostUsd": 0.05 }`, instead of `allowModelJudges`. Add `"reuseJudgeResults": true` to reuse answers. `POST /api/evaluations/judges/estimate` takes the same `datasetId`, `version` and `assignments` and returns what would be sent and the highest cost, without sending anything.
