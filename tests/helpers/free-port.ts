import { createServer } from "node:net";

/** Set by `side-by-side.ts`, with another number for each of its processes. */
export const PORT_BLOCK = "RUNPHANTOM_TEST_PORT_BLOCK";
/** Linux takes its own ports from 32768 on, so there is room for 69 blocks. */
const FIRST = 30_000, SIZE = 40;
let next = 0;

/** Opens and closes a port. 0 lets the system choose one. */
function probe(port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = createServer();
    socket.once("error", reject);
    socket.listen(port, "127.0.0.1", () => {
      const { port: opened } = socket.address() as { port: number };
      socket.close(error => { if (error) reject(error); else resolve(opened); });
    });
  });
}
/**
 * A port for a daemon that starts in a moment. Nothing holds it until then. The system takes its ports for outgoing connections
 * from the range from which it also chooses, so with several test files at once such a port was sometimes gone. A file that runs
 * beside others therefore has a block of its own, below that range.
 */
export async function freePort(): Promise<number> {
  const block = process.env[PORT_BLOCK];
  if (block === undefined) return probe(0);
  for (let tried = 0; tried < SIZE; tried++) {
    const port = FIRST + Number(block) * SIZE + next++ % SIZE;
    try { return await probe(port); } catch { /* Something else on this machine uses it. */ }
  }
  throw new Error(`No port of block ${block} is free`);
}
