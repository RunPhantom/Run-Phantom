import { expect, test } from "bun:test";
import { verdict } from "../src/terminal-style";

test("a verdict has a colour on a terminal only, and none with NO_COLOR", () => {
  expect([verdict("passed", true, {}), verdict("FAILED", true, {}), verdict("No decision.", true, { NO_COLOR: "" })]).toEqual(["\x1b[32mpassed\x1b[0m", "\x1b[31mFAILED\x1b[0m", "\x1b[33mNo decision.\x1b[0m"]);
  expect([verdict("passed", false, {}), verdict("passed", undefined, {}), verdict("passed", true, { NO_COLOR: "1" })]).toEqual(["passed", "passed", "passed"]);
});
