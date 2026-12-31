import { describe, expect, test } from "bun:test";
import { EVALUATION_LIMITS as L, type DatasetFileV2 } from "../src/evaluations/protocol";
import { assertV1CanCarry, exportDatasetFile, formatDatasetFile, isStableKey, keyMaker, newStableKey, parseDatasetFile, parseGatePolicy, readDatasetFile } from "../src/evaluations/dataset-file";
import { MAX_MUST_PASS_TAGS } from "../src/evaluations/gate";
import { contains, datasetFile, everyRule, fileCase, readers, savedCase, savedDataset } from "./helpers/evaluation-w3-d";

const parse = (value: unknown) => parseDatasetFile(value, readers);
const read = (text: string) => readDatasetFile(text, readers);
const many = (count: number) => Array.from({ length: count }, (_, index) => fileCase(`case-${index}`));

describe("stable keys", () => {
  test("accepts 1 to 64 lowercase characters and nothing else", () => {
    for (const key of ["a", "0", "refund-twice", "a.b_c-d", "a".repeat(63), "a".repeat(64)]) expect(isStableKey(key)).toBe(true);
    for (const key of ["", "a".repeat(65), "-a", ".a", "_a", "Refund", "a b", "a\n", "é", "__proto__", 7, null, undefined]) expect(isStableKey(key)).toBe(false);
  });
  test("a new key comes from the name and never collides", () => {
    expect(newStableKey("Refund issued twice!", new Set())).toBe("refund-issued-twice");
    expect(newStableKey("Café crème", new Set())).toBe("cafe-creme");
    expect(newStableKey("Refund", new Set(["refund", "refund-2"]))).toBe("refund-3");
    expect(newStableKey("返金", new Set())).toBe("case");
    expect(newStableKey("constructor", new Set())).toBe("constructor");
    const long = "x".repeat(200), first = newStableKey(long, new Set());
    expect(first).toHaveLength(64);
    const second = newStableKey(long, new Set([first]));
    expect(second).toHaveLength(64);
    expect(second.endsWith("-2")).toBe(true);
    expect([first, second].every(isStableKey)).toBe(true);
    const make = keyMaker(["refund-2"]);
    expect(["Refund", "Refund", "refund!", "Refund 5", "Refund"].map(make)).toEqual(["refund", "refund-3", "refund-4", "refund-5", "refund-6"]);
  });
});

