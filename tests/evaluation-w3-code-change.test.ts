import { describe, expect, test } from "bun:test";
import { CODE_VERSION_LIMITS, compareCode, NOT_RECORDED, parseCodeVersion, type CodeVersion } from "../src/evaluations/code-change";

const print = (letter: string) => letter.repeat(64);
const version = (files: Record<string, string>, changes: Partial<CodeVersion> = {}): CodeVersion =>
  ({ commit: "a".repeat(40), dirty: false, complete: true, files: Object.entries(files).map(([path, letter]) => ({ path, fingerprint: print(letter) })), ...changes });
const next = { commit: "b".repeat(40) };

describe("changed files", () => {
  test("lists prompts, then tool definitions, then the rest", () => {
    const before = version({ "src/agent.ts": "1", "src/tools/refund.ts": "1", "prompts/support.md": "1", "README.md": "1", "src/old.ts": "1" });
    const after = version({ "src/agent.ts": "2", "src/tools/refund.ts": "2", "prompts/support.md": "2", "README.md": "1", "src/a-new.ts": "3" }, next);
    const result = compareCode(before, after);
    expect(result).toMatchObject({ status: "changed", complete: true, sentence: "Candidate: 5 files changed since the baseline.", unclear: [] });
    expect(result.files).toEqual([
      { path: "prompts/support.md", change: "changed", kind: "prompt" }, { path: "src/tools/refund.ts", change: "changed", kind: "tool" },
      { path: "src/a-new.ts", change: "added", kind: "other" }, { path: "src/agent.ts", change: "changed", kind: "other" }, { path: "src/old.ts", change: "removed", kind: "other" },
    ]);
  });
  test("an uncommitted edit counts, on the same commit too, and committing it changes nothing", () => {
    const edited = version({ "agent.ts": "2" }, { dirty: true });
    expect(compareCode(version({ "agent.ts": "1" }), edited)).toMatchObject({ status: "changed", sentence: "Candidate: 1 file changed since the baseline." });
    expect(compareCode(edited, version({ "agent.ts": "2" }, next))).toMatchObject({ status: "same", sentence: "No files changed since the baseline." });
  });
  test("two dirty records on one commit are compared by content, not assumed equal", () => {
    expect(compareCode(version({ "agent.ts": "1" }, { dirty: true }), version({ "agent.ts": "2" }, { dirty: true }))).toMatchObject({ status: "changed" });
  });
  test("a kind recorded with the file wins over the guess from its name", () => {
    const file = (letter: string) => version({}, { files: [{ path: "src/text.ts", fingerprint: print(letter), kind: "prompt" }] });
    expect(compareCode(file("1"), file("2")).files).toEqual([{ path: "src/text.ts", change: "changed", kind: "prompt" }]);
  });
  test("names that only look alike are not prompts or tools", () => {
    const kinds = Object.fromEntries(compareCode(version({}), version(Object.fromEntries(["src/systemPrompt.ts", "AGENTS.md", "src/instructions.txt", "tools.json", "src/refundTool.py", "src/promptly.ts", "src/tooltip.tsx", "tests/prompts.test.ts", "src/stool.ts"].map(path => [path, "1"])))).files.map(({ path, kind }) => [path, kind]));
    expect(kinds).toEqual({ "src/systemPrompt.ts": "prompt", "AGENTS.md": "prompt", "src/instructions.txt": "prompt", "tools.json": "tool", "src/refundTool.py": "tool",
      "src/promptly.ts": "other", "src/tooltip.tsx": "other", "tests/prompts.test.ts": "other", "src/stool.ts": "other" });
  });
});

