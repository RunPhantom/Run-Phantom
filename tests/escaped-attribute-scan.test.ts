import { describe, expect, test } from "bun:test";
import { withholdAgentDefinitionCapture } from "../src/agent-definitions";
import { mayEscapeKeyCharacter } from "../src/json-keys";
import { publicCaptureMetadata } from "../src/spans/adapters/capture-visibility";

const unicode = (character: string) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;

describe("escaped text in captured attributes", () => {
  test.each([..."abcdefghijklmnopqrstuvwxyz._\\"])("an escaped %s may spell part of a protected key", character => {
    expect(mayEscapeKeyCharacter(`x${unicode(character)}y`)).toBe(true);
    expect(mayEscapeKeyCharacter(`x${unicode(character).toUpperCase().replace("\\U", "\\u")}y`)).toBe(true);
  });

  test.each(["\u001b", "\u0000", "é", "A", "0", " ", "`", "{"])("an escaped %j cannot", character => {
    expect(mayEscapeKeyCharacter(`x${unicode(character)}y`)).toBe(false);
  });

  test("one terminal colour does not make a large attribute slow to read", () => {
    const attributes = JSON.stringify({ "tool.output": `\u001b[31mfailed\u001b[0m ${"plain text ".repeat(800_000)}` });
    const row = { attributes };
    const startedAt = performance.now();
    expect(withholdAgentDefinitionCapture(row).attributes).toBe(attributes);
    expect(publicCaptureMetadata(row).attributes).toBe(attributes);
    // Decoding every character takes well over a second.
    expect(performance.now() - startedAt).toBeLessThan(500);
  });

  test("a filter key hidden behind escapes beside a terminal colour is still redacted", () => {
    const attributes = `{"note":"\\u001b[31m","db${unicode(".")}filter":"{\\"password\\":\\"private-value\\"}"}`;
    expect(publicCaptureMetadata({ attributes }).attributes).not.toContain("private-value");
  });
});
