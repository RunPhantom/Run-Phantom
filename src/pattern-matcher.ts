import { fileURLToPath } from "node:url";
import { evidenceWorkerLaunchEnv } from "./evaluations/evidence-worker-environment";
import { IS_PACKAGED_RUNTIME } from "./version";

export const PATTERN_MATCHER_ENTRY = "__runphantom_pattern_matcher_v1";
const TIMEOUT_MS = 5_000;
const MAX_ACTIVE = 2;
/** Each one holds the texts of its run. */
const MAX_WAITING = 16;

interface PatternWork {
  source: string;
  flags: string;
  texts: string[];
  /** Matches taken from one text. */
  perText: number;
  /** Matches taken from all texts together. */
  total: number;
}
/** Index of the text, then where the match starts and ends in it. */
export type PatternMatch = [text: number, start: number, end: number];

export class PatternError extends Error {
  constructor(message: string, readonly status: 400 | 500 | 503 | 504) { super(message); }
}

let active = 0;
const waiting: Array<() => void> = [];
const children = new Set<Bun.Subprocess>();
// They would go on without the daemon otherwise. A daemon that is killed itself cannot do this.
process.on("exit", () => { for (const child of children) child.kill("SIGKILL"); });

/**
 * Matches a caller's regular expression in a child process with a time limit.
 *
 * JavaScript cannot interrupt a regular expression, and `Worker.terminate()` leaves it running, so one that
 * backtracks would hold the daemon's only thread, or a core, for as long as it takes. A process can be killed.
 */
export async function matchPattern(work: PatternWork, timeoutMs = TIMEOUT_MS): Promise<PatternMatch[]> {
  try { new RegExp(work.source, work.flags); }
  catch (error) { throw new PatternError(`invalid regex: ${(error as Error).message}`, 400); }
  if (!work.texts.length) return [];
  if (waiting.length >= MAX_WAITING) throw new PatternError("too many pattern searches are waiting. Try again shortly", 503);
  if (active < MAX_ACTIVE) active++;
  else await new Promise<void>(resolve => waiting.push(resolve));
  try { return await run(work, timeoutMs); }
  finally {
    const next = waiting.shift();
    if (next) next(); else active--;
  }
}

async function run(work: PatternWork, timeoutMs: number): Promise<PatternMatch[]> {
  const command = IS_PACKAGED_RUNTIME ? [process.execPath, PATTERN_MATCHER_ENTRY]
    : [process.execPath, "--no-env-file", "--no-install", fileURLToPath(import.meta.url), PATTERN_MATCHER_ENTRY];
  let child: Bun.Subprocess<Blob, "pipe", "ignore">;
  try { child = Bun.spawn(command, { env: evidenceWorkerLaunchEnv(), stdin: new Blob([JSON.stringify(work)]), stdout: "pipe", stderr: "ignore", windowsHide: true }); }
  catch { throw new PatternError("the pattern could not be matched", 500); }
  let expired = false;
  children.add(child);
  const timer = setTimeout(() => { expired = true; child.kill("SIGKILL"); }, timeoutMs);
  try {
    const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    if (expired) throw new PatternError(`the pattern took longer than ${timeoutMs / 1000} seconds. Use a simpler pattern, or search for plain text`, 504);
    if (exitCode !== 0) throw new PatternError("the pattern could not be matched", 500);
    return JSON.parse(output) as PatternMatch[];
  } finally { clearTimeout(timer); children.delete(child); }
}

export function findMatches({ source, flags, texts, perText, total }: PatternWork): PatternMatch[] {
  const matches: PatternMatch[] = [];
  for (const [index, text] of texts.entries()) {
    const pattern = new RegExp(source, flags);
    for (let found = 0, match: RegExpExecArray | null; found < perText && (match = pattern.exec(text)); found++) {
      matches.push([index, match.index, match.index + match[0].length]);
      if (matches.length >= total) return matches;
      // A match without length, as of ^ or \b, would be found again at the same place.
      if (match[0].length === 0) pattern.lastIndex++;
    }
  }
  return matches;
}

export async function runPatternMatcher(): Promise<void> {
  await Bun.write(Bun.stdout, JSON.stringify(findMatches(await Bun.stdin.json() as PatternWork)));
}

if (import.meta.main && !IS_PACKAGED_RUNTIME && process.argv[2] === PATTERN_MATCHER_ENTRY) await runPatternMatcher();
