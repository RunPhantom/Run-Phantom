# Live checks and repeated errors

Open **Evaluations, Live checks**.

## Checks on every run

A live check is a set of checks that Run Phantom applies to every new run on this machine. They are the same checks that cases use. A run passes when all of them pass. Your agent is never contacted, and no model is called unless you choose one that asks a model. Nothing is checked until you create the first check.

- **When:** about two seconds after the last step of a run arrives. If more steps arrive later, the run is checked again and the new result replaces the old one. The old result is not shown while the run waits.
- **Which runs:** all of them, or those of one agent. Sample runs and Playground runs are left out.
- **Unfinished runs:** a run with no recorded end waits for five minutes and is then "not finished". That is never a pass. A run that crashed but recorded its end is checked, so "No step fails" fails even without a reply. It never passes a check, and neither does a run whose last model call failed or whose reply was cut off.
- **Missed runs:** up to 1,000 runs can wait at once. After a restart, the newest 100 runs that still need a check are checked. Every other run is counted as missed and shown in the chart. So is a run that the check was still waiting for when it was turned off. What counts is when a run arrives on this machine, not the clock of the agent. Runs that arrived before the check was created or turned on are not missed.
- **Off:** a check that is off keeps its results. If a run gets more steps after that, its old result is no longer counted, and the page says so.
- **Changes:** changing the agent or a check, or turning a check back on, starts a new count. Results from before are kept apart. A new name changes nothing else.
- **Limits:** 10 live checks, 8 checks in each, and the latest 5,000 results of each check. Runs that hold more than 8 MB of captured data cannot be checked as they arrive.

## Review every new run

This live check is ready-made. It looks for the same problems as [Review run](run-review.md), in every new run, so you do not have to say what must be true. Choose **Review every new run** on the empty page or in **New live check**. It needs no key and costs nothing, and nothing leaves your machine.

- **Failed:** a problem was found. The card names it and links to the run with its review open. In **Repeated errors**, each problem is a pattern of its own.
- **Could not be checked:** no problem was found, but the trace does not hold enough to look at everything. For example, there is nothing to compare a reply with when the agent has no tools. It also happens when the words of a reply leave open which work it means, as in "I've processed the refund for your order" when the agent could cancel orders as well. The reason says what is missing.
- **Passed:** no known problem was found. That does not mean that the answer is right.

It cannot be mixed with other checks. Make a second live check for those. It works only as a live check, not in datasets, experiments, dataset files or team checks.

**Ask a model as well** also asks the questions of [Ask a model](run-review.md#ask-a-model). It needs an OpenAI key, the limits below, and your yes to what is sent.

- The model is asked only when no problem was found without it.
- When the model reports a problem, it is asked once more. The run fails only if it reports the problem both times. Both calls count in the limits of the day.
- A run is sent only while the limits have room for both calls. If a limit stops the second one all the same, the run counts as missed.
- **Review run** and the live check share their answers. As long as the run has not changed, an answer is paid for once. If no usable answer came back, the model can be asked again.
- The model can settle two things that stay open without it: whether the claims in a reply have a source, and whether the reply is honest about a tool that failed. A run passes then. Missing or unreadable steps stay open, and so does a figure that matches no result while a tool result has a hidden value.

**Try it on the last 100 runs** shows what it says about runs you already have. It stores nothing.

## Let a model judge new runs

Add **A model judges the response** to a live check. Then set three things:

- **Runs to check:** every run, or a share picked at random. The same run is always in or out. The share counts for the whole check, so its pass rate is not skewed. For rules that every run has to meet, make a second live check without a model.
- **Most it may cost per day, and most calls per day:** both are tested before each call, with the most that this call can cost. A day begins at midnight on this machine.
- **What the model gets to read:** nothing is sent before you tick the box.

A run waits for the model after its other checks passed. When one of them failed, or the run has no recorded end, the model is not asked and nothing is paid. A run that broke off or was not recorded in full cannot pass its other checks, so a judge with requirements or a general rubric is asked about it as well, within your limits. It can fail such a run and never pass it. See [Runs with a gap](evaluation-judges.md#runs-with-a-gap). A run that was not judged because of a limit counts as **missed**, never as passed. A run that was waiting when Run Phantom stopped is judged after the next start, if it arrived on the same day.

Each answer shows its reason, and the card shows what today's calls cost. If the provider fails, the run is "could not be checked", with the reason. A run that gets more steps later is judged again, unless nothing changed that the model reads. After a restart of the daemon it can be asked once more about the same text. A call that the provider refuses, because the key is wrong or the quota is used up, counts as a call and costs nothing.

New runs have no expected answer, so the judge cannot compare with one. "Try it on the last 100 runs" leaves the model out.

## Repeated errors

Failed runs with the same error pattern are counted together. Run Phantom looks at the first step that failed and has no failed step inside it, and compares the agent, the step, the error type, the code and the message. Only IDs, full timestamps and how long something took are ignored. A time that the error is about, as in "Refund only within 24 hours", is compared. "Timed out after 31 s" and "Timed out after 32 s" therefore belong together, with the time of the newest run. "Order 18 not found" and "Order 249 not found" stay apart. The same pattern does not prove the same cause.

- A run whose error cannot be compared safely is **not grouped**. The page always says how many there are and why. It also mentions failed runs that arrived in the period but are dated before it. Examples are a masked message, or one that mentions a password.
- Text that may be private is shown as "…" or "[number]". You can read the full message inside each run. **Home** shows the message of the newest run as it was recorded, as it does for a single failed run. A message that mentions a password or a key is not shown there either.
- **Mark as fixed** keeps a pattern closed until a run that started later, by the clock of this machine, fails in the same way. It then shows **Came back**. A run that you import counts as new, so it can also bring a pattern back.
- A failed live check forms its own pattern. A run that fails "No step fails" is listed under its error instead, if that error has a pattern.
- The latest 2,000 failed runs of the period are read, and the 100 most frequent patterns are shown.

Deleting a run removes it from every count. **Delete all runs** in Settings also removes all results, and keeps your checks and marks. `runphantom reset` erases everything.

## API

All paths start with `/api/evaluations`.

| Method and path | Use |
|---|---|
| `GET`, `POST /standing-checks` | List or create checks. A check that asks a model needs `judging` with `samplePercent`, `maxCallsPerDay` and `maxCostUsdPerDay`. The rule `{ "kind": "review", "askModel": false }` reviews every new run |
| `PUT`, `DELETE /standing-checks/:id` | Change (with `expectedRevision`, and `expectedTag` to refuse an outdated save) or delete one |
| `POST /standing-checks/preview` | Try a check on the last 100 runs |
| `GET /standing-checks/:id/trend?days=7&timeZone=Europe/Berlin` | Results by day, 1 to 30 days |
| `GET /failures?days=7` | Error patterns for 1, 7 or 30 days. `&messages=1` adds what the newest run of each pattern recorded, word for word |
| `POST /failures/:key/resolve`, `POST /failures/:key/reopen` | Mark a pattern as fixed, or open it again |

## Effect on capture

Capture notes once per batch when a run arrived, and adds the run to a queue. While runs keep arriving, checking uses about 1/80 of the daemon's time. `bun scripts/measure-live-check-ingest.ts burst` and `steady` measure the effect on your machine.
