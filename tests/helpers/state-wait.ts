/**
 * How long a test may poll for a state it expects to reach. The poll ends as soon as the state holds, so this only
 * decides when a missing state is reported. Hosted Windows runners pause disk writes for seconds: one such wait expired
 * after 1.5 s in Windows run 50964596355. Do not use it where the elapsed time itself is under test.
 */
export function stateWaitMs(milliseconds: number): number {
  return process.platform === "win32" ? Math.max(milliseconds, 15_000) : milliseconds;
}

/**
 * How long a test may wait for a child process that opens its own database. Such a child flushes the disk about 20 times
 * and prints nothing until it is ready. In Windows runs 51011171910 and 51034991543 single flushes stalled for about
 * 2.5 s, in bursts of up to 42 s, while tests that only compute kept their normal speed. Windows therefore gets one such
 * burst on top of the usual limit; a child that really hangs still fails.
 */
export function childWaitMs(milliseconds: number): number {
  return process.platform === "win32" ? milliseconds + 60_000 : milliseconds;
}

/** The limit for a test around such a wait that sets none of its own. Other systems keep the runner's default. */
export const CHILD_TEST_MS = process.platform === "win32" ? childWaitMs(20_000) : undefined;
