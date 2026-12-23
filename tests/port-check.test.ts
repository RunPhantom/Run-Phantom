import { expect, test } from "bun:test";
import { parsePortSetting } from "../src/port-check";

test("a port setting is unset, exact or refused", () => {
  for (const value of [undefined, "", "  "]) expect(parsePortSetting("PORT", value)).toBeUndefined();
  // Windows `set PORT=28012 && ...` keeps the space before the operator.
  for (const value of ["28012", "28012 "]) expect(parsePortSetting("PORT", value)).toBe(28012);
  for (const value of ["abc", "0", "028012", "28012x", "28012.5", "1e3", "-1", "65536"]) {
    expect(() => parsePortSetting("PORT", value)).toThrow(`PORT must be a whole number from 1 to 65535, but it is "${value}".`);
  }
});
