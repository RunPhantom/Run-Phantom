# Runs in the terminal

`runphantom runs` reads captured runs without opening the app. It only reads, and it never starts the daemon.

```bash
runphantom runs                                # the newest 20 runs
runphantom runs --failed --since 12h           # what went wrong today
runphantom runs --search "order A9"            # text in prompts, replies, tool results and errors
runphantom runs show last-failed               # the steps of a run and why it failed
runphantom runs show 4bf92f35 --step 00f067aa  # the input and output of one step
runphantom runs review last                    # known problems in a run, and what could not be checked
runphantom runs compare 4bf92f35 last          # what differs between two runs
```

A run is named by its id, the start of its id, `last` or `last-failed`.

- **Status.** `ok, step failed` is a run that finished although a step inside it failed. `--failed` lists these runs too, and also `interrupted` runs, which never recorded their end, for example because the agent crashed.
- **Failed step.** `show` names the innermost failed steps. An agent usually fails because of a step inside it.
- **Cost.** `~` marks an estimate from list prices. `+` means at least this much, because some model calls did not report it. A dash means that nothing is known. It does not mean zero.
- **Compare.** Steps that differ only in how long they took are listed separately. Long values are shown from shortly before the first difference. Steps that cannot be paired with certainty are listed as such.

`--json` prints the same data for scripts and coding agents. The exit code is 0 when the command worked, 1 when a run was not found or the daemon does not answer, and 64 for wrong usage. A failed run does not change the exit code.

Control codes in captured text are removed before it is printed, so a trace cannot change your terminal.
