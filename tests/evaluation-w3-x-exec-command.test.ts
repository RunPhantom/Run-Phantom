import { playScenarios } from "./helpers/scenarios";

// The scenarios of one file run side by side. They are in three files because a small machine cannot start them all at once.
playScenarios("command-control", {
  consent: "nothing starts without consent, and no shell reads the arguments or the input",
  asked: "a person is asked first, and only a clear yes starts the command",
  broken: "a command that ends well although its model call failed or was cut off does not pass",
  failing: "a command that fails or hangs for one case is named and blocks",
  stopped: "stopping leaves no process and nothing that looks finished",
  interrupted: "stopping also works during the checks and for a command that ignores it",
  background: "background work ends before the next run and does not count as time of the command",
  environment: "the command gets the environment of the shell, and requests to this machine take no proxy",
  logged: "the output of the command itself is no change of the code",
  unreadable: "code that cannot be read again proves nothing, and what is not covered is said",
}, { windows: true });
