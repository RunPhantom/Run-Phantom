# Check an app in the trusted browser

Run Phantom can open your local app in a browser of its own, use a real mouse
and keyboard there, and check what happened. Use it when a click from JavaScript
is not enough, or when you do not want to add code to your app. "Trusted" means
that the page receives real input, as from a person.

For signals, the state of your app, values inside responses and most apps with a
sign-in, [connect the app](../src/verification/README.md) instead.

## Set it up

You need macOS or Linux, and exactly version 1.62.1 of Playwright, which Run
Phantom does not install itself. On Windows the browser does not open.

1. Install Playwright and a browser in any folder:

   ```bash
   mkdir -p ~/runphantom-browser && cd ~/runphantom-browser
   bun add playwright@1.62.1
   bunx playwright install chromium
   ```

   `firefox` and `webkit` work in the same way.
2. Stop Run Phantom and start it with the path of the module. In a source
   checkout, write `bun run dev` instead of `runphantom serve`.

   ```bash
   RUNPHANTOM_BROWSER_MODULE="$HOME/runphantom-browser/node_modules/playwright/index.mjs" \
     runphantom serve
   ```

3. Open **Verification** and go to **Trusted browser**. It now says
   **Browser runtime ready**. Whether the browser itself starts shows only when
   you open it.

## Prepare the page

