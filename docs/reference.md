# Settings, commands and shortcuts

## Provider keys

Most of Run Phantom needs no key. A key is used when you start something that
calls a model: the Playground, a model comparison, a prompt run, a model judge, a
review by a model, a summary of a saved run, or Ask. With an Anthropic key,
opening a run also asks Anthropic for its list of models.

- **Settings** > **Provider API keys** has a slot for OpenAI, Anthropic and
  Google Gemini, a **Test connection** button that makes one models-list
  request, and a note saying which key is in use.
- **Environment variables** `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` and
  `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) are read by the daemon at start.
- **A key saved in Settings wins** over the environment. Clear the saved key to
  use the environment key again.

Saved keys are stored in `~/.runphantom/secrets.json`, in a folder only your
user can read. Keys stay in the daemon: the UI is never sent a key value back,
and each key is sent only to its own provider.

Prompt runs, model comparisons and a model that plays the user also need a
spending limit. It is zero until you set `RUNPHANTOM_COMPARISON_OPENAI_BUDGET_USD`
or `RUNPHANTOM_COMPARISON_ANTHROPIC_BUDGET_USD` where you start Run Phantom.
This limit is a total for each provider, not for one run. It counts everything
that is already recorded for them in this database, and a restart does not reset
it. Raise the number when it is used up.

## Settings and commands

| Setting | Purpose | Default |
| --- | --- | --- |
| `RUNPHANTOM_PORT` | Local daemon port; setting it requires that exact port | `5947` when available |
| `RUNPHANTOM_BIND_HOST` | Local daemon bind address | `127.0.0.1` |
| `RUNPHANTOM_UI_PORT` | Development UI port | `5948` |
| `RUNPHANTOM_DB_PATH` | Local SQLite file; on macOS and Linux each start removes access to this file for other users, but not to the port | `~/.runphantom/runphantom.db` |
| `RUNPHANTOM_URL` | Daemon URL for MCP and supporting scripts | `http://127.0.0.1:5947` |

Use exported shell variables for daemon overrides. The
[environment reference](../.env.example) explains local settings, provider keys,
and the permission controls for the chat beside each page. Team configuration
is documented separately in the [team guide](../src/team/README.md).

There is no login: everybody with an account on the same computer can reach the
port, read the runs and start programs as you. Do not run Run Phantom on a shared
server.

In the chat, Claude Code and Codex can read your runs and the files of the project,
and leave notes on runs. They can do more only if you turn that on, on the connect
card or in **Settings**, **Agent endpoints**: change files, run commands, replay a
run, ask the captured agent, act in an app or a browser, and work with datasets,
evaluations and reviews. Text inside a recorded run
could then also tell them to do something.

| Command | What it does |
| --- | --- |
| `runphantom` | Start in the background and open the page. |
| `runphantom --help` | All commands and settings. |
| `runphantom serve` | Run in the foreground. |
| `runphantom status` | Is it running? |
| `runphantom stop` | Stop it. |
| `runphantom setup` | Add skills, MCP tools and hooks to the coding agents on this computer. |
| `runphantom connect --file=/path/to/agent/.env` | Write the trace address to a file. |
| `runphantom runs` | List, read, review and compare captured runs. |
| `runphantom eval --help` | Datasets, fixes and the release gate. |
| `runphantom mcp` | MCP server over standard input and output. |

`runphantom` is the installed command. Without it, run `bun run build` once in
the Run Phantom folder, then write `bun /path/to/Run-Phantom/src/index.ts`
instead. Commands that start your agent or write a file use the folder you are
in.

## Keyboard shortcuts

Press `?` anywhere to see every shortcut for the current page. `Mod` is Command
on macOS and Control elsewhere.

| Keys | Action |
| --- | --- |
| `Mod`+`K` | Open the command palette: go to a page, open a recent run, search, or run an action |
| `?` | Show keyboard shortcuts |
| `/` | Focus the search or filter field on Runs and Search |
| `Mod`+`B` | Collapse or expand the sidebar |
| `Mod`+`J` | Open or hide the coding-agent pane |
| `g` then `h` `r` `s` `b` `e` `q` `p` `y` `v` `c` `,` | Go to Home, Runs, Search, Saved, Evaluations, Review queues, Prompts, Playground, Verification, Cost & usage, Settings |
| `j` / `k` | Next / previous run, search result or step |
| `Enter` | Open the highlighted run, result or step |
| `x` | Select or clear the highlighted run (Runs) |
| `e` | Jump to the next failed step (run detail) |
| `Mod`+`F` | Find a step in the trace (run detail) |
| `\` | Show or hide the run list (run detail) |
| `Esc` | Clear the selection, step search or drawer |

The theme can be light, dark or follow the system, from the header button or
the palette.

## Playground

The Playground sends one prompt to up to three OpenAI, Anthropic or Gemini models
and shows the answers side by side, with time, tokens and estimated cost. **Open
in Playground** on a captured model call loads it there. Every call is saved as a
run.

## Costs

A cost that your trace reports is used as it is. Otherwise Run Phantom estimates
it from a price list that is part of the program and works offline.

- `est.` marks an estimate.
- A `+` after a total means that a part of it has no known price or token count.
  The real total can be higher.
- A call without a known price shows no cost.
- A run that never recorded its end, for example because the agent crashed, counts
  with every model call that arrived. A call that had not ended is missing.

**Cost & usage** shows spending and tokens over time, by model and by agent.

## Search, import and export

Search matches literal text, with bounded execution and paged results. Narrow a
query if it exceeds the time limit. Pagination follows the live store rather
than a frozen snapshot.

Choose **More actions** > **Download** on a run to save it as versioned JSON,
and use **Import trace** on the Search page to open an exported capture. Importing a trace with an
existing ID replaces its captured spans. Identical annotations can be
reimported, while conflicting annotation identities or changes that would
orphan notes reject the whole import.

Exports recovered only from a saved cache are marked as legacy captures and may
contain compacted payloads.
