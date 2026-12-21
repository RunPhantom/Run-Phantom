function decimal(value: number): { units: bigint; scale: number } {
  const [digits, exponent = "0"] = String(value).split("e");
  const [whole, fraction = ""] = digits.split(".");
  return { units: BigInt(whole + fraction), scale: fraction.length - Number(exponent) };
}

/**
 * Add finite numbers as the decimals they are recorded as. Binary addition makes
 * 0.017 - 0.015 exceed 0.002 and makes a total depend on the order of its parts.
 * The sum is exact and rounded once, to the nearest number, on return.
 */
export function decimalSum(values: readonly number[]): number {
  const parts = values.map(decimal);
  const scale = Math.max(0, ...parts.map(part => part.scale));
  const units = parts.reduce((total, part) => total + part.units * 10n ** BigInt(scale - part.scale), 0n);
  return Number(`${units}e-${scale}`);
}
