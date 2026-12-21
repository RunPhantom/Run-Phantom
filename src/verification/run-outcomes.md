# Check a refund claim against the application

An output rule can pass when an agent says “Refunded $249 to your card.”
**Outcome evidence** lets a reviewer check what the paired application reported for
that operation. It reads saved evidence locally. Opening the panel never repeats
the request, contacts a provider, or changes a frozen experiment.

## Try it with a development app

1. Open the candidate run. Choose **More actions → Outcome evidence → Pair app
   for this run**. If the run already has checks, choose **More actions → Verify
   app** to start another session.
2. Enter the app's loopback origin and confirm the selected run. Enable
   **Capture response evidence** before pairing. Install the [local SDK
   setup](README.md#connect-an-application) in the development app and wait for
   the session to connect. Keep the temporary token out of source control.
3. In a sandbox, exercise the refund once. Use a unique operation identifier
   returned by the service, such as `order-249`. A synthetic HTTP 200 response
   can contain `{"operationId":"order-249","refund":{"amountUsd":249}}`.
4. In **Check the outcome**, choose one **Business response contract**, enter
   these values, then choose **Check outcome**.

| Field | Example |
| --- | --- |
| Request URL contains | `/refund` |
| Request method | `POST` |
| Operation identity | `order-249` |
| Operation identity path | `operationId` |
| Response value path | `refund.amountUsd` |
| Contract phase | Accepted request |
| Expected value type | Number |
| Expected value | `249` |

5. Return to **Outcome evidence** from the run or its matching experiment case.
   Review the operation, paired app, check time, expected value and reported
   value. Choose **View report** to inspect the original evidence.
   Use **Show all reports for this run** to clear the selection.

A complete response reporting the number `249` with a successful HTTP status
matches this acceptance contract. A response reporting `0` fails it, even when
the HTTP status is 200 and the output rule passed. The automated example runs
both cases with a local HTTP server, the real SDK and a disposable daemon.

```sh
bun run build:ui
cd app
bun x playwright test tests-e2e/verification-run-outcomes.spec.ts
```

## What the result establishes

- **Contract matched** means the saved check and the retained SDK evidence
  agree on the declared response or acceptance. The operator chooses the run
  when pairing. Confirm the operation ID belongs to the task under review.
- **Contract failed** means the captured value, acceptance status or declared
  witness contradicted the contract. If the same app and contract produced
  both verdicts, both checks carry a conflict warning.
- **Unconfirmed** covers incomplete or inconsistent receipts, older checks
  missing a request start, and requests for proof of final settlement. A
  missing check leaves the outcome unknown. Review the original report or
  repeat the check against a safe sandbox.
- A later check may describe a different execution. The case panel marks checks
  captured after the experiment snapshot. The SDK cannot independently verify
  settlement, authenticate a provider ledger, or establish that the agent
  caused the operation.

## Local read contract

`GET /api/verification/outcomes?runId=<exact-run-id>` checks the newest 20
standalone verification reports for one existing run. The limit applies before
filtering for single business response contracts. Flow and composite results
remain available in Verification. `hasOlderReports` signals a partial history.
`unavailable` counts unreadable or unsafe reports within that window.

The read validates the captured request, response, operation, action and cursor
interval, then reruns the existing contract evaluator. Results can lose certainty
when evidence is missing. A retained subset cannot upgrade a saved verdict.
The response omits raw bodies, arbitrary notes and session credentials. It
displays only bounded scalar values as JSON text, preserving the distinction
between zero, false, null and missing evidence.
