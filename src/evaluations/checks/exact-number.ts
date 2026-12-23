/** `units` divided by ten to the power of `scale`: the decimal a number is written as, without binary rounding. */
export interface ExactNumber { units: bigint; scale: number }

/** Exponents of finite numbers stay between -324 and 308, so the powers below are bounded. */
const align = ({ units, scale }: ExactNumber, to: number): bigint => units * 10n ** BigInt(to - scale);

export function exactNumber(value: number): ExactNumber {
  if (!Number.isFinite(value)) throw new RangeError("Only finite numbers can be compared");
  const [digits, exponent = "0"] = String(value).split("e");
  const [whole, fraction = ""] = digits.split(".");
  return { units: BigInt(whole + fraction), scale: fraction.length - Number(exponent) };
}
export function sumExact(values: readonly ExactNumber[]): ExactNumber {
  const scale = Math.max(0, ...values.map(value => value.scale));
  return { units: values.reduce((total, value) => total + align(value, scale), 0n), scale };
}
export function compareExact(a: ExactNumber, b: ExactNumber): -1 | 0 | 1 {
  const scale = Math.max(a.scale, b.scale), left = align(a, scale), right = align(b, scale);
  return left < right ? -1 : left > right ? 1 : 0;
}
/** Rounds once, to the nearest number. Use it to show a value, never to decide. */
export function toNumber({ units, scale }: ExactNumber): number { return Number(`${units}e${-scale}`); }
