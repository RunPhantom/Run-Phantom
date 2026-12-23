import { createHash, randomBytes } from "node:crypto";

const CHECK = 12;
const checkOf = (digits: string) => createHash("sha256").update(`runphantom call ${digits}`).digest("hex").slice(0, CHECK);

/**
 * The ID that an agent receives for one call. It looks like a random UUID, but its last part follows from the rest, so
 * that a step which names another call is recognised without a list, also after everything about that call was deleted.
 */
export function newCallId(): string {
  const hex = randomBytes(10).toString("hex");
  const digits = `${hex.slice(0, 12)}4${hex.slice(13, 16)}8${hex.slice(17, 20)}`;
  return `${digits.slice(0, 8)}-${digits.slice(8, 12)}-${digits.slice(12, 16)}-${digits.slice(16, 20)}-${checkOf(digits)}`;
}
export function isCallId(id: string): boolean {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) return false;
  const digits = id.replaceAll("-", "");
  return digits.slice(-CHECK) === checkOf(digits.slice(0, -CHECK));
}
