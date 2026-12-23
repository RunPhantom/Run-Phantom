import { playScenarios } from "./helpers/scenarios";

// The scenarios of one file run side by side, and mostly wait for traces. They are in two files because a small machine cannot start them all at once.
playScenarios("command-control", {
  consent: "nothing starts without consent, and no shell reads the arguments or the input",
  asked: "a person is asked first, and only a clear yes starts the command",
  failing: "a command that fails or hangs for one case is named and blocks",
  stopped: "stopping leaves no process and nothing that looks finished",
  interrupted: "stopping also works during the checks and for a command that ignores it",
  background: "background work ends before the next run and does not count as time of the command",
  environment: "the command gets the environment of the shell, and requests to this machine take no proxy",
  logged: "the output of the command itself is no change of the code",
  unreadable: "code that cannot be read again proves nothing, and what is not covered is said",
  missing: "a case without a trace is never a pass, although the command ended without an error",
  unnamed: "an agent may name its own runs, and a trace that nobody can assign is explained",
  mixed: "a trace that two cases share counts for neither",
  earlier: "a trace of an earlier run, of another input or in two parts never counts for this run",
  late: "a trace that arrives after the command ended is waited for",
  patient: "a wait that somebody asked for is used in full, so a later step still counts",
  after: "a step that arrives after the grading leaves no decision",
  resent: "a step that is sent again with another answer takes the result back",
  kept: "the dataset stays while a command runs, and no claim on a trace is forgotten",
  cleared: "a cleared workspace ends the command without a result",
}, { windows: true });