describe("dataset file v2", () => {
  test("every kind of check survives a write and a read", () => {
    const cases = [fileCase("a", { rules: everyRule.slice(0, 8), tags: ["billing"], expectedAnswer: "Refunded once" }), fileCase("b", { rules: everyRule.slice(8), expectedAnswer: "Refunded" })];
    const file = datasetFile(cases, { gate: { minPassRate: 0.9, mustPassTags: ["billing"] } });
    const back = read(formatDatasetFile(file));
    expect(back).toEqual(file);
    expect(formatDatasetFile(back)).toBe(formatDatasetFile(file));
  });
  test("absent fields stay absent and are never null", () => {
    const only = parse(datasetFile([{ key: "a", name: "A", rules: [{ kind: "json" }] }]));
    expect(Object.keys(only)).toEqual(["format", "key", "name", "cases"]);
    expect(Object.keys(only.cases[0])).toEqual(["key", "name", "rules"]);
    expect(formatDatasetFile(only)).not.toContain("null");
    for (const field of ["input", "expectedAnswer", "tags"]) expect(() => parse(datasetFile([{ ...fileCase("a"), [field]: null }]))).toThrow("Case 1 (a)");
    expect(() => parse({ ...datasetFile([fileCase("a")]), gate: null })).toThrow("gate");
  });
  test("an empty input is kept, and an empty expected answer means none", () => {
    const [item] = parse(datasetFile([fileCase("a", { input: "", expectedAnswer: "" })])).cases;
    expect(item.input).toBe("");
    expect(item).not.toHaveProperty("expectedAnswer");
  });
  test("the written form does not depend on field order or tag order", () => {
    const rule = { equals: { a: 1, b: 2 }, path: "x", kind: "jsonPath" } as const, same = { kind: "jsonPath", path: "x", equals: { b: 2, a: 1 } } as const;
    const left = formatDatasetFile(datasetFile([fileCase("a", { tags: ["b", "a", "b"], rules: [rule] })]));
    const right = formatDatasetFile(datasetFile([{ rules: [same], tags: ["a", "b"], input: "Input a", name: "Case a", key: "a" }]));
    expect(left).toBe(right);
    expect(left.endsWith("}\n")).toBe(true);
    expect(left.indexOf('"format"')).toBeLessThan(left.indexOf('"cases"'));
  });
  test("order of checks and arrays inside a check is kept", () => {
    const [first, second] = [contains("one"), contains("two")];
    expect(formatDatasetFile(datasetFile([fileCase("a", { rules: [first, second] })]))).not.toBe(formatDatasetFile(datasetFile([fileCase("a", { rules: [second, first] })])));
    const file = datasetFile([fileCase("a", { rules: [{ kind: "tools", operation: "sequence", names: ["z", "a"] }] })]);
    expect(read(formatDatasetFile(file)).cases[0].rules).toEqual(file.cases[0].rules);
  });

  test("a repeated key is refused, because one case would replace the other", () => {
    expect(() => parse(datasetFile([fileCase("a"), fileCase("b"), fileCase("a")]))).toThrow("Case 3 repeats the key of case 1");
  });
  test("a repeated field in the text is refused, because the first value would be lost", () => {
    const text = formatDatasetFile(datasetFile([fileCase("a")])).replace('"name": "Case a"', '"name": "Case a", "name": "Other"');
    expect(() => read(text)).toThrow("repeats a field");
  });
  test("a number that cannot be held exactly is refused", () => {
    const text = formatDatasetFile(datasetFile([fileCase("a", { rules: [{ kind: "jsonPath", path: "id", equals: 7 }] })])).replace('"equals": 7', '"equals": 12345678901234567890');
    expect(() => read(text)).toThrow("too long to keep exactly");
  });
  test("a very long number does not hang the reader", () => {
    const text = (number: string) => formatDatasetFile(datasetFile([fileCase("a", { rules: [{ kind: "jsonPath", path: "id", equals: 7 }] })])).replace('"equals": 7', `"equals": ${number}`);
    for (const zeros of [40_000, L.MAX_REQUEST - 1000]) {
      const started = performance.now();
      expect(() => read(text(`0.1${"0".repeat(zeros)}1`))).toThrow("too long to keep exactly");
      expect(performance.now() - started).toBeLessThan(1000);
    }
    for (const number of ["1.50", "1.5e0", "15e-1", "1500000e-6", "-1.5", "0.0", "-0", "1e21", "1000000000000000000000", "5e-324", "1.7976931348623157e308"]) expect(read(text(number)).cases[0].rules[0]).toMatchObject({ equals: Number(number) });
    for (const number of ["0.1000000000000000055511151231257827", "9007199254740993", "1e400", "1e-400", "1e99999999999999999999"]) expect(() => read(text(number))).toThrow("too long to keep exactly");
  });
  test("a file with no cases is refused, because it could never fail", () => {
    expect(() => parse(datasetFile([]))).toThrow("1 to 50");
  });
  test("a case with no checks is refused", () => {
    expect(() => parse(datasetFile([fileCase("a", { rules: [] })]))).toThrow("Case 1 (a)");
  });
  test("a rubric that reads the expected answer needs one on the same case", () => {
    const rubric = everyRule[13];
    expect(() => parse(datasetFile([fileCase("a", { rules: [rubric] })]))).toThrow("expected answer");
    expect(() => parse(datasetFile([fileCase("a", { rules: [rubric], expectedAnswer: "" })]))).toThrow("expected answer");
    expect(parse(datasetFile([fileCase("a", { rules: [rubric], expectedAnswer: "Yes" })])).cases).toHaveLength(1);
  });
  test("text the store would withhold is refused, or the file would never match what was saved", () => {
    for (const changes of [{ input: "use sk-" + "proj-Ab12Cd34Ef56Gh78Ij90Kl" }, { name: "password=hunter" }, { tags: ["password=x"] }, { expectedAnswer: "[REDACTED]" }]) {
      expect(() => parse(datasetFile([fileCase("a", changes)]))).toThrow("Case 1 (a)");
    }
    expect(() => parse(datasetFile([fileCase("a")], { name: "password=hunter" }))).toThrow("name");
  });
  test("unknown fields and formats are refused, never guessed", () => {
    expect(() => parse({ ...datasetFile([fileCase("a")]), owner: "me" })).toThrow("unsupported field");
    expect(() => parse(datasetFile([{ ...fileCase("a"), id: "case-1" } as never]))).toThrow("Case 1");
    expect(() => parse({ format: "runphantom-evaluations/v1", name: "Refunds", cases: [] })).toThrow("choose Prepare for a repository file, then Download file");
    expect(() => parse({ ...datasetFile([fileCase("a")]), format: "runphantom-evaluations/v3" })).toThrow("runphantom-evaluations/v2");
    expect(() => parse(datasetFile([fileCase("a")], { key: "Refunds" }))).toThrow("key");
    for (const value of [null, [], "text", 4]) expect(() => parse(value)).toThrow();
  });
  test("an error names the case and the check", () => {
    expect(() => parse(datasetFile([fileCase("a"), fileCase("b", { rules: [{ kind: "json" }, contains("")] })]))).toThrow("Case 2 (b): check 2:");
  });

  test("limits hold at, below and above the boundary", () => {
    for (const count of [L.MAX_CASES - 1, L.MAX_CASES]) expect(parse(datasetFile(many(count))).cases).toHaveLength(count);
    expect(() => parse(datasetFile(many(L.MAX_CASES + 1)))).toThrow("1 to 50");
    const sized = (changes: Partial<DatasetFileV2["cases"][number]>) => () => parse(datasetFile([fileCase("a", changes)]));
    const rules = (count: number) => Array.from({ length: count }, () => contains("x"));
    const tags = (count: number) => Array.from({ length: count }, (_, index) => `t${index}`);
    for (const [below, at, above] of [
      [{ rules: rules(7) }, { rules: rules(8) }, { rules: rules(9) }],
      [{ tags: tags(7) }, { tags: tags(8) }, { tags: tags(9) }],
      [{ tags: ["t".repeat(63)] }, { tags: ["t".repeat(64)] }, { tags: ["t".repeat(65)] }],
      [{ name: "n".repeat(127) }, { name: "n".repeat(128) }, { name: "n".repeat(129) }],
      [{ input: "i".repeat(16383) }, { input: "i".repeat(16384) }, { input: "i".repeat(16385) }],
      [{ expectedAnswer: "e".repeat(4095) }, { expectedAnswer: "e".repeat(4096) }, { expectedAnswer: "e".repeat(4097) }],
    ]) {
      expect(sized(below)).not.toThrow(); expect(sized(at)).not.toThrow(); expect(sized(above)).toThrow("Case 1 (a)");
    }
    // 16 KiB is counted in bytes, because that is what the store keeps.
    expect(sized({ input: "é".repeat(8192) })).not.toThrow();
    expect(sized({ input: "é".repeat(8193) })).toThrow("16");
  });
  test("the size limit covers reading and writing", () => {
    const text = formatDatasetFile(datasetFile([fileCase("a")]));
    const padded = (bytes: number) => text + " ".repeat(bytes - text.length);
    expect(read(padded(L.MAX_REQUEST - 1)).key).toBe("refunds");
    expect(read(padded(L.MAX_REQUEST)).key).toBe("refunds");
    expect(() => read(padded(L.MAX_REQUEST + 1))).toThrow("2 MiB");
    // Control characters take six bytes each once written.
    const heavy = Array.from({ length: 50 }, (_, index) => fileCase(`c${index}`, { input: "\u0001".repeat(16384) }));
    expect(() => formatDatasetFile(datasetFile(heavy))).toThrow("2 MiB");
  });
  test("one byte order mark at the start is ignored", () => {
    const text = formatDatasetFile(datasetFile([fileCase("a")]));
    expect(read("\uFEFF" + text)).toEqual(read(text));
    expect(() => read("\uFEFF\uFEFF" + text)).toThrow("not valid JSON");
    expect(() => read("{")).toThrow("not valid JSON");
    expect(() => read("[".repeat(200_000))).toThrow("not valid JSON");
  });
});

