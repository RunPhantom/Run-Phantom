# Compare what a page shows before and after a change

A snapshot lists the buttons, links, headings, fields and similar parts that a
page shows at one moment. Take one before a change and one after it, for example
when a coding agent has reworked a form, and see what was added and what is
gone. A comparison never passes or fails. To test one thing that has to happen,
use a [check](../src/verification/README.md#check-an-action).

## Take and compare snapshots

1. [Connect your app](../src/verification/README.md#connect-an-application). In
   **Verification**, go to **Snapshots**.
2. Enter a **Snapshot name**, such as "Before the change", and choose
   **Capture snapshot**. The page lists what it holds and selects it as
   **Before snapshot**.
3. Change your app or use it.
4. Enter another name and choose **Capture snapshot** again. This one becomes
   the **After snapshot**.
5. Choose **Compare snapshots**.

Snapshots are saved, so you can reload the page, restart Run Phantom or pair the
app again in between. You can compare any two of the same address and port. If
you opened **Verification** from an agent run, the lists show only the snapshots
of that run.

## Read the comparison

| What you see | What it means |
| --- | --- |
| **+ Insert** | Only the second snapshot has this element |
| **− Remove** | Only the first one has it |
| Both, with the same text apart from the ID in brackets | The element stayed, but it moved, was enabled or disabled, or has another label or test ID |
| "Represented order changed." | Appears with every change. Without additions and removals, elements have changed places |
| "No observed semantic changes in the captured scope" | Everything that the two snapshots hold is the same |
| "Partial or unavailable comparison" | A snapshot is not complete. A change in the missing part is not shown |
| "incomparable before/after" | Elements that were left out of the comparison: their text or the text of an element around them was cut, their place in the page could not be told, or they are inside one of two frames or components that look the same |

An element with a new text counts as one removal and one addition, together with
everything inside it. Equal elements are counted one by one, so a second
"Remove" button is an addition.

## What a snapshot holds

For every visible element with a role, a name or a `data-testid`, a snapshot
keeps the tag, role, name, label and test ID, whether it is disabled or
read-only, and the listed element it is in.

- **Text** comes from buttons, links, headings, list items, table cells,
  options, menu items, tabs and tooltips. Text in a plain paragraph or box is
  missing, unless one of these is around it.
- **Fields** are listed by their label. What is typed into them is never kept.
- **Hidden elements** are left out, and so is everything inside an element with
  the attribute `data-runphantom-private`.
- **Frames** of the same address and open shadow roots are included. Frames of
  another address and closed shadow roots cannot be read.

**Only the beginning of a longer page is kept.** There is room for about 25 to
40 elements, in the order of the page. After that you see "Partial capture:
transport-budget-limit", and a change further down is not noticed. To make room,
put `data-runphantom-private` on parts that you do not need, such as the
navigation. **Find a live element** no longer finds them either.

## Pass snapshots on

**Export selected snapshots** saves the one or two that you selected as
`runphantom-semantic-snapshots.json`. The file holds their names, the address of
the app, the time and the visible text, but no token and no link to a run. Read
it before you share it, because Run Phantom hides only passwords and keys that
it recognises.

**Import snapshots** reads such a file, also without a connected app. If one of
its snapshots is not valid, none is saved. Importing a file twice makes copies.

## Delete or turn off

Snapshots are kept in the database on this computer. Delete them under
**Saved observations**. They also go with the agent run that they are linked to.

If your app must never be captured this way, pass `semanticSnapshots: false` to
[`connect`](../src/verification/README.md#options-of-connect).

## Limits

| What | Limit |
| --- | --- |
| Saved snapshots | 100. Then delete one first, because none is removed for you |
| Text of an element | 240 characters. Longer text is cut, and this element and what is inside it are not compared |
| Page | 10,000 nodes, 64 levels deep, 31 frames and shadow roots |
| Export or import | 2 snapshots and 96 KiB |
| Comparison | 200 rows |

## Reasons for a partial capture

| Reason | What it means |
| --- | --- |
| `transport-budget-limit` | The page has more elements than a snapshot can hold |
| `inaccessible-frame` | A frame of another address was not read |
| `summary-truncated-or-redacted` | A text was longer than 240 characters or looked like a password or key |
| `name-limit` | A text was longer than 1,024 characters |
| `node-limit`, `depth-limit`, `tree-region-limit` | The page is larger than the limits above |
| `visibility-unavailable`, `role-limit`, `parentage-unavailable` | Single elements could not be read or placed |

## When something does not work

| What you see | What to do |
| --- | --- |
| "Snapshot origin or model does not match" | Compare two snapshots of the same address. `localhost` and `127.0.0.1` count as two |
| "Saved snapshot limit reached; delete a snapshot first" | Delete one under **Saved observations** |
| "Snapshot evidence contains credentials" | The file holds something that looks like a password or key. Take a new snapshot without it |
| "Unsupported snapshot transfer format", "Snapshot transfer digest mismatch" | The file is not an export of snapshots, or it was changed |
| "This runtime has no semantic tree capability" | The app was connected with `semanticSnapshots: false` |
