# Choosing captured runs

Open a saved dataset revision and choose **New experiment**. The dialog checks the 64 most recently updated captures for inputs matching that exact revision. **Fill exact matches** assigns a run only when a case is empty and exactly one eligible run has a complete, readable response. A run is not eligible if it is the source of any case in the revision, or if it started before the source of this case finished. An older pass cannot show that a later failure was fixed. If the source run was deleted, only a run that started after the case was saved is known to be newer. Other matches are labelled **Age unknown** and need a manual choice. A duplicate match, a stale run or an ambiguous response needs a decision. So does a match when a more recent run that could also qualify could not be read within the scan limits. An older unread run does not block a match, but the case line says that another run could not be checked, because it could match too. Every match stays available for manual selection. Runs that started before the source finished are labelled **Earlier** and are never counted as exact matches. If you choose one, the case says that an earlier run cannot show a fix. Manual choices and explicit response spans survive filling and searching. Sample runs appear with a **Sample** label for manual selection and never qualify for automatic matching.

Use **Refresh matches** after a capture changes. **Preview candidate** shows the input and selected response. Inputs must agree exactly after converting Windows line endings to line feeds. Empty strings count as recorded input. Missing input and mismatches produce inconclusive grades. You can select the original source to check a baseline or deliberately choose a mismatched input to inspect that result. Starting an experiment grades recorded data without invoking the captured agent.

For a large library, search the available runs by name, model or ID. The picker shows up to 40 results at a time from the existing 5,000-run catalog and keeps the current selection visible. The response picker also supports filtering by span name, type or ID.

## Model judge preview

The preview groups rubric rules by provider and model. The call count allows one request per rubric per case. A judge can skip a call if evidence or credentials are missing. The preview itself is entirely local and never contacts a provider.

Estimates use the bundled standard list prices for a known provider and model. The calculation reserves a token per UTF-8 byte of the judge prompt, including the JSON-escaped answer, another 1,024 tokens for request framing and the full response allowance. It assumes no cache discounts. Actual provider rates and tokenization can vary. An estimate is advisory and cannot enforce a spending cap. Unknown rates, missing evidence and unverified responses leave the relevant estimate and overall total unavailable. Preview a manually selected span to include its size.

Approve provider calls explicitly for each experiment. Changing the candidate or response clears approval. Preview any unverified response before approving a model judge. A judge request contains the case input, response and rubric.

## Read-only matching endpoint

`GET /api/evaluations/datasets/:id/candidates?version=N` requires a positive, existing revision number. The uncached response includes the revision identity and hash, scan counts and matching run IDs with update times, case indexes and automatic response byte counts. A null byte count means the automatic response needs review. `newerCaseIndexes` lists the matching cases that have no source run or whose source finished before the run started. `uncheckedAt` holds one entry for each case: the latest update time among unread runs that could still be its candidate, or null. Source runs and runs that started before the source finished do not count. `deletedSourceCaseIndexes` lists the cases whose source run no longer exists. The endpoint omits prompts, responses and unrelated run IDs.

The scan uses one SQLite read transaction and caps snapshot acquisition at 2,048 spans and 4 MiB across the window. The unavailable count includes unreadable inputs, sample metadata larger than 8 KiB and traces skipped by acquisition limits. Uniqueness refers to the inspected, readable inputs from after the latest unread run. Older or unreadable captures can still be selected manually. The server checks the selected snapshot against the frozen case again when grading.

## Protecting approved evidence

The dialog submits the selected run’s `expectedUpdatedAt` and, when available, its `expectedSnapshotTag` on the assignment. Recent exact matches and explicit snapshot previews include this opaque tag. A tag represents the captured evidence, including which output was selected. Tags expire when the local daemon restarts. A changed timestamp or tag returns HTTP 409 before experiment storage or judge dispatch. Refresh the matches and preview any affected response again.

The timestamp and tag are optional for existing API clients. Send both to detect later edits, including new evidence with an unchanged trace timestamp. The dialog requires a tag for every case that can issue a judge request.

## Using a completed registered execution

The execution panel can propose one captured run per saved case. The form checks the exact dataset ID, revision number, content hash, case IDs and unique run IDs. It then sends a read-only `POST` to the candidates path with `datasetHash` and `runIds`. This checks the requested runs directly, including captures older than the latest 64, under the same acquisition limits. The returned matches must agree with the current run list. Source runs, sample data, incomplete responses and stale or duplicate assignments prevent preselection for the entire draft.

Any manual edit takes precedence over pending checks. Name the experiment and review the selections before starting. This step never grants approval or reruns the registered endpoint.
