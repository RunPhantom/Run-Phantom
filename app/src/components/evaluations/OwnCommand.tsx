import { CodeBlock } from "../connect/CodeBlock";

const GUIDE = "https://github.com/RunPhantom/Run-Phantom/blob/main/docs/run-your-own-command.md";

/** The way to run these cases that needs no registered agent. The page only shows the command, because it belongs in the person's own terminal. */
export function OwnCommand({ fileName }: { fileName: string }) {
  return <section aria-label="Run with your own command" className="evaluation-file-line evaluation-own-command">
    <h3>Run with your own command</h3>
    <p className="evaluation-meta">Put your command after <code>--</code>. It starts once per case in your terminal, paid or free. You see the number of runs and agree before anything starts.</p>
    <CodeBlock inline code={`runphantom eval exec ${fileName} -- bun agent.ts`} label="Copy command" caption="Command to run these cases" />
    <a href={GUIDE} target="_blank" rel="noopener noreferrer">What your command receives and must send</a>
  </section>;
}
