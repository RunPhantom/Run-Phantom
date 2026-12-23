# Local review queues

A review queue retains a safe, frozen response from an exact captured run and an optional response span. You can edit its case name, reference input, tags, structured expected values and review note. Adding the same run and span manually returns the original retained source, even when the live capture changes.

## Choose a single run

Open **Review queues**, choose or create a queue, then search for a captured run. Choose **Use the run response** or an exact response span. Searching again clears both selections. **Add to queue** saves a draft without an expected answer.

To open the picker from another workflow, link to `/review-queues?runId=<encoded-run-id>`. You can also supply `queueId`. Without `queueId`, the page shows the run and asks for one choice: an existing queue or a new one. **Start review** adds the run and opens it. Opening the link alone saves nothing. If the linked run has been deleted, nothing can be added.

**Review** beside an error on Home opens the same page.

## Sample recent runs

1. Open **Sample recent runs** in a queue. **Failures and errors** includes failed roots and finished runs with an error in a child span. **All finished runs** also includes successful runs.
2. Choose a sample rate and a limit of 1, 5 or 10 drafts. **Preview sample** reads up to the 100 most recently updated local runs in newest-first order. It shows safe run names, IDs and statuses. Open a run to inspect the original evidence.
3. Clear any checkboxes you want to skip and choose **Add 1 draft** or the displayed count. Only the checked runs are saved. If the evidence or queue changed, preview again. The server rechecks the selection in one transaction, refuses stale evidence and never substitutes another run. Retrying a saved selection skips runs already in the queue, including runs reviewed through a specific span.

The sample rate is a stable threshold for each queue and run ID. A 10% rate can select zero runs in a small window. Increasing the rate keeps earlier matches eligible. The newest matches fill available slots first. Refresh the preview after adding drafts to see the next matches.

The counts show how many runs were checked, matched the scope, passed the sampling threshold, were already queued, had unavailable evidence or exceeded the limit. The scope excludes sample data, unfinished runs, replay error records, malformed or oversized run metadata and traces with more than 256 spans. A sampled run needs complete timing and an input. A run that finished successfully also needs an unambiguous, complete response. A failed run does not, because a crash often leaves no response or only part of one. Its draft shows what was captured and why the response is incomplete. Partial hook captures, redacted or truncated projections, and traces above 256 KiB of combined input, output, attributes and OTLP evidence are unavailable for sampling. Use the single-run picker to inspect a specific span instead.

### Watch incoming updates

After a preview, choose **Watch updates** to add matching drafts automatically while this queue stays visible. The watch applies the selected filters to local run updates received from the daemon. It can include older runs that receive new updates. It does not import the preview or use its checkboxes. Preview and watch both operate within the latest 100 runs.

Each watch stops at the chosen draft limit, when the queue fills, on disconnect or error, or when you close the panel, switch queues, hide the tab or leave the page. **Stop watching** cancels pending previews. A batch already submitted can finish saving. Previously saved drafts remain in the queue and can be deleted individually. If a run changes between the check and the save, nothing from that batch is saved and the watch checks the same runs again. It stops after four refused saves in a row. Updates whose run ID contains a credential or unavailable data are skipped. A burst of more than 100 distinct pending run IDs stops the watch. Preview recent runs to catch up after any interruption.

The watch needs no scheduler, model credentials or external service. It never assigns grades, approves drafts or changes datasets. Refreshing the page leaves it off.

### Use the local API

Send JSON to `POST /api/review-queues/:id/intake/preview`. For example, `{"scope":"errors","samplePercent":25,"limit":5}` asks for up to five matches. The alternative scope is `finished`. Rates are whole percentages from 1 to 100 and limits are integers from 1 to 10. The optional `runIds` list restricts the recent window to 1–100 unique IDs.

To save a selection, send `POST /api/review-queues/:id/intake` with `confirm` set to `true`, the original preview body as `options`, and a nonempty `selected` array containing just the `runId` and `fingerprint` of each chosen candidate. The response returns the new `itemIds` and an `alreadyQueued` count. A `409 stale_preview` response requires a fresh preview. A capacity failure leaves the whole batch unsaved.

## Review and promote

Approval records **local operator review**. It is separate from an evaluation verdict and does not identify an authenticated reviewer. Reopen an approved review before editing it. Promoted items are terminal.

Each queue has an immutable schema with up to eight text, number, boolean or choice fields. Text may map to the entire response; typed values map to an existing JSON-property equality expectation. Required fields must be supplied before approval. Number and boolean targets remain typed values.

Drafts save independently after a short debounce. An immediate approval waits for an existing save acknowledgment, then sends the newest complete draft with its acknowledged revision. Conflicts keep your local draft and block approval. Reapply explicitly to the latest revision, retry the original failed request, or confirm that the draft should be discarded. Navigation protects retained and in-flight drafts.

Select up to 50 approved items and a **Destination dataset**. Choose **New dataset…** to create one in place. Promotion creates one actual immutable dataset revision, marks all selected items terminal and retains a retry receipt in the same local SQLite transaction. Retrying the same request returns its original receipt. A changed request, stale item revision, stale destination revision or duplicate curated case is refused. The saved revision link continues to open that exact revision after the dataset head advances.

## Retention and deletion

The UI loads up to two metadata pages of 50 items and a source window of five items. At most 16 dirty or in-flight drafts are retained outside the active source window with source-free revision and acknowledgment metadata. Saving, retrying or discarding drafts frees that budget. Finite HTTP replies may briefly coexist with the previous window while it is replaced; persistent state and pending autosave frames do not retain full source payloads outside the window.

Storage limits are 100 queues, 10,000 items per queue, 50,000 items total, 10,000 promotion receipts and 256 MiB of logical UTF-8 schema, source, draft and receipt content. A schema is at most 8 KiB, a retained source 48 KiB and a draft 32 KiB. Requests are limited to 64 KiB. Reaching a limit refuses additional retention; it does not silently evict drafts.

Deleting a source run removes its queued source items. Deleting a queue removes its retained items and receipts. Deleting a dataset revision removes receipts that refer to it. Existing immutable dataset examples keep their frozen data when the original queue or source is deleted. Portable dataset export retains explicit expectations and reference inputs and excludes queue notes and local source identities.

A queue UUID is never reused. Deleting and re-intaking the same membership allocates a fresh revision from the queue's monotonic counter, so delayed requests cannot address the new source incarnation with an old revision.

## Component verification

The isolated component suite mounts the owned router and UI against an ephemeral database through the normal migrations. The connected suite uses the actual source app, sidebar, local router, daemon access guards and HTTP API against an ephemeral database. Native controls cover migration upgrade and rollback, stale revisions, transactional promotion and restart. A copied executable needs its own two-boot verification.
