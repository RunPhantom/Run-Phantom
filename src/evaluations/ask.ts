import { readSync } from "node:fs";
import { createInterface } from "node:readline/promises";

/** One line of a console, read at once. Everything that is no line, such as Ctrl+C or a closed window, is an empty answer. */
export function readLine(descriptor: number): string {
  const chunk = Buffer.alloc(256), read: Buffer[] = [];
  try {
    for (let size = readSync(descriptor, chunk); size > 0; size = readSync(descriptor, chunk)) {
      read.push(Buffer.from(chunk.subarray(0, size)));
      // More than a line of an answer is no answer.
      if (chunk.subarray(0, size).includes(10) || read.length > 16) break;
    }
  } catch { return ""; }
  const text = Buffer.concat(read).toString("utf8"), end = text.indexOf("\n");
  return end < 0 ? "" : text.slice(0, end).trim();
}

/**
 * Asks a person in a terminal. The question goes to standard error, because standard output belongs to the report.
 *
 * On Windows this waits in one blocking read. There, readline leaves a second read of the console open, and Bun 1.4.0 can crash
 * after that one is cancelled, while the command goes on. Nothing else is at work during the question, and Ctrl+C ends the read.
 */
export async function askInTerminal(question: string, { signal, onInterrupt }: { signal: AbortSignal; onInterrupt?: () => void }): Promise<string> {
  if (process.platform === "win32") {
    process.stderr.write(question);
    // A Ctrl+C before the read starts does not end it, and nothing can notice it once the read blocks. So it gets a moment to arrive first.
    await new Promise(resolve => setTimeout(resolve, 100));
    if (signal.aborted) return "";
    const answer = readLine(0);
    // A Ctrl+C that came during the read is delivered now.
    await new Promise(resolve => setImmediate(resolve));
    return signal.aborted ? "" : answer;
  }
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  if (onInterrupt) prompt.once("SIGINT", onInterrupt);
  try { return await prompt.question(question, { signal }); } catch { return ""; } finally { prompt.close(); }
}
