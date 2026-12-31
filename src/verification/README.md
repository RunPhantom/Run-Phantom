# Check what your web app really did

An agent can say "the order is saved" while the request failed. **Verification**
looks into your web app while it runs on this computer: at its requests, its
console, the elements on the page and its state. You say what should have
happened, and every check ends as **Pass**, **Fail** or **Inconclusive**. You
can link the result to the agent run it belongs to.

## What you need

- Run Phantom, [installed](../../README.md#install) and running.
- A web app that you open in a browser on this computer, at `localhost`,
  `127.0.0.1` or `[::1]`.
- Access to its code, because you add a few lines to the development version.
  Without that, use the [trusted browser](../../docs/trusted-browser.md).

## Connect an application

1. Open **Verification** in the sidebar. It is one long page, and the links at
   the top jump to its parts. Some of them appear only after an app is paired.
2. Under **Pair an application**, enter the address of your app in
   **App origin**, such as `http://localhost:3000`, without a path. If the
   checks belong to an agent run, choose it in **Link to run (optional)**.
3. Tick **Capture response evidence** if a check has to look
   [inside a response](../../docs/verification-business-evidence.md), and
   **Also record page performance (no location data)** for
   [layout shifts and slow frames](../../docs/verification-performance.md).
4. Choose **Pair app**, then **Copy setup**. The token in it is shown only here.
5. Paste the code where your app starts in development, and load the app. The
   page then shows **Connected**.

Keep the token out of source control and the code out of production. The copied
code uses a plain import, so your app does not start while Run Phantom is not
running. This form always lets it start, and Vite leaves it out of a production
build. For other build tools, ask for `process.env.NODE_ENV !== "production"`.

```js
if (import.meta.env.DEV) {
  import("http://127.0.0.1:5947/verification/sdk.js")
    .then(({ connect }) => {
      const verification = connect({
        url: "http://127.0.0.1:5947",
        sessionId: "FROM_THE_COPIED_CODE",
        token: "FROM_THE_COPIED_CODE",
      });
      // Register stores and send signals with `verification`.
    })
    .catch(() => console.info("Run Phantom is not running."));
}
```

TypeScript cannot read types from an address, so put `// @ts-ignore` above the
import. If your build tool refuses such an import, put the code into a
`<script type="module">` of the HTML page.

What to know about the connection:

- The address must be exactly the one in the browser. `localhost` and
  `127.0.0.1` count as two addresses, and so do two ports.
- One tab can be connected at a time. Close other tabs of the app.
- After a reload the same code connects again. Earlier events are gone.
- After one hour, or after a restart of Run Phantom, pair the app again.
- If your dev server swaps code without a reload, call
  `verification.disconnect()` before the code runs again.
- If your app sets a Content Security Policy, allow `http://127.0.0.1:5947` in
  `script-src` and `ws://127.0.0.1:5947` in `connect-src`.

## Check an action

1. Under **Find a live element**, enter the role and name of a button or field,
   such as `button` and `Save`, and choose **Find element**. Exactly one element
   has to match. **Find by** also searches by name, label or test ID.
2. Choose **Click selected element**, or enter a value and choose
   **Fill selected element**.
3. Under **Check the outcome**, pick a **Check type**, fill in its fields and
   choose **Check outcome**. **Add expected outcome** puts up to 10 outcomes in
   one check, and **Combine outcomes** says whether all of them must pass.
4. The result appears with its reason and is saved under
   **Verification reports**.

**Inspect visible elements** lists what can be found. On a small page, with up
to about 25 elements, you can **Choose** one there. **Exercise the app** clicks
and fills with a CSS selector instead. Use it when the page holds a frame from
another site, because then nothing can be selected in the first way.

These clicks and entries are made by script, not by a real mouse or keyboard. For
real input, use the [trusted browser](../../docs/trusted-browser.md).

A check covers the time since the last action that you started here, and events
are kept for 60 seconds. So check within a minute. To check something that you
do by hand, run the action **Snapshot** first, then use your app, then check.

| Check type | You enter | It passes when |
| --- | --- | --- |
| **Element** | A CSS selector, **Present** or **Absent** | At least one element matches, or none does |
| **Network response** | A part of the address, the method and the status | A request that began after the action got this status. Without a status, a request that failed passes too |
| **Console** | **Errors** or **Warnings**, and whether you expect any | At least one was seen, or none |
| **Application signal** | A name | Your app [sent this signal](#report-what-the-page-does-not-show) |
| **Registered state** | A [store](#report-what-the-page-does-not-show), a path such as `items.length`, a value and its type | The value is equal. The text `2` is not the number `2` |
| **Action transition** | A store value or a number of elements, and how it should change | It changed like this while the click ran. Choose the action **Click** and fill in this check before **Run action** |
| **Business response contract** | See [Response evidence](../../docs/verification-business-evidence.md) | The response holds the expected value |

## Read the result

| Result | What it means |
| --- | --- |
| **Pass** | What you expected was seen, and the page was quiet afterwards |
| **Fail** | The app did something else, or it did not happen within 5 seconds |
| **Inconclusive** | It cannot be decided. This never counts as a pass |

A check is **Inconclusive** when the app was disconnected, when events were lost
or older than 60 seconds, or when a value was hidden, cut or missing. It also
happens when the page does not get quiet: Run Phantom waits for 0.3 seconds
without an open request or a new event.

A result covers only the time that was watched. **Absent** and **None observed**
do not say that nothing happens later. A response counts as soon as its headers
arrive. If a stream has to be finished, send a signal at its end.

## Report what the page does not show

Your app can say itself that something is done, and let a check read its state:

```js
// After your app has really saved the order:
verification.signal("order.saved", { orderId: "A-17" });

// A store that checks can read:
const release = verification.registerStore("cart", () => ({
  count: cart.items.length,
}));
```

Return only the few plain values that you want to check. A function, a date,
`undefined`, or a field named like a password anywhere in the returned value
makes every check on that store **Inconclusive**. For Zustand, Redux, Pinia and
TanStack Query there are
[ready-made readers](../../docs/verification-store-adapters.md).

`release()` removes the store. `verification.disconnect()` ends the connection.

## Save a flow and replay it

1. Set the action under **Exercise the app** and its check under
   **Check the outcome**. Then choose **Add step to flow**. For a step that only
   checks, clear **Include current action in step**.
2. Add up to 20 steps, enter a **Flow name** and choose **Save flow**.
3. Under **Saved flows**, choose **Replay** while an app with the same address
   is connected. The replay stops at the first step that does not pass and saves
   one report.

A flow never holds typed text, so it cannot have a **Fill** step. Fill in the
form yourself before you replay.

When a button has changed so much that its step no longer finds it, choose
**Review repair**, pick the step and choose **Propose repair**. Compare the old
element with the new ones, select one and choose **Commit selected repair**.
This changes only the flow and clicks nothing. A proposal is valid for 60
seconds. Only click steps without an **Action transition** can be repaired.

## Hand a failed check to a coding agent

First choose your project folder in the chat behind **Debug** on a run page,
with **Choose folder…**. It must be the root of a Git repository.

Then open a report, choose **Prepare failure handoff**, tick the folder and
choose **Review selected changes**. The page lists the files that Git shows as
changed, and tests with a similar name. It runs no tests and keeps no file
contents. **Copy measured handoff** copies the result and its checks as JSON.

## More evidence

| Guide | Use it to |
| --- | --- |
| [Response evidence](../../docs/verification-business-evidence.md) | Check a value inside a response, such as the amount of a refund |
| [Store adapters](../../docs/verification-store-adapters.md) | Read Zustand, Redux, Pinia or TanStack Query |
| [Snapshots](../../docs/semantic-snapshots.md) | Compare what the page shows before and after a change |
| [Performance](../../docs/verification-performance.md) | See layout shifts, slow frames and loaded files around an action |
| [Trusted browser](../../docs/trusted-browser.md) | Use real mouse and keyboard input, or leave the code of the app alone |
| [Refund example](run-outcomes.md) | Compare what an agent says with what the app did |

## Use it from a coding agent

`runphantom setup` gives your coding agent these MCP tools:

| Tool | What it does |
| --- | --- |
| `app_session` | Lists, creates or disconnects paired apps |
| `app_observe` | Reads recent events and what is being watched |
| `app_act` | Looks at the page, clicks, fills in or reads a store |
| `app_assert` | Checks an outcome and saves a report |
| `app_flow` | Lists, saves, replays or deletes flows |

`app_assert` starts at the last click or fill. To start later, pass the `cursor`
of an `app_act` answer as `since`. It has no **Business response contract**; use
the page for that. `replay_run` is something else: it runs an agent again.

## What is stored

- **Recorded while connected:** address, method, status and duration of requests
  made with `fetch` or `XMLHttpRequest`, console messages, uncaught errors,
  route changes, signals and the stores that you register.
- **Not recorded:** request bodies, headers, cookies and what is in form fields.
  Response bodies only with **Capture response evidence**.
- **Hidden:** passwords, keys and tokens that Run Phantom recognises, and the
  text that you fill in from Run Phantom. If that text has fewer than 4
  characters, it is hidden only where it stands alone. Other private text can
  stay visible.
- **Kept:** reports, flows and snapshots, in the database on this computer.
  Events and tokens are only in memory. **Disconnect** deletes no report.
- **Deleted:** with an agent run go its reports and snapshots. In **Settings**,
  **Delete all runs…** also removes all reports, snapshots and flows.

## Options of `connect`

| Option | Default | What it does |
| --- | --- | --- |
| `url`, `sessionId`, `token` | Required | Come from **Copy setup** |
| `businessResponses` | `false` | Keeps copies of [responses](../../docs/verification-business-evidence.md) |
| `performanceEvidence` | Off | `{ enabled: true, metadata: "none" }` records [performance](../../docs/verification-performance.md) |
| `semanticRefs` | `true` | Needed for **Find a live element** and **Review repair** |
| `semanticSnapshots` | `true` | Needed for [snapshots](../../docs/semantic-snapshots.md) |
| `causalReadings` | `true` | Needed for **Action transition** |
| `sourceProvenance` | Off | `{ enabled: true, repoRoot: "/absolute/path/to/your/repo" }` adds the source file and line of a clicked React control to the report |

`sourceProvenance` works by itself in development builds of React 18. React 19
needs the [Vite adapter](./build/README.md). Files outside `repoRoot` are not
shown, and the source never changes a result.

## Limits

| What | Limit |
| --- | --- |
| Paired apps | 16, each for one hour |
| Events in memory | The last 60 seconds, at most 1,000 events or 1 MiB per app |
| Waiting time | 5 seconds for an action or a check |
| A selected element | 60 seconds, or until the list of elements changes |
| Outcomes in one check | 10 on the page. 50, up to 6 levels deep, through MCP |
| Saved flows | 100, with 20 steps each |
| Reports | 1,000 with up to 30 events each, then the oldest go. The page shows the latest 100 |
| A store value or signal | 4,096 characters of text with field names, 100 entries per list or object, 500 values, 8 levels |
| Names of stores and signals | 128 letters, digits and `.` `_` `:` `-` |
| CSS selector, filled text | 1,024 and 4,096 characters |
| Filled texts per pairing | 64 different ones |
| Fields that can be filled | Text, search, phone, address, e-mail, password and number fields, and text areas |

## When something does not work

| What you see | What to do |
| --- | --- |
| "origin must be a loopback HTTP(S) origin …" | Enter only the address and port of an app on this computer |
| The app stays disconnected | Compare the address with the browser, close other tabs of the app, or pair again |
| "A Run Phantom verification runtime is already connected on this page" | The code ran twice. Call `verification.disconnect()` first |
| "Too many application sessions …" | **Disconnect** an app that you no longer need |
| "Capture was incomplete …" | Repeat the action and check within a minute. If the page never gets quiet, pause what keeps sending requests or messages |
| "The state read was truncated or redacted." | Check the name of the store, and return fewer and plain values |
| "Application command timed out" | The page did not answer for 5 seconds. Reload the app |
| "saved flows cannot …" | Steps with typed text, with selectors or paths named like a password, or with `\` in a selector are not saved |

## Change the browser code

The code that your app loads is built from `browser/`. After a change there, run
`bun scripts/build-verification-sdk.ts`. With `--check` it only says whether the
built file is up to date.
