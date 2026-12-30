# Compare experiments and decide a release

An experiment grades captured runs against one revision of a dataset. It keeps its own copy of the evidence, so its result stays the same when a dataset or a check changes later.

If a check, an input, a tag or an expected answer changes after the experiment, the release gate against the approved baseline says **Out of date** and gives no decision. Regrade the experiment, or run the dataset again.

A result can still be taken back. When Run Phantom ran the agent itself and more steps of that run arrive after it was graded, the case changes to could not check, because the result was based on part of the run. Run it again with a longer [wait for late steps](dataset-runs.md#wait-for-late-steps). Runs that you chose with **Captured runs** keep their result, and the page says when their trace has other steps now.

## Read a result

Each case is one row. Failed cases come first, then cases that could not be checked. Open a row to see its checks, the response, the tool path and your review. **Repeats** appears when each case ran several times, and the verdict then always comes from all runs. **History** shows the last eight full results on the dataset. A line between two columns marks a new revision.

| Key | Action |
| --- | --- |
| `j` / `k` | Next or previous case |
| `1` to `4` | All, failed, could not check, passed |
| `p` / `f` | Choose Pass or Fail in your review |
| `Ctrl` or `⌘` + `Enter` | Save the review from its note |
| `Esc` | Close the case |

## Approve a baseline

**Approve as baseline** makes one finished experiment the reference for its dataset. It must cover every case with one run and no unknown result. Failures have to be accepted by name, and they still block the gate until they pass. Approving another experiment ends the earlier approval and keeps its record. An approved experiment is never removed to make room for new ones.

An approval belongs to one machine. To use it in CI or on another machine, [save it beside the dataset file](dataset-runs.md#keep-the-approved-baseline-in-your-repository).

Run Phantom compares with the approved baseline by default. Without one, it uses the last full result before the candidate and says so.

## Regrade instead of running again

After you change a check, **Regrade** applies the new checks to the saved evidence. It never calls your agent. The result is a new experiment that links to its source.

- A changed input cannot be answered by an old run. The case shows as could not check.
- A case added later has no result until you give it a run. In a comparison it is a **new case**: it must pass, and it is neither a regression nor an improvement.
- A case without a run in the source stays marked as that.
- A saved run shows which tools ran, but not whether a tool step is missing. A regrade therefore keeps every tool result that the recorded calls prove, such as a forbidden tool that ran. The rest shows as could not check. A run graded on the new revision, in a new experiment or added to the baseline, can decide it.
- Runs can be added only to the approved baseline, and only for a case without usable evidence. Each regrade starts from the approved experiment, so a request has to repeat the runs that were added before. The page does that by itself. Only the newest regrade counts, so leaving a run out takes it back. If that regrade stops early, there is no decision until the baseline is graded again. To grade other runs of a candidate, start a new experiment.
- An added run cannot replace a run that failed a check or that a model judged. It must pass every check that the saved run passed, in the form the check had then. An input that differs only in spaces is another input.
- An added run that fails, or that a model still has to judge, needs `acceptFailures`, like a failure in an approval.
- Checks by a model are asked again only after you set a limit.

A comparison regrades the approved baseline by itself when no model is involved. **Retry unfinished checks** asks a model again only where no answer ever came back.

## The release gate

The page, the report and the command share one decision. See [release gates](../src/evaluations/release-gates.md) for the command, limits and exit codes.

The sentence about chance is an exact two-sided sign test on the cases that changed. Fewer than six changes can never rule out chance. It is information only and never changes the gate.

## Results in a spreadsheet

Open an experiment, then **Reports and CI**, **Download table (CSV)**. It is a plain CSV file for a spreadsheet. It has one row for each case and run, with the input, the response, every check that did not pass and why, time, tokens, cost, and your latest review.

- An empty number means that the value is not known. It is never a zero. **Cost source** says whether the model calls reported the cost or whether it was worked out from list prices. **Response status** tells an empty response from one that is missing or cut.
- Text that starts like a formula, such as `=1+1` or `-5`, gets an apostrophe in front, so a spreadsheet does not run what an agent wrote.
- The columns are separated by commas. A spreadsheet set to a language that writes `1,5` for one and a half may expect semicolons. Import the file there, as text with commas, instead of opening it.
- The table holds inputs and responses. The JSON and JUnit reports do not, so use those in CI.

## Can you trust the judge?

Rate cases yourself with **Pass** or **Fail**, then open **How well each judge agrees with you** below the results. For each judge model it shows how many of your ratings it shares, how many of the cases you failed it found, and how many of the cases you passed it failed.

- Only cases count where every other check passed and no second judge was asked, because your rating is about the whole case. Cases that the judge could not decide are named, and are not part of the numbers.
- **Agreement beyond chance** is Cohen's kappa. 1 is full agreement and 0 is what guessing gives. It is missing until both you and the judge have given a pass and a fail.
- Rate at least 20 cases, good and bad ones, before you rely on it.

## Time, tokens and cost

The gate looks at results only. A candidate can pass every case and still be slower or more expensive, so the comparison also shows the average time, tokens and cost of a case on both sides.

- A number needs every run of a case on both sides. The page says how many cases lack one, how many use the same captured run on both sides and how many are new.
- A case that ran several times counts once, with the average of its runs.
- The page counts in how many cases a number went up or down, so one slow outlier cannot look like a general change. The sentence about chance is the same sign test as for results, and it is about that count and not about the average.
- **Largest rise** opens the case that grew most.
- A run that fails can stop early, which makes it look fast and cheap. The page says how many measured cases did not pass.

These numbers change the gate only through a limit that you set under **Details**. A limit needs one run of each case on each side.

## HTTP

All paths start with `/api/evaluations`.

| Request | Result |
| --- | --- |
| `GET /experiments/:id/regrade-plan?version=N` | What a regrade would change. `mode=unfinished` plans a retry |
| `POST /experiments/:id/regrade` | `{ name, version, mode, assignments?, judgeConsent?, allowMissing?, acceptFailures? }`. Repeating a request returns the same experiment |
| `GET /experiments/:id/release?baseline=ID` | The comparison, the measured changes and the evidence behind the gate. `approved` is accepted |
| `GET`, `POST /datasets/:id/baselines` | List approvals, or approve `{ version, experimentId, note?, acceptFailures? }` |
| `DELETE /datasets/:id/baselines/current` | End the approval |
| `GET`, `PUT`, `DELETE /datasets/:id/gate` | Read, set or remove `{ minPassRate, mustPassTags }` |
| `GET /experiments/:id/passes` | `{ id, status }` of every saved run of the same batch, in order |
| `GET /datasets/:id/history?limit=10` | One verdict per case for the last full results |
| `GET /datasets/:id/cases/:caseId/history` | Every saved result of a case, with changes marked |
| `POST /datasets/:id/restore` | Bring back an older revision, or only some of its cases: `{ version, expectedVersion, caseIds? }` |
| `GET /overview` | The latest result, baseline and gate of each dataset |

`GET /compare` and `GET /experiments/:id/report` accept `baseline=approved`. They never start work. If the baseline is not ready they answer 409 with a `code`: `noBaseline`, `needsRegrade`, `regrading`, `needsConsent` or `candidateOutdated`.
