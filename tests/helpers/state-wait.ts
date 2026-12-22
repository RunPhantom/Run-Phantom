/**
 * How long a test may poll for a state it expects to reach. The poll ends as soon as the state holds, so this only
 * decides when a missing state is reported. Hosted Windows runners pause disk writes for seconds: one such wait expired
 * after 1.5 s in Windows run 50964596355. Do not use it where the elapsed time itself is under test.
 */
export function stateWaitMs(milliseconds: number): number {
  return process.platform === "win32" ? Math.max(milliseconds, 15_000) : milliseconds;
}
