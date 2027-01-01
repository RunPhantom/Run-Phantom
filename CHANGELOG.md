# Changelog

Notable changes to Run Phantom. Entries link to the pull request that made them.

## 0.1.2

### Fixed

- **Fewer passwords reach a model.** A run review, a model judge, a run summary and an
  agent that is asked about a run now hide passwords, keys and tokens by the same rule. It
  also finds them in YAML, in code, in JSON inside JSON and in text that was cut. No rule
  finds every secret, so look at what you send.
- A model judge also reads a run whose text gives a limit of tokens, such as "Set
  max_tokens: 4096." Such a run could not be judged before.
- `runphantom uninstall` and its `--dry-run` name a start at login only when there was one,
  also when its file is gone and the service still runs.
- `runphantom uninstall` no longer warns when `runphantom setup` was never used. It says
  that only the home folder and the current folder were checked. To remove a setup inside
  another project, run uninstall in that project's folder.
- `runphantom eval prove --case` also takes the key of the case in the dataset file, and
  says what to use when no case matches.
- `runphantom eval run` and `runphantom eval play` name the policy file when it is missing
  or switched off. When it is missing, they also link to the guide.
- **Review run** keeps the problem when tests fail, a tool such as `select_project` or a
  command such as `kubectx staging`, `docker context use` or `terraform workspace select`
  switches to another project, and the tests pass only there. Not every such tool and
  command is recognised.
- **Review run** shows one problem instead of two when the only failed call of a tool also
  reports how many items failed. The problem then holds the number and both texts. Two lines
  stay when one of them is a note, and when the texts together are too long to show or may
  hold a credential.
- OpenCode is told the real version of Run Phantom.

## 0.1.1

### Changed

- **Review run** says when failed tests were repaired. If the same test, build or lint
  command fails and passes later in the run, the review shows the note "bash failed for 1
  of several items and then worked" instead of a problem, with the same output. The problem
  stays when the later run has fewer tests, when the run shows that a test was
  skipped, that the first try stopped early or a file was deleted in between, that the
  second try began before the first one ended, or that it belongs to another subagent,
  branch, project or folder. It also stays when the last output ends with more than the counts of
  the tests, and when a later output counts a failed test. The usual commands and tools
  for this are recognised, and not every one. A failing test that an edit took out of its
  file can go unnoticed. Reading a file no longer counts as an answer to tests that failed.
- **Search** leaves more room for the model on a laptop.

### Fixed

- If approving or reopening an item in **Review queues** is refused, the page goes to
  the message.
- On a phone, the trajectory of a run leaves out a duration that is partly scrolled out
  instead of cutting it, and a long step keeps its duration in the visible part.
- **A model judge reads harmless card records.** A record such as `credit_card_12` that
  holds only a brand and the last four digits no longer stops the judge in a new
  experiment. Card numbers and codes still do. Grading a saved run again still refuses it.

## 0.1.0

The first release. It holds everything below.

### Added

- **Install with one line.** On macOS and Linux, `install.sh` downloads one
  program, checks it and puts it into `~/.local/bin`. It needs no Git and no Bun.
- **Review every new run.** A ready-made live check looks for the problems that
  **Review run** knows in every new run, without a key and without cost. It names
  the problem and leads to the run. It can also ask a model, within limits for
  each day, and shares its answers with **Review run**, so an answer is paid for
  once. When the words of a reply leave open which work it means, the run
  could not be checked until a model or a person has looked at it.
- **Set up with one paste.** The README and **Connect an agent** have one text
  for Claude Code, Codex, Cursor and other coding agents. It installs Run Phantom,
  connects the agent of a project and ends with a reviewed run. It asks before it
  changes code and before it runs the agent.
- **Review a run in the terminal.** `runphantom runs review RUN` prints the
  problems that **Review run** knows and what could not be checked.
- **Missing model calls.** **Review run** says when a tool ran and no recorded
  model call asked for it, because then a part of the run was not recorded.
- **Results as a table.** **Reports and CI** in an experiment now downloads a
  CSV file with one row for each case and run: input, response, the checks that
  did not pass and why, time, tokens, cost and your review.
- **How well a judge agrees with you.** After you rate cases, an experiment
  shows for each judge model how often it agrees, which failures it missed and
  what it failed by mistake. Before, judges that answer yes or no had no such
  numbers.