**Take the pairing code of Run Phantom out of the page first.** The trusted
browser forbids Run Phantom's own address to every page. A page that still holds
the [code from Copy setup](../src/verification/README.md#connect-an-application)
can therefore not be opened.

Use a built version of your app. With the code from that guide, a production
build no longer holds it. A dev server with live reload does not work, because
it opens a WebSocket and loads many files at once. A page may do this:

| What | Allowed |
| --- | --- |
| Addresses | Only the one you open, on `localhost`, `127.0.0.1` or `[::1]`. Files from other addresses only when you [allow them](#settings) |
| Requests at the same time | 4. A fifth is refused and does not wait |
| Answers | Complete within 5 seconds, not compressed, no redirect, no download |
| Live connections | No WebSocket, and no stream that stays open |
| Cookies | In Chromium and Firefox only those that the server sets with `HttpOnly; SameSite=Strict; Path=/` and nothing else but `Secure`, one per answer. In WebKit none |
| Sign-in | No `Authorization` header |
| Certificates | For `https` only those that the computer trusts |
| Windows | No popups and no file pickers |

An answer that is refused may still have changed something on your server. The
page just never sees it.

If the page does anything else while it loads, **Open browser** fails. The message
names the address that the page asked for and says what to do. If the page does so
later, you see "Capture has gaps", and every further check in that browser is
**Inconclusive**. Change the app, then open a new browser.

## Check an action

1. Enter the address of your app in **Browser target URL**, choose a
   **Browser engine** and choose **Open browser**. You do not see the browser.
   Its window is 1280 by 720, and it starts without your profile, cookies and
   extensions.
2. Choose what to do in **Browser input**, how to find the element in
   **Browser target type**, and enter it in **Browser control target**. Exactly
   one visible, enabled element of the main page has to match.
3. Pick a **Check type** and what you expect. **Element**, **Network response**
   and **Console** work here. All others need a connected app and end as
   **Inconclusive**.
4. Choose **Run outcome check**. The result appears with its reason, and the
   report "Browser outcome" is saved under **Verification reports**.

To link the report to an agent run, open the page from that run with
**More actions**, **Verify app**.

| Browser input | What it does |
| --- | --- |
| click, hover, focus | On the element. Focus sends no mouse or key |
| fill | Replaces the text of a text, password, e-mail, search, phone or web address field, or of a text area |
| press | One key: Tab, Shift+Tab, Enter, Space, Escape, Backspace, Delete, an arrow, Home or End |
| select | Picks the entry of a list whose `value` you enter in **Option value**. The browser types its label, so the label may hold only 1 to 64 letters, digits, spaces, `.`, `_` or `-`, and no other label may begin with it. Lists with one choice and up to 100 entries |
| drag | From the middle of the element to the middle of the one in **Destination CSS selector** |

Clear **Send browser input before checking** to check without an input.
**Send input only** saves no report.

Afterwards the page says what became of the input: **completed**,
**not-dispatched** (nothing was sent) or **unknown** (it may have begun). An
unknown input is never sent again.

An input that changes the address of the page ends its own check as
**Inconclusive**, also when your app does this without a reload. Then choose
**Send input only**, confirm with **Use current generation**, and check without
an input. After a full page load, open the new address in a new browser.

**Cancel and close** ends the browser. Two can be open at the same time.

## Take pictures and videos

**Capture masked screenshot** keeps a picture of the visible part of the page.
It covers input elements such as text boxes and checkboxes, text areas, editable
areas, elements with `data-runphantom-private` or `data-private`, and text that
you filled in. Everything else stays readable, also a drop-down list and what is
inside a frame, so look at a picture before you share it.

For a video, tick **Record private raw video** and
**I consent to unmasked private video** before you open the browser. Nothing in
it is covered. Choose **Cancel and close** before 60 seconds or 32 MiB are
reached: only this puts the video into the list. At the limit the browser closes
by itself, and the video does not show up. Only one browser at a time can record.

The files are under **Private browser artifacts**. They stay after a restart and
after you delete all runs, so remove them there with **Delete artifact**.

## Check accessibility

**Accessibility evidence** tests up to four parts of the page with axe-core
4.11.0, in a Chromium that Run Phantom opened. Choose the **Audit rules**
(button names, image alternatives, form labels, text contrast), enter one CSS
selector per line in **Audit regions** and choose **Run accessibility audit**.
Each selector has to match exactly one visible element.

The result is shown and not saved. **No findings in selected scope** holds only
for these rules and parts. Frames and closed shadow roots are not tested.

## Use a Chromium that is already open

1. Start Chromium with `--remote-debugging-port=9222` and its own
   `--user-data-dir`.
2. Add `RUNPHANTOM_BROWSER_CDP=http://127.0.0.1:9222` to the start of Run
   Phantom, next to the path of the module.
3. Choose **List attached pages**, pick one in **Attached page** and choose
   **Select attached page**. Only pages on this computer are listed, up to 32,
   and never Run Phantom itself.

Here you can send input and take screenshots. Every check ends as
**Inconclusive**, because Run Phantom has not seen what the page did before.
While a page is selected, its requests follow the table above and may carry no
cookies, so a page with a sign-in stops working. WebSockets are not blocked
here. **Cancel and close** lets go of the page and leaves your browser open.

## Use it from a coding agent

| MCP tool | What it does |
| --- | --- |
| `browser_session` | Shows the status, opens, lists, selects and closes browsers |
| `browser_observe` | Reads recent requests, console messages and address changes |
| `browser_input` | Sends an input, checks an outcome, or both. A check saves a report |
| `browser_artifact` | Takes, lists and deletes pictures |

An agent cannot change the settings below, run its own JavaScript or open other
websites.

## What is stored

- **Reports** hold what was checked, up to 30 events such as requests and
  console messages, and the IDs of up to 3 files. They hold no pictures.
- **Headers, cookies and bodies** of requests are not stored.
- **Files** are in `~/.runphantom/browser-artifacts`, readable only by you.
- **Environment:** the browser gets no `RUNPHANTOM_` settings and no
  `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`. It does get the other variables of
  the terminal in which you started Run Phantom.

## Settings

Run Phantom reads these once, when it starts.

| Variable | Value |
| --- | --- |
| `RUNPHANTOM_BROWSER_MODULE` | Required. Absolute path of `playwright/index.mjs` |
| `RUNPHANTOM_BROWSER_CACHE` | Absolute path of the folder with the browsers, if it is not Playwright's usual one |
| `RUNPHANTOM_BROWSER_ARTIFACTS` | Absolute path for pictures and videos. Only you may have access to the folder |
| `RUNPHANTOM_BROWSER_ASSET_ORIGINS` | Up to 16 addresses, separated by commas, such as `https://fonts.example.com`. The page may load files from there with `GET` or `HEAD`, without cookies and own headers. Only in the Chromium that comes with Playwright 1.62.1 |
| `RUNPHANTOM_BROWSER_CDP` | Address of a Chromium that is already open on this computer |

## Limits

| What | Limit |
| --- | --- |
| Opening, input, check, closing | 15, 5, 5 and 10 seconds |
| Requests | 1,000 per browser, 5 seconds each |
| Headers | 100 fields and 16 KiB |
| Request and response body | 64 KiB and 2 MiB, 16 MiB of responses per browser |
| Filled texts | 4,096 characters each, 100 different ones and 64 KiB per browser |
| Screenshot | 1920 by 1080 and 8 MiB. Refused on a page with more than 10,000 nodes, 1,000 parts to cover or about 1 million characters |
| Saved files | 100 and 256 MiB in total |
| Accessibility check | 5 seconds, 2,000 nodes, 100 findings |

## When something does not work

| What you see | What to do |
| --- | --- |
| "Optional browser runtime is not configured" | Start Run Phantom with `RUNPHANTOM_BROWSER_MODULE` |
| "Optional browser runtime is unavailable" | Check the settings: absolute paths, Playwright 1.62.1, addresses without a path |
| "The page asks for …", "The page loads something from …" | Take the address out of the page, or [allow it](#settings) |
| "Browser engine or policy is unavailable" | Install that browser with `bunx playwright install`, or [prepare the page](#prepare-the-page) |
| "The daemon control origin cannot be a browser target" | You entered Run Phantom's own address. Enter that of your app |
| "Private browser artifact directory must be restricted to its owner" | Run `chmod 700` on the folder |
| "Two browser connections are already allocated" | Close one with **Cancel and close** |
| "no input dispatched" | The element was missing, hidden, disabled, in a frame, matched more than once, or is marked as private |
| "Input redaction capacity reached …", "Browser artifact capacity reached …" | Open a new browser, or delete files |
| "Browser teardown could not be confirmed; data was not cleared" | A browser did not close while you deleted all runs. Restart Run Phantom and delete again |