describe("missing records", () => {
  test("says the code version was not recorded, and for which side", () => {
    const known = version({});
    expect(compareCode(null, null)).toMatchObject({ status: "notRecorded", sentence: NOT_RECORDED, files: [], complete: false });
    expect(NOT_RECORDED).toBe("Code version not recorded");
    expect(compareCode(undefined, known).sentence).toBe("Code version not recorded for the baseline");
    expect(compareCode(known, null).sentence).toBe("Code version not recorded for the candidate");
  });
  test("an incomplete list never reads as no change", () => {
    const partial = { complete: false };
    expect(compareCode(version({ "a.ts": "1" }, partial), version({ "a.ts": "1" }, next))).toMatchObject({ status: "unclear", complete: false, sentence: "Some files were not recorded, so we cannot tell what changed since the baseline." });
    const result = compareCode(version({ "a.ts": "1" }, partial), version({ "a.ts": "2", "b.ts": "1" }, next));
    expect(result).toMatchObject({ status: "changed", unclear: ["b.ts"], sentence: "Candidate: at least 1 file changed since the baseline. Some files were not recorded." });
    expect(result.files.map(file => file.path)).toEqual(["a.ts"]);
  });
  test("a file missing from the complete side is gone, and one missing from the incomplete side is unclear", () => {
    expect(compareCode(version({ "a.ts": "1" }, { complete: false }), version({}, next))).toMatchObject({ files: [{ path: "a.ts", change: "removed" }], unclear: [] });
    expect(compareCode(version({ "a.ts": "1" }), version({}, { ...next, complete: false }))).toMatchObject({ files: [], unclear: ["a.ts"] });
  });
  test("one clean commit is no proof when a list left something out, because an edit there is not seen", () => {
    expect(compareCode(version({ "a.ts": "1" }, { complete: false }), version({}, { complete: false }))).toMatchObject({ status: "unclear", complete: false, unclear: ["a.ts"] });
    expect(compareCode(version({ "a.ts": "1" }, { complete: false }), version({ "a.ts": "1" }, { complete: false }))).toMatchObject({ status: "unclear", complete: false });
    expect(compareCode(version({ "a.ts": "1" }), version({ "a.ts": "1" }))).toMatchObject({ status: "same", complete: true });
  });
  test("fingerprints of different lengths cannot be compared", () => {
    const short = version({}, { ...next, files: [{ path: "a.ts", fingerprint: "1".repeat(40) }] });
    expect(compareCode(version({ "a.ts": "1" }), short)).toMatchObject({ status: "unclear", unclear: ["a.ts"], complete: false });
  });
});

describe("reading a record", () => {
  const raw = () => JSON.parse(JSON.stringify(version({ "src/agent.ts": "1" }))) as Record<string, unknown> & { files: Array<Record<string, unknown>> };
  test("returns the same record", () => expect(parseCodeVersion(raw())).toEqual(version({ "src/agent.ts": "1" })));
  test("refuses anything that could hold file contents or a path outside the folder", () => {
    const secret = "refund everyone";
    for (const change of [{ contents: secret }, { diff: secret }]) {
      expect(() => parseCodeVersion({ ...raw(), ...change })).toThrow("unsupported field");
      expect(() => parseCodeVersion({ ...raw(), files: [{ ...raw().files[0], ...change }] })).toThrow("unsupported field");
    }
    expect(() => parseCodeVersion({ ...raw(), files: [{ path: "a.ts", fingerprint: secret }] })).toThrow("fingerprint");
    for (const path of ["", "/etc/passwd", "../a.ts", "a/../b.ts", "./a.ts", "a//b.ts", "a\\b.ts", "C:/a.ts", "a\nb.ts", "a\u202eb.ts", "x".repeat(CODE_VERSION_LIMITS.MAX_PATH + 1)]) {
      expect(() => parseCodeVersion({ ...raw(), files: [{ path, fingerprint: print("1") }] })).toThrow("path");
    }
  });
  test("refuses an unclear record", () => {
    for (const change of [{ commit: "main" }, { commit: null }, { dirty: "no" }, { complete: undefined }, { files: null }, { files: [raw().files[0], raw().files[0]] }, { files: [{ ...raw().files[0], kind: "secret" }] }]) expect(() => parseCodeVersion({ ...raw(), ...change })).toThrow();
  });
});
