# Review a release against a frozen baseline

Open a finished experiment in **Evaluations** and choose **Compare with baseline**. The **Release gate** line gives the same decision as the command below, and **Copy check command** copies that command with both sides, your limits and, unless it is the default, the address of the page filled in. Choose **Download Markdown** for a file to keep. The file covers every case, including rows hidden by the current filter. It uses the candidate report's case order, starting at 1. Find a regressed case by its position in that report or open the **Regressions** filter in the comparison.

The Markdown file contains counts, revision number, case positions and measured changes. Experiment names, case names, IDs, prompts, responses, model explanations and free-form check messages stay out. Default JSON and JUnit reports still include labels and identifiers. Review those artifacts before sharing them.

## Run the same check in CI

Point the CLI at the Run Phantom daemon that holds both experiments. It reads frozen evidence without starting an agent, invoking a judge or posting a pull request comment. `runphantom eval check` is the same command for the installed program, with the same options.

```sh
bun scripts/check-evaluation.ts \
  --experiment "$CANDIDATE_ID" --baseline "$BASELINE_ID" \
  --format markdown --output comparison.md
```

`--baseline approved` uses the baseline that is approved for the dataset on that daemon. If its checks have changed since, the command gives no decision until you open the comparison once and the baseline is regraded. A fresh CI machine has no approved baseline. Pass an experiment ID there, or let `runphantom eval` compare with the [baseline file in your repository](../../docs/dataset-runs.md#keep-the-approved-baseline-in-your-repository).

The approved baseline asks whether the dataset passes as it is now. If a case, its input, checks, tags or expected answer changed after the experiment, the command gives no decision (exit code 2) and the report says that the result is out of date. Regrade the experiment on the latest revision, or run the dataset again. A new case name changes nothing. A report between two experiments that you name is history, so it stays as it was.

The CLI uses `http://127.0.0.1:5947` by default. Set `RUNPHANTOM_URL` or supply `--url` to select a different trusted origin. The output path must be new. Omit `--output` to write the report to standard output. Diagnostics go to standard error.

| Exit | Meaning |
| --- | --- |
| 0 | The gate passed. By default that needs every candidate case to pass, every comparison to be conclusive and every configured limit to hold. |
| 1 | The evidence gate or a configured limit failed. The report is still available for review. |
| 2 | No decision was possible, for example because only some cases were chosen, an experiment was cancelled or interrupted, a baseline must be regraded first, or a result comes from an unknown check version. Check arguments, daemon availability, report integrity, compatibility and the output path. Using one experiment as both sides is an argument error in every format. |

A dataset can have its own gate: the share of cases that must pass and tags that must always pass. Set it on the dataset page. It is saved with each experiment when it starts, so a later change never rewrites an old answer. A lower share only allows failures that the baseline already had. The same captured run on both sides of a case proves no change, so that case counts as not compared and blocks.

Cases that were removed since the baseline do not block. The JSON and JUnit reports and the diagnostics name them, and Markdown gives their number.

Improvements cannot offset a regression or an existing failure. A passing experiment still fails the comparison gate if the baseline contains an inconclusive case. To check one experiment without comparing it, omit `--baseline` and the increase limits.

## Guard against expensive or slow changes

Choose limits that match your workload. This example allows an extra 250 ms and 100 tokens per case, with up to 0.002 USD of additional cost.

```sh
bun scripts/check-evaluation.ts \
  --experiment "$CANDIDATE_ID" --baseline "$BASELINE_ID" \
  --max-duration-increase-ms 250 \
  --max-token-increase 100 \
  --max-cost-increase-usd 0.002 \
  --format markdown
```

Each limit is inclusive and applies independently to every case. A reduction in one case never offsets an overrun in another. Use a nonnegative decimal number and whole tokens. A limit of 0 blocks any increase. All three limits work with `json`, `junit` and `markdown`.

For each metric, the comparison subtracts the baseline value from the candidate value. Duration measures the captured wall-time window in milliseconds. Tokens include input and output. Cost comes from captured instrumentation. A model call that reports none counts with the list price of its model. If only one side of a case needs list prices, its cost can change although the agent did the same, and the Markdown and JUnit reports say so. Cost excludes separate grader spend. Measured coverage tells you how many pairs supplied both observations. Unavailable values stay outside the mean and maximum. The report rounds means to six significant digits and applies limits to unrounded changes. Costs are added and subtracted as the decimal values that were recorded, so a change equal to the limit passes whatever the order of the calls. A cost total frozen by an older version can still include a binary rounding error. Start a new experiment from the same runs to freeze an exact total. Genuine zero counts as measured. When a limit is set, **any missing pair for that metric blocks release**. With no limit, the metric is informational.

JUnit adds an **Experiment quality gate** entry for every reason that no case result shows, including a failed limit, a missing measurement or a regression. It appears beside any failing cases.

## Read a report over HTTP

`GET /api/evaluations/experiments/{candidate}/report?format=markdown&baseline={baseline}` returns the same Markdown as the CLI without custom limits. Use `?baseline={baseline}&include=metrics` for a JSON response with per-case `comparison.metrics`. Every row includes the case ID, baseline status and signed deltas for `durationMs`, `totalTokens` and `costUsd`. A missing delta is `null`. `costEstimated` is `baseline`, `candidate` or `both` when the cost of that side holds list prices. Match rows by case ID. Omitting `include` preserves the existing JSON and JUnit formats. The CLI applies custom limits locally and leaves stored evidence unchanged.