describe("gate policy in a file", () => {
  test("accepts a rate from 0 to 1 and distinct tags", () => {
    for (const minPassRate of [0, 0.9, 1]) expect(parseGatePolicy({ minPassRate, mustPassTags: [] })).toEqual({ minPassRate, mustPassTags: [] });
    for (const minPassRate of [-0.01, 1.01, 90, Number.NaN, "1", null]) expect(() => parseGatePolicy({ minPassRate, mustPassTags: [] })).toThrow("between 0 and 1");
  });
  test("both fields are needed, so a half-written gate is not read as a loose one", () => {
    expect(() => parseGatePolicy({ minPassRate: 0.5 })).toThrow();
    expect(() => parseGatePolicy({ mustPassTags: ["billing"] })).toThrow();
    expect(() => parseGatePolicy({ minPassRate: 1, mustPassTags: ["a"], other: true })).toThrow("unsupported field");
    expect(() => parseGatePolicy({ minPassRate: 1, mustPassTags: ["a", "a"] })).toThrow("once");
    expect(() => parseGatePolicy({ minPassRate: 1, mustPassTags: [" "] })).toThrow();
  });
  test("holds exactly as many tags as the gate itself accepts", () => {
    const tags = (count: number) => Array.from({ length: count }, (_, index) => `t${index}`);
    for (const count of [MAX_MUST_PASS_TAGS - 1, MAX_MUST_PASS_TAGS]) expect(parseGatePolicy({ minPassRate: 1, mustPassTags: tags(count) }).mustPassTags).toHaveLength(count);
    expect(() => parseGatePolicy({ minPassRate: 1, mustPassTags: tags(MAX_MUST_PASS_TAGS + 1) })).toThrow();
  });
});

