import { createInterface } from "readline/promises";

/** Null when the input ends without an answer. A question alone would then let the process end as if it had succeeded. */
export async function askLine(question: string): Promise<string | null> {
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await Promise.race([prompt.question(question), new Promise<null>(resolve => prompt.once("close", () => resolve(null)))]);
  } finally {
    prompt.close();
  }
}
