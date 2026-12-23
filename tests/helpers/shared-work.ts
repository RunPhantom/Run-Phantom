import { availableParallelism, constants, setPriority } from "node:os";

/**
 * These processes use every core. Tests that run beside them and wait for something come first. The priority is set before
 * the start, because later it would only cover the main thread, and not the ones that compile.
 */
const gently = process.platform === "win32" ? [] : ["nice", "-n", "19"];

/**
 * Splits long, independent work of one test over a process for each core. A test file runs on one core only.
 *
 * `fixture` is a file that calls `answerShares`. Every process gets the same questions and answers for its own share.
 */
export function startShares<Question, Answer>(fixture: string): { ask: (question: Question) => Promise<Answer[]>; stop: () => Promise<void> } {
  const parts = Math.min(availableParallelism(), 4);
  const children = Array.from({ length: parts }, (_, part) => {
    let settle: { resolve: (answer: Answer) => void; reject: (error: Error) => void } | undefined, ended: Error | undefined;
    const child = Bun.spawn([...gently, process.execPath, "--no-env-file", fixture, String(part), String(parts)], { stdin: "ignore", stdout: "inherit", stderr: "inherit", ipc: (answer: Answer) => { settle?.resolve(answer); } });
    void child.exited.then(status => { ended = new Error(`Process ${part + 1} of ${parts} ended with status ${status}. Its error is above.`); settle?.reject(ended); });
    return { child, ask: (question: Question) => new Promise<Answer>((resolve, reject) => { if (ended) { reject(ended); return; } settle = { resolve, reject }; child.send(question); }) };
  });
  return {
    ask: question => Promise.all(children.map(({ ask }) => ask(question))),
    async stop() { for (const { child } of children) child.kill(); await Promise.all(children.map(({ child }) => child.exited)); },
  };
}

/** Keeps the items of one share. Neighbours stay together, in blocks. Every process lists all items, so together they take each of them once. */
export class Share {
  listed = 0;
  taken = 0;
  constructor(private readonly part: number, private readonly parts: number, private readonly block: number) {}
  *of<T>(items: Iterable<T>): Generator<T> {
    for (const item of items) if (Math.floor(this.listed++ / this.block) % this.parts === this.part) { this.taken++; yield item; }
  }
}
/** Throws unless the shares listed the same items and took each of them once. Returns how many there were. */
export function wholeWork(shares: ReadonlyArray<Pick<Share, "listed" | "taken">>): number {
  const [{ listed }] = shares, taken = shares.reduce((sum, share) => sum + share.taken, 0);
  if (shares.some(share => share.listed !== listed) || taken !== listed) throw new Error(`Not every item was checked once: ${JSON.stringify(shares.map(({ listed, taken }) => ({ listed, taken })))}`);
  return listed;
}

/** The other side of `startShares`: answers in the process that runs the fixture itself, and does nothing where it is imported. */
export function answerShares<Question, Answer>(isMain: boolean, answer: (question: Question, share: (block: number) => Share) => Answer): void {
  if (!isMain) return;
  const [part, parts] = process.argv.slice(2).map(Number);
  // See `gently`. On Windows a priority covers the whole process, also after its start.
  if (process.platform === "win32") setPriority(constants.priority.PRIORITY_LOW);
  process.on("message", question => { process.send!(answer(question as Question, block => new Share(part, parts, block))); });
  // The test has gone, whatever the reason.
  process.on("disconnect", () => process.exit());
}
