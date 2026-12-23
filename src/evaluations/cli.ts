const HELP = `Usage: runphantom eval <command>

  prove    Run your agent again on one failed case and grade the new runs.

Run a command with --help for its options.`;

export async function runEvalCli(args: readonly string[], defaultUrl: string): Promise<number> {
  const [command, ...rest] = args;
  if (command === "prove") return (await import("./cli-prove")).proveFromTerminal(rest, defaultUrl);
  if (command === undefined || command === "--help" || command === "-h" || command === "help") { console.log(HELP); return command === undefined ? 2 : 0; }
  console.error(`Unknown command: ${command.replace(/[^\x20-\x7e]/g, "?").slice(0, 80)}\n\n${HELP}`);
  return 2;
}
