# Run a frozen dataset against a local agent

Use a disposable test environment. A run sends each eligible input to the
registered agent, which can call tools and change real systems. The daemon
cannot undo those actions. It never starts an agent process or calls a model
judge for this workflow.

This page covers the setup of an agent and a single execution. To run cases
several times, compare versions or decide a release, see
[Run and compare dataset cases](dataset-runs.md).

## Register a test endpoint

On a POSIX host, run your own free test agent on a numeric loopback address.
Add the following entry to the existing object in `~/.runphantom/agents.json`.
Keep other registrations intact.

```json
{
  "checkout": { "url": "http://127.0.0.1:61020/replay" }
}
```

Create `~/.runphantom/dataset-execution-policy.json` as the daemon user with
mode `0600`. The containing directory must belong to the same user and must
deny group and other writes. Use a regular file with no links. Keep names,
revision labels and cost accounts short and stable, using letters, digits,
dots, hyphens or underscores. Keep secrets out of labels and URLs.
Windows can read existing results but cannot authorize new requests
because the daemon cannot verify the private POSIX file permissions there.

```json
{
  "version": 1,
  "enabled": true,
  "endpoints": [
    {
      "endpointName": "checkout",
      "url": "http://127.0.0.1:61020/replay",
      "revision": "r1",
      "enabled": true,
      "costAccount": "checkout",
      "costMode": "free_local",
      "maximumAttemptMicrousd": 0,
      "maximumTotalMicrousd": 0,
      "maximumOutputTokens": 256,
      "maximumIterations": 1
    }
  ]
}
```

Only register agents you control. The operator must ensure the endpoint and
its tools are free, enforce their own limits and keep control of the listening
port. The daemon only permits zero budgets. It cannot inspect the agent's
billing or authenticate a different process that takes over the same port.
It rechecks the selected endpoint's policy and exact normalized registration
before each dispatch. Edits to other endpoints do not affect a run.
An endpoint must use HTTP or HTTPS on `127.0.0.1` or `[::1]` without credentials,
query or fragment. The transport bypasses environment proxies and follows no
redirects. Turn off `enabled` to prevent further dispatches. Requests already
sent may finish. The rest are recorded as not dispatched, with the reason.

## Run and inspect

In **Evaluations → Datasets**, open a saved revision, select **Enable explicit execution
for this dataset**, review the agent and limits, then authorize the possible
side effects. More than one attempt requires separate consent because a
failed response can still mean the agent performed the action. Opening a
revision or viewing **Execution history** never starts a job.

Each POST to the agent includes the literal input as `userMessage` and one
user message, plus `executionId`, `caseId`, a fresh `replayRunId`, an empty
`context` object and a `datasetExecution` object with attempt index, ID and
limits. Return HTTP 2xx and a UTF-8 JSON object of at most 64 KiB, for example
`{"status":"completed"}`. Before or soon after responding, export one fresh, finished trace
to this daemon’s `/v1/traces` with the supplied `replayRunId` in
`runphantom.replay.run_id`, `runphantom.event.id` or both. An agent set up for
replay already sends the first. Include the exact input and complete output.
Only uniquely attributed captures can receive deterministic grades.
Response-supplied run IDs and prices are ignored. Missing, conflicting or
partial captures and model rubrics stay inconclusive. Withheld inputs are
skipped.

The daemon allows 50 cases, up to three attempts per case, two concurrent
calls across jobs and a whole-operation deadline of 100–120,000 ms. Reopen
history after a refresh or a dropped response. It shows up to 20 results
for that revision, including active work. Cancellation stops pending calls
and requests that active connections close. A restart marks unfinished work
interrupted and never resends it.

## Local API and retention

The local daemon exposes `/api/evaluations/executions`. GET `/capabilities`
returns the available names and policy digests. POST one JSON object to the
collection with `datasetId`, `version`, `datasetHash`, `endpointName`, matching
`policyDigest`, a fresh UUIDv4 `operationKey` and `allowSideEffects: true`.
For `maxAttempts` above one, include `allowRetrySideEffects: true`. Set
`traceWaitMs` to 3,000–30,000 to wait for steps that arrive after the reply.
Without it, only what had arrived with the reply is graded. Reuse the
same key and unchanged request only to recover an acknowledgement. A changed
policy, frozen request or operation identity requires fresh review.

Use GET on the collection with `datasetId`, `version` and `datasetHash` for
history, GET `/:id` for the record and POST `{}` to `/:id/cancel` to cancel.
Requests must use local access and uncompressed JSON up to 4 KiB.
Cancellation and history still work if the agent is disabled.

Finish or cancel all active jobs before deleting a dataset. Deletion removes
its execution content and the attempt records of free runs. It
keeps one small receipt per operation: its key, policy and request digests,
endpoint and cost-account labels and creation time. The receipt stops a
repeated operation key from dispatching again. Captured traces follow the
normal trace retention rules.

The profile holds up to 200 saved executions (4 MiB each, 32 MiB total) and
5,000 attempts. Retries that a completed run did not need are not counted. At a
limit, the daemon rejects new work and names the limit. Delete a dataset that
has saved executions to make room. Receipts do not count
toward a limit. `/capabilities` reports current use as `retained`.

**Delete all runs** in Settings keeps datasets, saved executions and
experiments. They hold copies of text from your runs, such as the input and the
answer of a case, and those copies stay. An experiment also stays when you
delete its dataset. `runphantom reset` erases everything: it deletes the whole
local database, after it has asked you.

The daemon reserves room for every check result before it sends a request, so
a run that might not fit is refused while no agent has acted. If a very large
result still exceeds its own limit, the outcome and captured run of each case
are kept without the check details.
