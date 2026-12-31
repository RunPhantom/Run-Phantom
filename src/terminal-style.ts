/** `isTTY` is that of the very stream the text goes to, because one of the two can be a file while the other is a terminal. */
export function style(code: number, text: string, isTTY: boolean | undefined, env: NodeJS.ProcessEnv = process.env): string {
  return isTTY && !env.NO_COLOR ? `\x1b[${code}m${text}\x1b[0m` : text;
}

const VERDICTS = { passed: 32, "Passed.": 32, FAILED: 31, "Blocked.": 31, unknown: 33, "not run": 33, "No decision.": 33 };
export const verdict = (word: keyof typeof VERDICTS, isTTY: boolean | undefined, env?: NodeJS.ProcessEnv): string => style(VERDICTS[word], word, isTTY, env);