describe("export", () => {
  test("carries keys, expected answers and the gate, and leaves out captured evidence", () => {
    const saved = savedDataset([savedCase("a", { expectedAnswer: "Refunded", tags: ["billing"], sourceOutput: "captured reply", sourceRunId: "run-1" }), savedCase("b", { input: null })], { gate: { minPassRate: 1, mustPassTags: ["billing"] } });
    const file = exportDatasetFile(saved, readers);
    expect(file).toEqual(datasetFile([fileCase("a", { expectedAnswer: "Refunded", tags: ["billing"] }), { key: "b", name: "Case b", rules: [contains("done")] }], { gate: { minPassRate: 1, mustPassTags: ["billing"] } }));
    expect(formatDatasetFile(file)).not.toContain("captured reply");
    expect(read(formatDatasetFile(file))).toEqual(file);
  });
  test("a dataset without every key is refused with 409", () => {
    for (const saved of [savedDataset([savedCase("a")], { key: null }), savedDataset([savedCase("a"), savedCase(undefined)])]) {
      expect(() => exportDatasetFile(saved, readers)).toThrow(expect.objectContaining({ status: 409, message: expect.stringContaining("keys") }));
    }
  });
  test("a file that could not be read back is never written", () => {
    expect(() => exportDatasetFile(savedDataset([]), readers)).toThrow(expect.objectContaining({ status: 409 }));
    expect(() => exportDatasetFile(savedDataset([savedCase("a", { name: "[REDACTED]" })]), readers)).toThrow(expect.objectContaining({ status: 409, message: expect.stringContaining("Case 1 (a)") }));
  });
  test("a dataset too large for a file is refused at export, not at the next sync", () => {
    const saved = (count: number) => savedDataset(Array.from({ length: count }, (_, index) => savedCase(`c${index}`, { input: "\n".repeat(16384), expectedAnswer: '"'.repeat(4096), rules: [contains('"'.repeat(1500))] })));
    expect(() => exportDatasetFile(saved(50), readers)).toThrow(expect.objectContaining({ status: 409, message: "This dataset cannot be exported. The dataset file is over 2 MiB. Use fewer or smaller cases" }));
    const file = exportDatasetFile(saved(40), readers);
    expect(read(formatDatasetFile(file))).toEqual(file);
  });
  test("v1 refuses to drop an expected answer", () => {
    expect(() => assertV1CanCarry([savedCase("a"), savedCase("b", { expectedAnswer: "Refunded" })])).toThrow(expect.objectContaining({ status: 409, message: expect.stringContaining("v2") }));
    expect(() => assertV1CanCarry([savedCase("a"), savedCase("b", { expectedAnswer: "" })])).not.toThrow();
  });
});
