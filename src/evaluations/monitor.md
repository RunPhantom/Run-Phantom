# Check incoming captures against a dataset

Open **Evaluations → Live checks**, open **Watch a dataset** at the end of the
page, and choose a dataset and revision. Open **Regression monitor**. Then choose
**Preview recent runs** to check the current window once, or **Watch new runs** to
check it and follow new span events while the panel is open.
Select **Open trace** to inspect the evidence behind a verdict. **Review**
opens the review workflow for a failure.

The monitor runs local checks only. It never calls a model, creates an
experiment, updates a dataset, or adds a run to a review queue. Stop watching,
close the panel or leave the tab to discard the results. Use a saved
experiment for a durable record or model grading.

## Reading the results

The captured input must match exactly one case in the selected revision.
Matching treats CRLF and LF line endings alike. Other whitespace matters.
A case's original source run can be checked, so a passing preview of that
run does not establish that a later release fixed a regression.

A deterministic failure yields **Fail**, including in a finished run that
crashed before it answered. Checks for errors, tools and budgets read the
trace, so they do not need a response. A pass requires every rule to run
and pass, and a complete response. Missing evidence, ambiguous matches and
skipped model checks leave a case **Inconclusive** unless a deterministic
check proves a failure. The monitor reports unmatched and unsampled runs
separately.

## Limits and sampling

The local endpoint `POST /api/evaluations/monitor` accepts `datasetId`,
`version`, one to eight unique `runIds` and a `samplePercent` of 10, 25, 50 or
100. It returns rows in request order with IDs, verdicts, check counts and
brief reasons. It omits prompts, outputs and rule values.

Sampling uses a stable hash of the dataset and run IDs. Increasing the rate
includes the smaller sample. It is normal for a small batch to have no
selected runs.

Only the newest 100 local records are eligible. Demo traces, replay errors,
unfinished captures and partial hook observations cannot earn a verdict.
The monitor checks at most 256 spans and 256 KiB of trace payload per run,
with a 64 KiB limit per payload and 16 KiB limits for run metadata and root
attributes. The watch session is a live preview, with no background job or
backfill.
