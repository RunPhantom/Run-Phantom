import { describe, expect, test } from "bun:test";
import { redactUrl, scrubKnownSecrets } from "../src/verification/redaction";
import { captureOtlpEvidence } from "../src/spans/otlp-evidence";

// Joined here so that no credential-shaped literal is published.
const AWS_PREFIX = ["AK", "IA"].join("");

// Quadratic scanning needs minutes for these inputs, and linear scanning needs milliseconds.
const LIMIT_MS = 2_000;
const elapsed = (work: () => unknown): number => {
  const startedAt = performance.now();
  work();
  return performance.now() - startedAt;
};

describe("redaction time grows in step with captured text", () => {
  test.each([
    ["one run", "eyJa".repeat(500_000)],
    ["a run with a second segment", `${"eyJa".repeat(250_000)}.${"eyJa".repeat(250_000)}`],
    ["segments that are too short", "eyJa.".repeat(400_000)],
    ["keys that overlap a token", `${`${AWS_PREFIX}eyJ0eyJ1eyJ23456`.repeat(100_000)}.aaaa.aaaa`],
  ])("token-like text: %s", (_name, text) => {
    expect(elapsed(() => scrubKnownSecrets(text))).toBeLessThan(LIMIT_MS);
  });

  test("a URL with many distinct sensitive parameters", () => {
    const query = Array.from({ length: 100_000 }, (_, index) => `token-${index}=secret`).join("&");
    let redacted = "";
    expect(elapsed(() => { redacted = redactUrl(`https://example.test/?${query}`); })).toBeLessThan(LIMIT_MS);
    expect(redacted).not.toContain("secret");
  });

  test("a captured span attribute", () => {
    const span = { attributes: [{ key: "note", value: { stringValue: "eyJa".repeat(250_000) } }] };
    expect(elapsed(() => captureOtlpEvidence(span, {}, {}))).toBeLessThan(LIMIT_MS);
  });
});

describe("known secrets are still redacted", () => {
  const jwt = "eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl";
  test.each([
    ["a token in prose", `a ${jwt} b`, "a [REDACTED] b"],
    ["a token after an incomplete one", `eyJabcd.short ${jwt}`, "eyJabcd.short [REDACTED]"],
    ["a token that starts inside a run", `prefix-eyJ-${jwt}.tail`, "prefix-[REDACTED].tail"],
    ["two tokens", `${jwt} ${jwt}`, "[REDACTED] [REDACTED]"],
    ["a key directly before a token", `${AWS_PREFIX}0123456789ABCDEF${jwt}`, "[REDACTED][REDACTED]"],
    ["a key that contains a token prefix", `${AWS_PREFIX}EYJ0123456789ABC eyJab`, "[REDACTED] eyJab"],
    ["a segment one character short", "eyJabcd.abc.abcd", "eyJabcd.abc.abcd"],
  ])("%s", (_name, text, expected) => {
    expect(scrubKnownSecrets(text)).toBe(expected);
  });

  test("a repeated sensitive parameter collapses to its first position", () => {
    expect(redactUrl("https://example.test/?token=1&page=2&token=3&page=4&TOKEN=5"))
      .toBe("https://example.test/?token=%5BREDACTED%5D&page=2&page=4&TOKEN=%5BREDACTED%5D");
  });
});
