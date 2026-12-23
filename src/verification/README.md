# Application verification

Run Phantom can inspect an agent's execution and verify what happened in the application it worked on. The Verification workspace connects to a local development page, records runtime evidence, checks declared outcomes, and saves results alongside an optional agent run.

## Connect an application

1. Start Run Phantom using `bun run dev` or your locally built binary.
2. Open **Verification** in the sidebar. Enter the application's exact local origin, such as `http://localhost:3000`. Optionally link an existing run.
3. Create the session and copy its setup snippet into the application's development entry point. The snippet imports the SDK from the Run Phantom daemon and supplies the session's temporary connection credential.
4. Open the application. The workspace shows when its SDK connects.

The SDK must run only during local development. Remove the setup code from production builds. Pairing is scoped to the exact application origin; different localhost ports are different origins. Application connection credentials do not authorize Run Phantom's control APIs. Credentials are returned when a session is created and are not included in session lists or saved reports.

The generated SDK is an ES module at `http://localhost:5947/verification/sdk.js` (use your daemon's actual address/port):

```js
import { connect } from 'http://localhost:5947/verification/sdk.js';

const verification = connect({
  url: 'http://localhost:5947',
  sessionId: 'SESSION_FROM_RUN_PHANTOM',
  token: 'TEMPORARY_TOKEN_FROM_RUN_PHANTOM',
});

const unregisterCart = verification.registerStore('cart', () => cartStore.getState());
// Emit this only after your application has actually saved the order.
verification.signal('order:saved', { orderId: 'example-order' });

// On development teardown:
unregisterCart();
verification.disconnect();
```

Keep the session credential out of source control and production bundles. It expires with the local session; restarting the daemon requires pairing again.

## Optional React source context

Source capture is disabled by default. An application can explicitly add `sourceProvenance: { enabled: true, repoRoot: '/your/repository' }` to its development-only `connect` options. The optional root stays in the browser; it permits a captured development filename to become a bounded repository-relative path. Absolute and outside-root filenames are withheld. Omitting the option or setting `enabled: false` performs no source probe and negotiates no source capability.

Run Phantom captures at most one SDK-reported observation for the validated control before a click or fill is dispatched, including live semantic references. Real React 18 development metadata can supply a location. React 19 can omit that private metadata, so the [optional Vite source adapter](./build/README.md) can stamp eligible React DOM JSX in development. Missing, unsafe, cyclic, oversized or inaccessible metadata produces explicit unavailability. Private fiber inspection is bounded; it reads own data descriptors, never component hooks, props or state. Reflection can trigger a Proxy trap, which is caught; it does not provide a sandbox against a malicious page.

The saved check retains only a minimized source observation, its action identity, boundary cursors and connection generation. A synchronous unmount does not erase that context. A full document navigation can retain the old-generation observation in its report while the result stays **Inconclusive**; reconnecting cannot make the old source current. Source locations are SDK-reported context for finding code. They do not establish source authenticity or cause, and cannot change a verification verdict.

The optional adapter does not inject the SDK or a connection token. Keep the SDK and its session values behind an application's development gate. For explicitly installed consumers it strips reserved static stamps from eligible production JSX and preserves requested production maps with source contents omitted and bounded relative or anonymous names. Read the adapter guide for excluded files, dynamic-spread limitations and the production debugging tradeoff.

## Inspect, act and check

The SDK observes fetch/XHR metadata, console messages and route changes. It can read DOM snapshots, click a uniquely matching CSS selector, fill an editable input, read explicitly registered stores, and receive application signals. It does not capture request/response bodies or authorization headers. A fetch response records headers becoming available; use an application signal to verify completion of a streamed body.

An assertion checks a declared outcome: a network response with the expected status, an application signal, a store value, an element's presence, or the absence/presence of console errors. Combine checks when several consequences must hold.

Every result is one of:

- **Pass:** the required evidence supports the assertion in the observed interval.
- **Fail:** the observed behavior contradicts the assertion, or a completed observation did not produce the required outcome.
- **Inconclusive:** capture or coverage was incomplete, the application disconnected, or the available evidence could not decide the assertion.

Action checks use fresh observation boundaries. A network response retains the action identity from when its request started, so a previous action's delayed response cannot satisfy a newer one. Absence checks wait for a bounded quiet interval with continuous coverage. A pass describes that interval; it cannot establish that an error will never occur later.

To compare an evaluation with a linked app response, follow the [refund example](run-outcomes.md).

## Save and replay flows

A flow stores a sequence of actions and expected outcomes. Replay runs against a connected application of the same origin and produces a durable report. Selectors must still identify the intended elements; Verification does not silently repair a selector that no longer matches.

Live input filling is supported, but **saved flows reject fill steps**. This prevents arbitrary input text from becoming a stored credential. Prepare the application's state before replay, or use application-specific test fixtures and clicks. Fill values are excluded from evidence and reports.

Reports and flows use Run Phantom's existing SQLite database. Pairings and raw recent-event buffers are temporary; reports survive daemon restarts. Each report retains the executed checks, their expected outcomes, observer coverage, observation boundaries and capture-loss facts. Sensitive or oversized expectations are visibly withheld; commands and entered values are not retained in that context. Deleting a flow or disconnecting its app leaves the report readable. A report linked to a run appears with a link back to that run. Deleting the linked run removes its reports, and clearing local data clears verification data as well.

## Use from an AI agent

The existing Run Phantom MCP server includes:

| Tool | Purpose |
| --- | --- |
| `app_session` | List, create or disconnect application sessions |
| `app_observe` | Read bounded recent evidence and coverage |
| `app_act` | Inspect the page, click, fill or read a store |
| `app_assert` | Check a predicate and save its result |
| `app_flow` | Save, list, replay or delete verification flows |

These complement the existing agent trace tools. `replay_run` still reruns an instrumented agent; `app_flow` replays an application's interaction flow.

## Scope and development

The supported environment is an instrumented local development page. CSS selector actions use synthetic browser events. Verification does not provide trusted native input, cross-origin iframe traversal, desktop shell capture, process snapshots, or a guarantee that all future application behavior is correct. Opt-in React source context remains best effort. Explicit registered stores and application signals provide additional evidence when DOM/network checks are insufficient.

The browser SDK is generated from the source in `browser/`; run `bun scripts/build-verification-sdk.ts` after any edit to a bundled source, comments included. `bun scripts/build-verification-sdk.ts --check` checks freshness on any supported Bun release without writing files and runs as part of the root build. The bundle is embedded so serving it does not require the source checkout at runtime.

Retained control source shares the complete saved context’s 64 KiB UTF-8 budget. Optional locations are omitted before existing expectations or action readings need reduction. The daemon records `controlSourceOmitted: "context-limit"` and marks context truncated; this saved-context reason is not a new browser source event or a probe failure. Executed check verdicts, observation windows, connection generations and coverage remain retained.

If location, expectation and reading reductions still do not fit, the largest serialized UTF-8 human reason in saved check context becomes `[TRUNCATED]`; the truncation marker is included in the same byte measurement. The full report’s evaluated reason and verdict remain unchanged. An impossible mandatory context floor refuses persistence instead of dropping executed checks or returning oversized context.

Saved click flows now use a version 2 JSON document inside the existing steps column. Reading an original CSS array adds an in-memory CSS anchor and content revision; the original row bytes remain unchanged until a reviewed repair is committed. The original command selector and predicate remain exact. Saved fills and live references remain prohibited.

In Verification → Saved flows → Review repair, choose a step, request a proposal, compare the old match and source with the new candidates, and explicitly select one identity. Commit rechecks the current app document and candidate, then atomically compares the saved content revision. Cancel changes no saved bytes. A proposal expires after 60 seconds, is bound to its app connection, and is unavailable after daemon restart. Repair never clicks the app; replay remains a separate action.

Semantic anchors use exact role/name/label or test-id plus a complete instance signature, with optional SDK-reported source metadata. Similar names, row positions and source pointers alone do not establish identity. Changed sources, duplicate exact instances, unavailable observations and partial visible scope stop replay without dispatch. Relative CSS baselines retain the original CSS action path. Open shadow and same-origin frame coverage stays separate from inaccessible frames and closed roots.

Source capture remains opt-in. Discovery checks a 16-control / 8ms aggregate source budget before each bounded source probe and emits explicit `probe-limit` unavailability beyond either limit. This is a same-thread admission deadline; a running page-owned reflection trap cannot be preempted by this runtime. Source metadata grants no execution authority. Current semantic live handles are additionally bound to the discovered observable list and signatures; list or semantic changes require fresh discovery before click, focus or fill.

When source discovery is enabled, each live reference keeps only its canonical, bounded source observation privately. A changed or unavailable source witness invalidates that selection; source reflection is followed by another document/list check before action-source or action-boundary events, click, focus, or fill. This witness adds an identity constraint and grants no browser authority. The runtime does not cache Fiber objects, props, state, or form values for repair.