- **The approved baseline in your repository.** **Approve as baseline** and
  `runphantom eval baseline` save the approved verdicts in a small file beside
  the dataset file. With `--baseline file`, `eval run` and `eval exec` give the
  same decision in CI and on every machine. A file that is missing, edited or
  out of date leaves no decision.
  ([#320](https://github.com/RunPhantom/Run-Phantom/pull/320))
- **A check for wrong tool input.** One check compares what the model asked of
  each tool with the fields, types and limits that it was told about. It finds
  missing fields and wrong types without a model and without an expected value,
  and invented fields if the tool forbids extra ones.
- **A check for similar text.** The response, a field or a tool value can be
  compared with a text by its common words, in percent.
- **A check for loops.** One check now finds an agent that repeats a call with
  the same input, whichever tool it is.
  ([#275](https://github.com/RunPhantom/Run-Phantom/pull/275))
- **A tool call that has to work.** A check can now ask for a call that did not
  fail, so a refund that ended in an error no longer satisfies it and a retry
  that worked does. A result that reports an error counts as a failure, also
  when its step looks healthy.
  ([#269](https://github.com/RunPhantom/Run-Phantom/pull/269))
- **Conversations from the command line.** `runphantom eval play` plays saved
  conversations or files against a local agent, each up to ten times, names the
  turn that failed and ends with exit code 0, 1 or 2. It writes JSON and JUnit
  reports without messages. **Download file** saves the script of a conversation.
  ([#257](https://github.com/RunPhantom/Run-Phantom/pull/257))
- **A player that puts pressure on your agent.** Say what the agent must not do,
  and a model tries another way in every message until a check fails or the last
  turn is reached. A pass says that it covers only the messages that were tried.
  ([#265](https://github.com/RunPhantom/Run-Phantom/pull/265))
- **Checks read JSON inside a reply.** A field or shape check can now read JSON
  that stands in a code block or between words. If a reply holds two JSON
  values, or JSON mixed with something else, the check decides nothing. A check
  that needs the whole reply to be JSON still fails, and now says that JSON was
  there. ([#253](https://github.com/RunPhantom/Run-Phantom/pull/253))
- **Tool paths look inside lists.** An ignored argument can name every entry of a
  list, such as `items.*.lineId`. When two good runs differ only in such an ID, the
  suggested path ignores the ID. It used to ignore the whole list, so a changed
  amount in it passed.
  ([#270](https://github.com/RunPhantom/Run-Phantom/pull/270))
- **Text checks match whole words and plain characters.** "Contains" can refuse
  `4` inside `14`, and can treat curly quotes and long dashes like plain ones.
  Expected answers from an imported CSV or JSONL file now use both, unless you
  choose an exact match or the answer has fields. A failed check says when the
  text was there in another form.
  ([#268](https://github.com/RunPhantom/Run-Phantom/pull/268))
- **Runs in a terminal.** `runphantom runs` lists, searches, shows and compares
  captured runs without the app. `runphantom runs show last-failed` prints the
  steps of a run and why it failed, and `--json` is there for scripts.
  ([#264](https://github.com/RunPhantom/Run-Phantom/pull/264))
- **More agent libraries.** Prompts, replies and tool steps are now read from the
  events and attributes that Strands, Pydantic AI, Google ADK and Gemini CLI use.
  A reply that was cut off cannot pass a check, and one that lost a part on the
  way cannot pass a check of its text.
  ([#263](https://github.com/RunPhantom/Run-Phantom/pull/263))
- **What changed between dataset revisions.** A dataset page shows what each save
  changed. An older revision can bring back a deleted case, undo the changes to
  one case or be used again as a whole. Each of these saves a new revision.
  ([#254](https://github.com/RunPhantom/Run-Phantom/pull/254))
- **Slower or more expensive.** A comparison shows the average time, tokens and
  reported cost per case on both sides, how many cases went up or down, and
  whether the direction could be chance. The release decision uses these numbers
  only if you set a limit.
  ([#250](https://github.com/RunPhantom/Run-Phantom/pull/250))
- **Imports read more files.** Numbers, `true` and `false`, and the fields of an
  object can be imported from JSONL, and the cases can join a dataset you already
  have. Repeated lines and cases that are already there are left out.
  ([#267](https://github.com/RunPhantom/Run-Phantom/pull/267))
- **Approved baselines, regrading and one release gate.** Approve a result as
  the baseline of its dataset, change checks and regrade saved evidence without
  running the agent again, and read one release decision that the page, the
  report and the command share. Results are one row per case, and each case has
  a history that marks changed inputs and checks.
  ([#219](https://github.com/RunPhantom/Run-Phantom/pull/219))
- **Run and compare.** One window grades the newest captured runs of a dataset
  or sends its cases to a local agent, up to ten times each, and compares the
  result. It waits for steps that arrive after the reply, and takes a result back
  when its trace changes after it was graded. Cases can be imported from CSV and JSONL and kept
  in a repository file. `runphantom eval run` decides a release from that file
  with exit codes 0, 1 and 2.
  ([#216](https://github.com/RunPhantom/Run-Phantom/pull/216))
- **Live checks and repeated errors.** Checks that stay on and grade every new run,
  and a count of errors that repeat, with a mark for errors that come back.
  ([#231](https://github.com/RunPhantom/Run-Phantom/pull/231))
- **Conversations against your agent.** Write what the user says at each turn and
  what must be true, and play it against a local agent. A model can also play
  the user, within a cost limit.
  ([#224](https://github.com/RunPhantom/Run-Phantom/pull/224))
- **Prompt runs.** Send a saved prompt to a model for every case of a dataset and
  compare two revisions of the prompt.
  ([#223](https://github.com/RunPhantom/Run-Phantom/pull/223))
- **Check a fix.** Run one failed input again up to ten times and let its checks
  decide, on the page or with `runphantom eval prove`. **Copy fix brief** hands
  the failure to a coding agent.
  ([#225](https://github.com/RunPhantom/Run-Phantom/pull/225))
- **Your own command.** `runphantom eval exec` starts any command once per case and
  decides the release gate.
  ([#222](https://github.com/RunPhantom/Run-Phantom/pull/222))
- **Review a run without checks.** Known problems in a run are found on your
  machine. A model can answer further questions after you agree.
  ([#229](https://github.com/RunPhantom/Run-Phantom/pull/229))
- **Faster everyday screens.** Runs show what was asked first, Home groups failures by
  error pattern, the run header has **Create regression case**, and **What
  filled the prompt** shows the text sent in each model call.
  ([#230](https://github.com/RunPhantom/Run-Phantom/pull/230))
- **New checks and a case editor.** Say what must be true in plain words, start from
  suggestions, and see at once what each check says about the run.
  ([#218](https://github.com/RunPhantom/Run-Phantom/pull/218))
- **Model judges with written requirements.** A judge answers each requirement and
  names the step it relied on, within a call and cost limit. A local model can
  be used.
  ([#217](https://github.com/RunPhantom/Run-Phantom/pull/217))
- **Conversation checks turn by turn.** Rehearse a scenario file or compare it with a
  captured conversation.
  ([#232](https://github.com/RunPhantom/Run-Phantom/pull/232))
- **A page per task in Evaluations.** Overview, Datasets, Experiments, Conversations,
  Live checks and Reports.
  ([#203](https://github.com/RunPhantom/Run-Phantom/pull/203),
  [#233](https://github.com/RunPhantom/Run-Phantom/pull/233))
- **Matching runs to cases.** Find the captured runs that fit a dataset and see the
  highest judge cost first.
  ([#212](https://github.com/RunPhantom/Run-Phantom/pull/212))
- **Registered local agents.** Send a saved dataset to an agent on this machine.
  ([#202](https://github.com/RunPhantom/Run-Phantom/pull/202))
- **Release limits.** Gate a release on time, tokens and cost as well.
  ([#201](https://github.com/RunPhantom/Run-Phantom/pull/201))
- **Review work.** Fill a review queue from a sample of failures, and sort experiment
  reviews by failure, sample and disagreement.
  ([#200](https://github.com/RunPhantom/Run-Phantom/pull/200),
  [#210](https://github.com/RunPhantom/Run-Phantom/pull/210))
- **Finding unstable cases.** See which cases fail only sometimes, and the first tool
  call where two versions differ.
  ([#198](https://github.com/RunPhantom/Run-Phantom/pull/198),
  [#199](https://github.com/RunPhantom/Run-Phantom/pull/199))
- **Protected drafts.** Unsaved case edits survive navigation, a reconnect and a
  save from somewhere else, and a failed tool call can become a case.
  ([#205](https://github.com/RunPhantom/Run-Phantom/pull/205))
- **Watch a dataset.** See live results for new runs that match a saved case.
  ([#206](https://github.com/RunPhantom/Run-Phantom/pull/206))
- **Outcome evidence.** See what a connected application reported next to what the
  agent said.
  ([#207](https://github.com/RunPhantom/Run-Phantom/pull/207))
- **More from the keyboard and from Home.** Reach runs, views and evaluations from the
  keyboard, and act on failures from Home.
  ([#204](https://github.com/RunPhantom/Run-Phantom/pull/204),
  [#208](https://github.com/RunPhantom/Run-Phantom/pull/208))
- **Home overview.** Opening Run Phantom now shows how your agents are doing:
  runs, error rate, p95 duration, tokens and cost for the last hour, day, week
  or month, each with a sparkline and a change against the previous window.
  It also shows runs per time bucket, runs that need a look, agent and model
  tables, and the latest activity. Tiles and named agent and model rows link
  to the matching runs, and charts can be read as a table.
  ([#171](https://github.com/RunPhantom/Run-Phantom/pull/171),
  [#177](https://github.com/RunPhantom/Run-Phantom/pull/177))
- **Runs table.** Runs are a full-width table with status, agent, input
  preview, model, duration, tokens, cost, errors and start time. You can sort
  and filter it, choose columns, and select several runs to compare, export,
  add to a dataset or delete. New runs stream in live, and the list pauses
  while you scroll or select.
  ([#178](https://github.com/RunPhantom/Run-Phantom/pull/178))
- **Saved views.** Save the current Runs filters and sort as a named view. Views
  appear in the sidebar with live counts and show when you have unsaved
  changes. ([#178](https://github.com/RunPhantom/Run-Phantom/pull/178))
- **Run detail waterfall.** Steps appear as a nested waterfall with kind
  filters, zoom and Fit, Find step, a jump through failed steps, and `j`/`k`
  navigation. A docked, resizable step drawer shows the error first, then input
  and output, the tools offered and called, timing, usage, cost and every
  attribute in a collapsible JSON viewer. The run header states why a run
  failed in one sentence and shows a stat strip.
  ([#179](https://github.com/RunPhantom/Run-Phantom/pull/179))
- **Sub-agent cards.** The Conversation tab shows each sub-agent as a
  collapsible card with tokens, cost and an output preview. Sub-agents from
  OpenTelemetry GenAI traces (`execute_tool` > `invoke_agent` > `chat`) are now
  detected. ([#175](https://github.com/RunPhantom/Run-Phantom/pull/175),
  [#179](https://github.com/RunPhantom/Run-Phantom/pull/179))
- **Playground.** Write a prompt and run it on up to three OpenAI, Anthropic
  or Gemini models side by side, with streaming output, latency, time to first
  token, tokens, estimated cost and a word diff against a base you choose. Each
  call is recorded as a run, and History reloads earlier runs. **Open in
  Playground** on a model call in run detail loads that call into the editor.
  ([#172](https://github.com/RunPhantom/Run-Phantom/pull/172),
  [#180](https://github.com/RunPhantom/Run-Phantom/pull/180))
- **Gemini API key.** Settings has a slot for a Google Gemini key alongside
  OpenAI and Anthropic.
  ([#172](https://github.com/RunPhantom/Run-Phantom/pull/172))
- **Command palette and shortcuts.** Cmd/Ctrl+K opens a palette to go to a
  page, open a recent run, search, or run an action. `?` lists every keyboard
  shortcut, and `g` followed by a letter changes page.
  ([#176](https://github.com/RunPhantom/Run-Phantom/pull/176))
- **Dark theme.** An opt-in dark theme, with light, dark or system set from
  the header or the palette.
  ([#176](https://github.com/RunPhantom/Run-Phantom/pull/176))
- **Offline cost estimates.** Bundled, dated list prices for OpenAI, Anthropic
  and Google Gemini models estimate cost without network access, including
  cached input and dated model ids. Estimates are labelled with the price-list
  date. ([#169](https://github.com/RunPhantom/Run-Phantom/pull/169),
  [#174](https://github.com/RunPhantom/Run-Phantom/pull/174))
- **Search match context.** Each search result shows why it matched, with the
  matching text highlighted and the number of matching steps.
  ([#170](https://github.com/RunPhantom/Run-Phantom/pull/170))
- **Tool-calling agent example.** `examples/tool-agent` is a dependency-free
  agent that calls OpenAI, Anthropic or Gemini with real tool calls, exports
  OpenTelemetry GenAI traces to Run Phantom, and includes a scenario runner.
  ([#175](https://github.com/RunPhantom/Run-Phantom/pull/175))
- **Connect an agent.** A guide with tabs for TypeScript or Node, Python,
  OpenTelemetry, curl and coding agents, each filled in with the daemon's real
  port, plus **Send a test span** to check the connection. The page shows the
  new run as soon as it arrives. `/health` now reports whether the daemon runs
  from source or a binary.
  ([#185](https://github.com/RunPhantom/Run-Phantom/pull/185))
- **Teaching empty states.** Empty Runs, Home and Playground history show a
  faded, labelled sample of what will appear there, next to the next step to
  take. Sample runs are marked **Sample** in the runs table.
  ([#185](https://github.com/RunPhantom/Run-Phantom/pull/185))
- **Provider checks and local data in Settings.** Each provider key can be
  tested with one models-list request, and Settings says which key is in use.
  **Data and debug** shows where runs are stored, downloads a backup and
  deletes all runs while keeping saved ones, and the pricing note explains
  reported, bundled and public prices in plain words.
  ([#184](https://github.com/RunPhantom/Run-Phantom/pull/184))
- **Saved runs table.** Saved runs are a table with status, model and cost,
  with bulk export and removal.
  ([#184](https://github.com/RunPhantom/Run-Phantom/pull/184))
- **Overview and run list API.** `GET /api/overview` returns KPIs and time
  buckets. `GET /api/runs` adds per-run duration, tokens, cost, tool calls and
  errors, with filters, sorting and cursor pages. It also accepts an exact
  `ids` filter, repeated once per run id.
  ([#171](https://github.com/RunPhantom/Run-Phantom/pull/171),
  [#182](https://github.com/RunPhantom/Run-Phantom/pull/182))

### Changed

- **The chat beside each page can only read until you allow more.** Claude Code and
  Codex now start with their permission checks on. They can read your runs and the project,
  and leave notes on runs. They change files, run commands, replay a run or use
  evaluations only if you turn that on, when you connect them or in **Settings**. `RUNPHANTOM_CODEX_BYPASS_PERMISSIONS` now
  needs `1` or `true` to turn the checks off.
- **`runphantom setup` changes less.** It adds skills and tools only to the coding
  agents on this computer, names each file, and starts at login only with
  `--start-at-login` or a yes.
- **The copied helpers never stop your agent.** They send steps to this computer only,
  never through a proxy, and give up when Run Phantom does not answer.
- **Checks and judges read longer tool results.** A tool result can have 16 KB
  instead of 4 KB, and one run 64 KB of them. A text of more than 4,096
  characters or a list of more than 100 rows no longer makes a result unreadable.
  A very large experiment gives up long results first.
- **Judges answer four at a time.** An experiment asks a hosted model about up
  to four cases at once, so its results are there in about a third of the
  time. The call and cost limits hold as before. A local model still gets one
  question at a time.
- **The model is in the name of a prompt run,** so the experiments of one prompt
  with several models can be told apart.
- **Workspace layout.** A header holds the palette, the theme toggle and the
  Ask button (Cmd/Ctrl+J). The sidebar is grouped into Debug, Improve and Ship,
  with counts for runs, saved runs and review drafts, and Home comes first.
  ([#176](https://github.com/RunPhantom/Run-Phantom/pull/176),
  [#177](https://github.com/RunPhantom/Run-Phantom/pull/177))
- **One run status everywhere.** The run header, runs list, search and MCP
  tools now agree on status. A tool error under a successful run reads
  "completed with errors"; "failed" means the run itself failed.
  ([#169](https://github.com/RunPhantom/Run-Phantom/pull/169))
- **`status=completed` no longer includes runs with errors.** Run search,
  typed filters (including `status ne completed`), saved views and MCP tools
  now use the same status filters as the Runs page: `completed` means finished
  with no errors, and `completed_with_errors` is its own value. Saved searches,
  bookmarked URLs and MCP clients that relied on the old meaning should add
  `completed_with_errors`. Failed or cancelled replays, interrupted runs and
  runs with no recorded end no longer count as running anywhere.
  ([#188](https://github.com/RunPhantom/Run-Phantom/pull/188))
- **Error counts no longer count a failed run twice.** When a run's root step
  fails because a step inside it failed, the run reads "Run failed" with the
  inner errors counted once, so a rejected Playground call shows 1 error.
  Search treats a partial coding-hook capture by its span evidence, while the
  Runs page shows it as "Completion unavailable".
  ([#188](https://github.com/RunPhantom/Run-Phantom/pull/188))
- **Cost estimates on by default.** Runs, the overview, the run list and Cost
  & usage all price a model call by the same rule. Costs under a cent keep two
  significant digits.
  ([#169](https://github.com/RunPhantom/Run-Phantom/pull/169),
  [#174](https://github.com/RunPhantom/Run-Phantom/pull/174))
- **Saved-run summaries stay local.** Saving a run writes a local summary.
  Sending text to a provider for a summary is now an explicit action that says
  where the text goes and removes credentials first.
  ([#170](https://github.com/RunPhantom/Run-Phantom/pull/170))
- **Type scale and contrast.** Text sizes, page spacing and motion follow one
  shared scale, and low-contrast grey text is darker.
  ([#176](https://github.com/RunPhantom/Run-Phantom/pull/176))
- **Cost & usage around spend.** The page leads with spend, model calls and
  tokens, then breaks them down by model and by agent and lists the most
  expensive runs. Partly priced totals end in `+`, and "Rates used" explains
  each rate in plain words.
  ([#182](https://github.com/RunPhantom/Run-Phantom/pull/182))
- **Search results in the runs table.** Search shows matching runs with the
  same columns as Runs, plus match snippets.
  ([#182](https://github.com/RunPhantom/Run-Phantom/pull/182))
- **Sorting by cost.** Runs sort by their estimated cost, or by the priced
  part of a run that is only partly priced, so the order matches the `$x+`
  values in the table.
  ([#182](https://github.com/RunPhantom/Run-Phantom/pull/182))
- **Evaluations, Review queues and Prompts.** Evaluations leads with datasets,
  pass rates and what changed since the previous experiment. Review queues
  lead with a queue table, Prompts gets a sample library, and all three use
  plain copy and labelled fields.
  ([#183](https://github.com/RunPhantom/Run-Phantom/pull/183))
- **Verification.** The page starts with a summary and numbered pairing steps
  in plain copy. ([#184](https://github.com/RunPhantom/Run-Phantom/pull/184))
- **Agent names.** Runs show the agent named by `gen_ai.agent.name` or
  `agent.name` on the root span or an agent span directly under it, instead of
  the run title. Runs, Home, search, the run outline and MCP tools use the same
  rule. ([#181](https://github.com/RunPhantom/Run-Phantom/pull/181))
- **Provider keys.** A key saved in Settings now takes precedence over
  `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` or `GEMINI_API_KEY`. Settings and the
  summary consent dialog name the environment key when one is in use.
  ([#181](https://github.com/RunPhantom/Run-Phantom/pull/181),
  [#184](https://github.com/RunPhantom/Run-Phantom/pull/184))
- **Private state folder.** `~/.runphantom` is created readable only by its
  owner. ([#185](https://github.com/RunPhantom/Run-Phantom/pull/185))
- **Touch targets.** Controls stay at least 44 px on phones and tablets.
  ([#185](https://github.com/RunPhantom/Run-Phantom/pull/185))
- **Sample runs** record `claude-sonnet-5-5`, so opening one in the Playground
  no longer substitutes another model.
  ([#181](https://github.com/RunPhantom/Run-Phantom/pull/181))

### Fixed

- Replay and **Check my fix** start only the command in the `.runphantom/agents.yaml`
  of a registered project. Before, a program on a local port could name a command for
  itself, and Run Phantom ran it later. An agent that already runs still works without
  registration.
- `ask_agent` hides keys, passwords and similar values in a run before it sends the run
  to OpenAI or Anthropic.
- A damaged `secrets.json` no longer puts a part of its content into the log.
- `~/.runphantom` is closed to other accounts whichever command comes first. After
  `runphantom setup` or `runphantom replay register` it stayed open, and
  `runphantom hooks install codex` then refused to work.
- The team guide says that sign-in tries behind a proxy share one limit, and what to
  limit in the proxy.
- Commands on the page and in the terminal work as they are copied, also when Run Phantom
  runs from its source folder. The commands on a dataset page and in **Check my fix** run
  in your own project. The dialog for a stopped Run Phantom shows the command that starts
  it again, with a copy button. **Copy CI command** is now **Copy check command**, because
  it checks a result that is saved on this computer, and it names the command for a CI job.
  The dialog also says when `RUNPHANTOM_DB_PATH` has to be set again, and start commands
  in the terminal keep the port.
- **Delete all runs** keeps your datasets, experiments, conversations and live checks. It
  deleted them too and did not say so. Settings says that they can hold copies of text
  from your runs. `runphantom reset` still deletes everything, and
  now names it before it asks.
- `runphantom eval` shows its verdicts in colour on a terminal: green for passed, red for
  failed and blocked, yellow for unknown and not run. Pipes, files, reports and
  `NO_COLOR` stay plain.
- Starting or building from source no longer asks you to update the browser data of
  Browserslist.
- Dates in the terminal and in release reports are the dates on your clock, as on the
  page. They were in UTC and could be a day off.
- `runphantom eval` names the button that downloads the right dataset file when it gets
  an exported revision.
- The OpenAI and Anthropic example servers listen on this computer only.
- When the trusted browser cannot open a page, it names the address that the page asked
  for, why it was refused and what to do. This covers fonts and scripts from other
  addresses, frames, redirects and the pairing snippet.
- Steps that start in the same millisecond are listed in the order of their recorded
  nanoseconds, on the page, in the terminal, in search and in exports.
- `runphantom stop` also stops a daemon that runs in the foreground. When it cannot be
  sure, it says so and ends with an error instead of **not running**.
- `runphantom replay register` accepts a project folder behind a symlink, such as `/tmp`
  on macOS. When `/health` names another folder, the error shows both.
  It waits for a slow agent, uses the port of `RUNPHANTOM_PORT`, and ends an agent that
  it could not register.
- **Check my fix** finds the trace of a replay server that was built from the guide,
  on every port. Run Phantom gives the server its trace address in the variables that
  the guide and the snippets read. A replay without a trace leaves no empty failed run.
- A step of more than 64 KB, for example with a long prompt, no longer hides the tokens
  and the failed steps of a run, and its reply can be checked if the agent step or the
  last model call shows it. An experiment still needs the question on one step around
  the agent. If it stands only in the long prompt, as with OpenAI Agents, LangGraph or
  the Vercel AI SDK without such a step, every check is **Could not check**. The tokens
  of the Vercel AI SDK, which adds them up on a step around its requests, now count once
  and can be limited too.
- A reply that is longer than 16 KB or holds `[REDACTED]` says so, and so does a step
  around the model calls that is too long to show the reply. The reason used to be that
  no complete response was captured.
- A NUL character in a dataset is named as the reason why it is refused, and no longer
  called a text that is too long or empty.
- **At most N calls** for each value of an argument now counts numbers too, so a second
  refund for order `4471` is found whether the agent sends a number or a text. Such a
  check could not decide anything before. It has a new version, also where the values are
  texts, so regrade an approved baseline with such a check once before you compare.
- A screen that cannot read its data says so and keeps saying it. **Verification**,
  **Experiments**, **Reports**, **Review queues** and others switched between an error
  and "Loading", or showed 0, "none" or "Not set" for something nobody had read.
- **Review queues** has an **Open run** link and names the failed step beside the item.
  If you approve without an answer, the message stands at the field and the cursor
  goes there.
- Every page has its own title in the browser tab, with the name of the run, dataset or
  experiment that is open.
- On a phone, a run shows its whole name, its model, model calls and tokens. The
  trajectory leaves out a duration that does not fit instead of cutting it.
- Dates and times follow the language of your browser on every screen.
- A check has the same name in the results as in the case editor. Links to steps of the
  same tool say which one they open, such as **Open issue_refund (step 3)**.
- Lists of runs, checks and experiments in **Reports**, **Compare findings** and
  **Verification** show the time and the question, so that two with one name can be
  told apart. If there is nothing to choose, a link leads to where you can make it.
- **Compare models** shows only what it needs, and leads to the settings when a key is
  missing. A new tab in **Settings** starts at its top. The numbers on **Home** and
  **Cost & usage** stay whole beside the chat, the columns in **Search** no longer
  overlap, and an empty cost chart says how many calls have no price.
- **No problems found** now says when not everything was checked. **Create regression
  case** starts with the check for the problem that the review found, and **Create
  check** offers the dataset of the same agent.
- The OpenTelemetry variables on **Connect an agent** made Python send no traces when
  only the HTTP exporter was installed.
- Commands on **Connect an agent** and in messages name the folder of a source
  checkout. `bun x runphantom-dev` asked npm for that name in every other folder.
- **Review run** reports fewer problems that are none. When a refund times out and a
  later lookup shows one like it, the review says that this could not be decided. And
  "I've processed your refund for order 12" no longer counts as a claim that the order
  was cancelled. When **Ask a model** reports
  a problem, the model is asked once more, and only what it says both times is shown as
  a problem. The highest price covers both calls.
- A password in JSON that stands inside another text, or in the address of a database,
  is hidden before a run goes to a model judge. Code such as `api_key=key` is sent as
  it is, and checks on this computer still read everything.
- A click on a run further down the list in **Runs** and **Search** always opens it. The
  first click could jump back to the top of the list instead.
- A reply that arrives late no longer pulls you back to a page you have left. This
  could happen after loading sample runs, importing a trace, saving a view, regrading
  an experiment, starting a judge trial or a prompt run, and on slow machines most.
- A question to a recorded agent works when one of its messages holds only spaces or
  a line break. Anthropic refused the whole question.
- The cost filter in search follows the rule of the runs table. A step that reports
  two different amounts, or an amount in another currency, has no known cost and no
  longer matches.
- A comparison of cases that ran several times says when one side reported its cost
  and the other needed list prices.
- Lists where you choose a run now show what each run was asked. Runs of the same
  agent used to differ only by their ID. For a prompt run, the runs table and the
  search show the question of the case instead of the start of the prompt.
  ([#340](https://github.com/RunPhantom/Run-Phantom/pull/340))
- Runs of LangChain and LangGraph agents that are traced with OpenInference can be
  checked. The question and the reply are read from the model calls. Before, the
  whole state of the graph stood in for both and was often shown as redacted. If
  the graph changes or replaces what the model wrote, checks of the reply stay
  open. A case that was saved with the state as its input needs the question instead.
  ([#324](https://github.com/RunPhantom/Run-Phantom/pull/324))
- A case made from a run that does not show its question now asks for the input.
  It used to be saved without one, could never be checked and blocked the release.
  ([#324](https://github.com/RunPhantom/Run-Phantom/pull/324))
- Run Phantom can be updated while it runs. The installer no longer stops with
  "text file is busy" or changes the pages of the running service, and says when a
  restart is needed.
  ([#324](https://github.com/RunPhantom/Run-Phantom/pull/324))
- A shared project shows a run that finished although a tool failed as completed
  with errors, as the local app does, and no longer as failed.
  ([#324](https://github.com/RunPhantom/Run-Phantom/pull/324))
- `eval run` and `eval exec` refuse a baseline that an older version graded before
  your agent runs. With a report file, the log also names the cases that failed.
  ([#324](https://github.com/RunPhantom/Run-Phantom/pull/324))
- Repeated errors of LangChain agents are counted together. The lines of code in
  the traceback behind the error are no longer compared.
  ([#324](https://github.com/RunPhantom/Run-Phantom/pull/324))
- **Create regression case** suggests checks that an agent cannot pass by doing
  nothing. A check on a tool that failed or ran too often now comes with one that
  the tool is called, and works. Suggestions also no longer fail a run that makes
  one correct call for each of two orders.
  ([#317](https://github.com/RunPhantom/Run-Phantom/pull/317))
- Correct runs of common tracing libraries were graded or shown wrongly. The reply
  of an AI SDK agent no longer starts with words from before a tool call. Checks
  read what LangGraph and Traceloop tools got and returned. A model call that two
  libraries record counts once in tokens, cost and steps. Streamed Anthropic
  replies and handoffs of the OpenAI Agents SDK no longer leave checks undecided.
  ([#317](https://github.com/RunPhantom/Run-Phantom/pull/317))
- **Response does not contain some text** reads everything that the agent wrote to
  its user, also before a tool call, and names the step that holds the text. It
  cannot decide when a part of these messages was not recorded. Results of this
  check from earlier versions have to be graded again before you compare them. A
  model judge that gives a score now sees these messages too.
  ([#321](https://github.com/RunPhantom/Run-Phantom/pull/321))
- Two starts of Run Phantom at the same moment no longer both fail because each
  took the other for a running daemon.
  ([#321](https://github.com/RunPhantom/Run-Phantom/pull/321))
- Private keys, passwords in JSON or `NAME=value` form and database logins are
  removed from text for team storage, search results and summaries by a model.
  Keys of more providers are recognized everywhere.
  ([#317](https://github.com/RunPhantom/Run-Phantom/pull/317))
- The MCP tool `eval_dataset` keeps the cases that come with a new dataset. It
  answered with success and saved an empty one.
  ([#317](https://github.com/RunPhantom/Run-Phantom/pull/317))
- `runphantom eval prove` says why a new run failed, and the fix brief names the
  first call past a limit.
  ([#317](https://github.com/RunPhantom/Run-Phantom/pull/317))
- **Add regressions and live check failures** in a review queue lists every recent
  failure, also when the newest runs passed. The review keys keep working after a
  saved rating, and an error of a model judge says whether the connection or the
  answer was the problem.
  ([#317](https://github.com/RunPhantom/Run-Phantom/pull/317))
- An evidence upload to a shared project is refused for good when the member lost
  the right to import meanwhile. It could be saved after the refusal, and two
  such uploads blocked every other one until a restart.
- A run that crashed counts as a failed run. **Home** could say that no run failed
  while a crashed run was there, and `runphantom runs --failed` and `last-failed`
  did not find it. A long list of failed steps now always ends with the last one.
- A step that was sent without its end is open. It was shown as a success, and a
  run whose agent never recorded its end as complete.
- A step without a recorded end has no duration, whatever its status. The run page,
  `runphantom runs show`, search, statistics, comparisons, exports and the MCP tools
  could show, sort or add up 0 ms or a negative time for it. The same holds for a
  run while its outermost step has no end.
- **Home** and **Repeated errors** count errors together that differ only in how long
  something took, such as "timed out after 31 s" and "timed out after 32 s". A mark
  as fixed on such an error has to be set once more. **Home** shows the message of the
  newest run as it was recorded. It showed a text with "[number]" and "…" in it, so two
  different errors could look the same.
- When an exporter sends a step at its start and again at its end, and the first copy
  arrives last, the run stays finished.
- **Cost & usage** adds up a month with up to 50,000 steps. It refused more than
  10,000, which a month of daily use can pass.
- The release report says **Unknown** for must-pass cases when a case has no run.
  It said that all of them passed, although the gate was blocked.
- Starting Run Phantom with another `RUNPHANTOM_DB_PATH` while it runs is refused.
  It used the database that was already open, without a word.
- `runphantom reset` asks before it stops anything. Without an answer, it and
  `runphantom uninstall` say that nothing was deleted and end with exit code 1.
- A run that never recorded its end, for example because the agent crashed, now
  shows the tokens and the cost of its model calls in **Runs**, on **Home** and in
  **Cost & usage**. They were called unknown, although every call had recorded them.
- The TypeScript and Python code under **Connect an agent** works with
  `runphantom eval exec`. Its traces could not be matched to a test case before.
- Search results show what each run was asked, and the command palette finds runs by
  it. Fast typing in Search no longer loses letters. Enter moves from the search
  field to the results.
- A new case is named after its first check until you name it, and a new text check
  starts in the field for the text.
- On a phone, the button that edits a message no longer covers the message.
- A pattern search of a run finds every match. `\berror\b` or
  `first|something_longer` could answer "no matches" although there were some. A
  slow pattern no longer stops the daemon: it ends after five seconds, and the
  answer suggests a simpler one.
  ([#308](https://github.com/RunPhantom/Run-Phantom/pull/308))
- The Overview shows the reply of a run whose agent span alone records it.
  ([#309](https://github.com/RunPhantom/Run-Phantom/pull/309))
- **Run and compare** is one step away after a fix is proved and after a failed
  run is saved as a case.
  ([#296](https://github.com/RunPhantom/Run-Phantom/pull/296))
- Checks read the reply that an agent or a graph states, not a title that another
  model call wrote after it. "Contains" and "does not contain" also search the
  texts inside a JSON reply.
  ([#305](https://github.com/RunPhantom/Run-Phantom/pull/305))
- The JSON, Markdown and JUnit reports say when the trace of a graded run has
  changed since.
  ([#300](https://github.com/RunPhantom/Run-Phantom/pull/300))
- Run Phantom starts with a database that is part of a container image, and says
  at once when another program keeps the database locked.
  ([#295](https://github.com/RunPhantom/Run-Phantom/pull/295))
- A conversation played by a model no longer passes when the player gave up. When
  the player says that the goal is reached, the result quotes the words of the
  agent that show it.
  ([#251](https://github.com/RunPhantom/Run-Phantom/pull/251))
- **A fix can be proved with your own command.** `runphantom eval prove … -- bun agent.ts`
  runs a failed case again without a replay setup, with the consent and cost
  rules of `runphantom eval exec`. "Check my fix" and the fix brief name that
  command when Run Phantom cannot start the agent itself.
- **Evaluation results say only what was checked.** A result from before a
  dataset changed no longer shows as a passing gate: the overview, Compare, the
  report and the command say that it is out of date. An empty reply that was
  never recorded no longer passes a check, a stopped batch no longer reads as
  finished, and a human rating is no longer preset to Pass. Experiments graded
  before this keep their results until you regrade them.
  ([#244](https://github.com/RunPhantom/Run-Phantom/pull/244))
- A run that broke off no longer passes a check. If the run crashed, its last
  model call failed or its reply was cut off, a check for something that must
  not happen used to pass, also in "Check my fix" and `eval exec`. These runs
  can now only fail or stay "Could not check", and the reason says why.
- One tool call that two tracing libraries recorded no longer counts as two.
  "At most one refund" failed and the review reported a repeated refund,
  although there was one call, and a check that expects two calls passed. Every
  check that counts calls now decides only when both readings agree.
- Text checks compare text the way it looks, so a forbidden word is found when
  its accents are stored differently or a special space or an invisible character
  sits inside it. More redaction markers are read as hidden text.
- The run review no longer reports a retry when only the step around a model
  call failed, and it says what it does not compare. An experiment says when
  the trace of a graded run has changed since.
- Searching for "error" or "failed" now finds failed runs and ranks them first.
  ([#170](https://github.com/RunPhantom/Run-Phantom/pull/170))
- Runs are marked interrupted only after ten minutes of silence and real
  evidence, not earlier.
  ([#169](https://github.com/RunPhantom/Run-Phantom/pull/169))
- Guard and token-usage panels appear only when there is evidence to show, and
  run evidence links point to pages that work.
  ([#170](https://github.com/RunPhantom/Run-Phantom/pull/170))
- The overview and run list no longer show most costs as unknown; calls routed
  through Bedrock, Azure or an unidentified provider stay unpriced instead of
  being priced at first-party rates.
  ([#174](https://github.com/RunPhantom/Run-Phantom/pull/174))
- Cancelled or broken model streams record unknown token counts with a
  warning instead of a placeholder count.
  ([#172](https://github.com/RunPhantom/Run-Phantom/pull/172))
- The cost breakdown no longer opens on top of the button that opens it, and
  the Saved filter is labelled by run name.
  ([#181](https://github.com/RunPhantom/Run-Phantom/pull/181))
- Search keeps every result when its run facts cannot be loaded, and shows `—`
  with a notice instead.
  ([#182](https://github.com/RunPhantom/Run-Phantom/pull/182))
- Experiments are compared only with earlier experiments that used the same
  evaluator and snapshot versions, and older pass rates are labelled.
  ([#183](https://github.com/RunPhantom/Run-Phantom/pull/183))
- OpenAI model graders leave room for reasoning tokens, so they no longer run
  out of output before answering.
  ([#183](https://github.com/RunPhantom/Run-Phantom/pull/183))
- Closing the New dataset, New experiment or New review queue dialog returns
  focus to the button that opened it.
  ([#183](https://github.com/RunPhantom/Run-Phantom/pull/183))
- The provider connection check tests the key the app actually uses, and
  repeated checks within 15 seconds reuse the last answer instead of calling
  the provider again.
  ([#184](https://github.com/RunPhantom/Run-Phantom/pull/184))
- Deleting runs no longer reports a stale count or loses keyboard focus.
  ([#184](https://github.com/RunPhantom/Run-Phantom/pull/184))
- Provider names that start with a vowel read "an OpenAI key", not "a OpenAI
  key". ([#185](https://github.com/RunPhantom/Run-Phantom/pull/185))
- Runs, Search, Home and the Playground now derive a run's status the same
  way, and Home's buckets start on local hour and day boundaries, including on
  days with a skipped midnight or a half-hour clock change.
  ([#188](https://github.com/RunPhantom/Run-Phantom/pull/188))
- The Conversation tab follows the same causal order as the Overview, so a
  failed run ends on its failure; nested sub-agents appear as cards that agree
  with the sub-agent view; and a zoomed Span Tree no longer draws later steps
  at its edge. ([#189](https://github.com/RunPhantom/Run-Phantom/pull/189))
- Open in Playground replays Gemini function calls with the signature Gemini
  requires, unwraps AI SDK v5 tool output, and says when it swaps the captured
  model, including "-latest" ids. The command palette finds runs by any of
  their names, in any word order.
  ([#190](https://github.com/RunPhantom/Run-Phantom/pull/190))
- Pages no longer download the full run list on every visit or while runs
  stream in. The runs table sizes its columns to their content, and the span
  drawer keeps the time track visible at laptop widths.
  ([#191](https://github.com/RunPhantom/Run-Phantom/pull/191))
- A tool counts as unused only with proof. A capture without a model call, or
  with a masked reply, leaves the check open instead of passing it.
  ([#234](https://github.com/RunPhantom/Run-Phantom/pull/234),
  [#238](https://github.com/RunPhantom/Run-Phantom/pull/238),
  [#241](https://github.com/RunPhantom/Run-Phantom/pull/241))
- Captured text no longer loads remote images.
  ([#220](https://github.com/RunPhantom/Run-Phantom/pull/220))
- The trace database can be read only by its owner on macOS and Linux.
  ([#221](https://github.com/RunPhantom/Run-Phantom/pull/221))
- The Runs page, its filters and live capture stay fast with long histories, and
  large captured texts no longer hold up the daemon.
  ([#227](https://github.com/RunPhantom/Run-Phantom/pull/227),
  [#235](https://github.com/RunPhantom/Run-Phantom/pull/235),
  [#236](https://github.com/RunPhantom/Run-Phantom/pull/236))
- Model calls with long prompts show their tokens and cost again, and a failed
  model call shows the reason that the provider gave.
  ([#228](https://github.com/RunPhantom/Run-Phantom/pull/228))
- A failed refresh keeps the loaded run on the screen.
  ([#240](https://github.com/RunPhantom/Run-Phantom/pull/240))
- A refused start and an invalid port are explained in one line, and a busy
  default port no longer separates the page from the daemon.
  ([#226](https://github.com/RunPhantom/Run-Phantom/pull/226),
  [#239](https://github.com/RunPhantom/Run-Phantom/pull/239))
- Saved runs report a failed change and keep what was stored.
  ([#237](https://github.com/RunPhantom/Run-Phantom/pull/237))

### Internal

- An end-to-end Cost & usage test now expects the app's sub-cent formatting.
  ([#173](https://github.com/RunPhantom/Run-Phantom/pull/173))
- Agent-name, Home drill-down and Playground model-substitution tests were
  tightened, and the native Git fixture now reports why it was not ready and
  always cleans up its child processes.
  ([#181](https://github.com/RunPhantom/Run-Phantom/pull/181))
