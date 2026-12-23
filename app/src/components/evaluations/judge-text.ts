export { listed, PROVIDER_NAMES, sentText } from "../../../../src/evaluations/judge-text";

/** Rounded up, so that a limit made from it always covers the calls. */
export const ceilUsd = (value: number): number => Math.ceil(value * 10_000 - 1e-9) / 10_000;
export const usd = (value: number): string => `$${value.toFixed(value > 0 && value < 1 ? 4 : 2)}`;
/** A name for a requirement in results and reports, from its first words. */
export function requirementId(text: string, taken: ReadonlySet<string>): string {
  const base = text.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").split("-").slice(0, 5).join("-").slice(0, 32) || "requirement";
  let id = base;
  for (let count = 2; taken.has(id); count++) id = `${base}-${count}`;
  return id;
}
