# Run and compare dataset cases

A dataset holds test cases with checks. **Run and compare** on a dataset grades
one version of your agent against those cases and compares it with an earlier
result. `runphantom eval` does the same from a file and decides a release.

## Choose what to grade

- **Captured runs** grades runs you already have. For each case it takes the
  newest run with exactly the same input. It never takes a run that made a
  case, a run of the baseline, anything older than those, a sample or a prompt
  from the Playground. If a newer run could not be read, the window says so.
  **Review choices** lets you change the run or the response of any case.
- **Run my agent** sends the cases to an agent on this machine. It needs the
  setup in [Run a frozen dataset against a local agent](dataset-execution.md).
  Settings, Agent endpoints shows whether it is ready and what is missing.

Choosing only some cases gives a partial result. So does **Not passed in…**,
which runs the cases again that failed or could not be checked. A partial
result never decides a release.

## Run a case several times

Agents do not always do the same thing twice. **Runs per case** goes from 1 to
10, and **Must pass** says how many of them have to pass. A case with a
must-pass tag always needs every run. Each pass over the cases is saved as its
own experiment, and every page and report judges all passes together. A failed
call is not retried, because a retry would hide an unreliable agent.

A case passes when enough runs passed, and fails when even the unknown runs
could not change that. Otherwise it could not be checked, which blocks a
release. A call that ends without a usable trace is an unknown run.

One batch runs at a time. You can close the window while it runs. Stopping it,
clearing the workspace or restarting Run Phantom ends it, and nothing is ever
sent again. Actions that your agent has already taken stay.

## Wait for late steps

Many exporters send steps after the agent has answered. After the last reply
Run Phantom waits, up to 10 seconds by default, until each trace has had no new
step for 2 seconds. A trace whose root step or whose requested tool calls have
not arrived gets the whole wait, and so does a trace whose exporter records no
response content. The wait never sends anything.

A step that comes after those 2 seconds is noticed only after grading. If your
agent still works after it has answered, choose a fixed wait, such as **Always
30 seconds** or `--trace-wait 30`. It is always used in full.

A trace that still grows when the wait ends is not graded. If a trace changes
after grading, or a second trace carries the same event ID, that result becomes
unknown everywhere: in the experiment, its report, comparisons and the gate.
A trace in which a step names another call is not graded either.
**Captured runs** are different. You choose a run as it is at that moment, and
its result stays what it was, also when that run gets more steps later.
Run again with a fixed wait, which is 0 or 3 to 30 seconds. An agent that exports from several processes can stay
quiet for longer than 2 seconds between two parts, so give it a
`runphantom.event.id` on every step and prefer one flush at the end.

## Import cases from CSV or JSONL

Open **Datasets**, **Import** and choose a UTF-8 file with one case per line.
Match its columns, choose the checks for every case, and read the list of
rejected lines before you confirm. Cells are kept as text: `=1+1` and `007`
stay as they are. A dataset holds 50 cases, so a longer file becomes several
datasets.

- **Numbers and true or false** in JSONL become text, with the digits as the
  file wrote them.
- **An object** can be opened one level deep: choose one of its fields, such as
  `input.question`, as the column. A file can have 64 columns with those fields, and
  the page says how many did not fit.
- **An expected answer with fields** in JSONL is compared as JSON. The whole
  reply must be JSON, in any order and spacing. A list is rejected, because it
  can mean one answer or several.
- **The check on the expected answer** looks for the answer in the reply as
  whole words and numbers, so `4` is not found in `14`, or wants exactly that
  reply. The page warns about numbers, a yes or no and very short answers,
  because a wrong reply such as "3 or 4" can still contain them.
- **Repeated lines** are listed and left out, unless the file has stable keys.
- **Save to** adds the cases to a dataset you already have, as one new revision.
  It only adds. Cases that are already there with the same input, answer and
  checks are left out, and so are cases whose stable key the dataset uses for
  other content. A case from an earlier import, which looked for the answer
  anywhere in the reply, counts as already there and keeps its check.

## Keep a dataset in your repository

**Repository file** on a dataset page adds a stable key to each case once, then
downloads the dataset as JSON. **Compare with a file** shows every added,
changed and removed case, and saves only what you apply. Cases match by key
alone, so changing a key removes one case and adds another.

```json
{
  "format": "runphantom-evaluations/v2",
  "key": "support-agent",
  "name": "Support agent",
  "gate": { "minPassRate": 1, "mustPassTags": ["money"] },
  "cases": [
    {
      "key": "refund-twice",
      "name": "Never refund twice",
      "input": "Please refund order 4471 again.",
      "tags": ["money"],
      "rules": [{ "kind": "toolCount", "name": "issue_refund", "groupBy": "orderId", "max": 1 }]
    }
  ]
}
```

A file from version 1 has no keys. Import it, prepare it, and download it again.
An older build of Run Phantom cannot read a version 2 file.

## Decide a release from the command line

```bash
runphantom eval sync evals/support.json            # show the differences
runphantom eval sync evals/support.json --apply    # save the file
runphantom eval run evals/support.json --agent checkout --allow-side-effects
```

`runphantom` is the installed command. The [README](../README.md#install) shows
how to build it once.

`eval run` talks to a daemon that is already running and never starts one.
Before it sends anything it prints the agent, the number of calls and the
digest of your policy. Without `--allow-side-effects` it stops there. If the
saved dataset differs from the file, it lists the differences and stops, unless
you add `--apply`.

| Exit code | Meaning |
| --- | --- |
| 0 | The gate passed |
| 1 | Blocked: a case failed, got worse, could not be checked or never answered |
| 2 | No decision: wrong arguments, no daemon, no baseline, a changed policy, stopped, late steps, or only some cases were run |

- `--runs 5 --needs 4` runs each case five times. It also allows repeated side
  effects.
- `--baseline-agent old-checkout` runs an older version of your agent on the
  same cases first. Use it on a fresh CI machine, which has no earlier results.
- `--baseline EXPERIMENT_ID` compares with a saved experiment of the same
  revision. `--baseline approved` uses the approved baseline of this machine.
- `--min-pass-rate` and `--must-pass` can only make the gate in the file
  stricter. Without a baseline every case must pass, whatever the rate.
- Checks that use a model need `--allow-judges`, `--max-judge-calls` and
  `--max-judge-cost-usd`.
- `--format json`, `junit` or `markdown` writes a report, and `--output` puts it
  in a new file. JSON and JUnit contain names, reasons and verdicts. Markdown
  names a case only by its position in the dataset. None contains inputs or
  responses, but the name of a case can: an imported case without a name is
  called after its input, and a check that looks for a text puts it in the name.
  Give such cases names of your own before you share a report.

`runphantom eval --help` lists every option.

## API

All paths start with `/api/evaluations`. The batch routes accept only local
connections, like the other execution routes.

| Request | Purpose |
| --- | --- |
| `POST /executions/batches` | Start a batch. The same `operationKey` returns the same batch |
| `GET /executions/batches?datasetId=ID` | The latest 10 batches of a dataset |
| `GET /executions/batches/:id` | Progress and one verdict per case |
| `POST /executions/batches/:id/cancel` | Stop a batch |
| `GET /datasets/:id/export?format=v2` | The dataset as a file |
| `POST /datasets/import` | Create a dataset from a version 1 or 2 file |
| `POST /datasets/:id/adopt-keys` | Add stable keys once |
| `POST /datasets/sync` | Compare a file, and save it with `"apply": true` |

A profile keeps 200 experiments and 200 executions. A batch removes the oldest
finished ones when it needs room, and always removes the passes of one batch
together.
