import { describe, expect, test } from "bun:test";
import { EVALUATION_LIMITS as L, type DatasetCase, type Rule } from "../src/evaluations/protocol";
import { addToDataset, cellText, decodeCaseFile, IMPORT_LIMITS, importDatasets, isShortAnswer, planImport, readCaseFile, suggestColumns, type ColumnMatch, type ImportChecks } from "../src/evaluations/case-import";
import { formatDatasetFile, readDatasetFile } from "../src/evaluations/dataset-file";
import { evaluateRule } from "../src/evaluations/rules";
import { replying } from "./helpers/evaluation-w3-a";
import { contains, everyRule, fileCase, readers, saysAnswer } from "./helpers/evaluation-w3-d";

const shared: ImportChecks = { containsExpectedAnswer: true, rules: [{ kind: "errors", max: 0 }] };
const input = (text: string) => readCaseFile(text, "csv").rows.map(row => row.cells.get("input"));
const csv = (text: string, match: ColumnMatch = { input: "input" }, checks = shared) => planImport(readCaseFile(text, "csv"), match, checks, readers);
const jsonl = (text: string, match: ColumnMatch = { input: "input" }, checks = shared) => planImport(readCaseFile(text, "jsonl"), match, checks, readers);
const rejected = (plan: { rejected: Array<{ line: number; reason: string }> }) => plan.rejected.map(({ line, reason }) => `Line ${line}: ${reason}`);

describe("CSV cells keep their content", () => {
  test("quoted commas, doubled quotes and line breaks", () => {
    expect(input('input,note\n"Refund order 249, then email ""Sam""",x\n"line one\nline two\r\nline three",y\n')).toEqual(['Refund order 249, then email "Sam"', "line one\nline two\r\nline three"]);
    expect(input('input\n""""\n"a"""\n')).toEqual(['"', 'a"']);
  });
  test("formulas, signs, zeros and spaces stay text", () => {
    const cells = ["=1+1", "+1", "-1", "@SUM(A1:A2)", '=HYPERLINK("http://x.test","y")', "007", "1e5", "  padded  ", "TRUE", "\tx"];
    expect(input(`input,n\n${cells.map(cell => `"${cell.replaceAll('"', '""')}",1`).join("\n")}`)).toEqual(cells);
    expect(input("input,n\n=1+1,1\n007,1\n  padded  ,1")).toEqual(["=1+1", "007", "  padded  "]);
    expect(csv('input,want\n"  =1+1\n",  42 \n', { input: "input", expectedAnswer: "want" }).ready[0].case).toMatchObject({ input: "  =1+1\n", expectedAnswer: "  42 ", rules: [saysAnswer("42"), { kind: "errors" }] });
    expect(csv('input,want\n"=1+1",=2\n', { input: "input", expectedAnswer: "want" }).ready[0].case).toMatchObject({ input: "=1+1", expectedAnswer: "=2" });
  });
  test("a byte order mark is dropped only at the start", () => {
    expect(readCaseFile('\uFEFF"input",tags\nhi,\uFEFFx', "csv")).toMatchObject({ columns: ["input", "tags"], rows: [{ line: 2 }] });
    expect(readCaseFile('\uFEFF"input",tags\nhi,\uFEFFx', "csv").rows[0].cells.get("tags")).toBe("\uFEFFx");
    expect(decodeCaseFile(new TextEncoder().encode("\uFEFFinput\nhi"))).toBe("\uFEFFinput\nhi");
  });
  test("LF, CRLF and CR all end a row, with or without a last line break", () => {
    for (const end of ["\n", "\r\n", "\r"]) for (const last of ["", end]) expect(input(["input,n", "a,1", "b,2"].join(end) + last)).toEqual(["a", "b"]);
  });
  test("semicolon and tab files are split, and a comma wins when both appear", () => {
    expect(input("input;answer\nWhat, now?;42")).toEqual(["What, now?"]);
    expect(input("input\tanswer\na;b\t42")).toEqual(["a;b"]);
    expect(input('input,"answer;final"\na;b,42')).toEqual(["a;b"]);
    expect(readCaseFile('"input;x"\nhello;there', "csv").columns).toEqual(["input;x"]);
  });
  test("a random grid survives writing and reading", () => {
    const parts = ["a", ",", '"', "\n", "\r\n", ";", "\t", " ", "=", "é", "'", "\\"];
    let seed = 7; const next = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
    for (let round = 0; round < 200; round++) {
      const width = 1 + next(4), rows = Array.from({ length: 1 + next(5) }, () => Array.from({ length: width }, () => Array.from({ length: next(6) }, () => parts[next(parts.length)]).join("")));
      const columns = Array.from({ length: width }, (_, index) => `c${index}`), quote = (cell: string) => `"${cell.replaceAll('"', '""')}"`;
      const table = readCaseFile([columns, ...rows].map(row => row.map(quote).join(",")).join("\r\n"), "csv");
      expect(table.rejected).toEqual([]);
      expect(table.rows.map(row => columns.map(column => row.cells.get(column)))).toEqual(rows);
    }
  });
});

describe("CSV problems name their line", () => {
  test("a row with far too many cells is listed, and only a wide header stops the file", () => {
    for (const commas of [40, 63, 64, 70, 5000]) {
      const plan = csv(`input,want\nfine,yes\n${",".repeat(commas)}\nalso fine,yes`, { input: "input", expectedAnswer: "want" });
      expect(plan.ready.map(item => item.line)).toEqual([2, 4]);
      expect(rejected(plan)).toEqual([`Line 3: has ${commas + 1} cells, and the header has 2.`]);
    }
    expect(() => readCaseFile(`${"c,".repeat(64)}c\n1,2`, "csv")).toThrow("64 columns");
  });
  test("line numbers count the breaks inside quoted cells", () => {
    const plan = csv('input,n\n"one\ntwo\nthree",1\n,2\nok,3\n"  ",4');
    expect(plan.ready.map(item => item.line)).toEqual([2, 6]);
    expect(rejected(plan)).toEqual(["Line 5: input is empty.", "Line 7: input is empty."]);
  });
  test("a row with the wrong number of cells is rejected, never shifted or padded", () => {
    const plan = csv("input,want\nfine,yes\nRefund order 249, please,yes\nshort\n", { input: "input", expectedAnswer: "want" });
    expect(plan.ready.map(item => item.case.input)).toEqual(["fine"]);
    expect(rejected(plan)).toEqual(["Line 3: has 3 cells, and the header has 2.", "Line 4: has 1 cell, and the header has 2."]);
  });
  test("broken quoting stops the file, because every later row could be misread", () => {
    expect(() => readCaseFile('input,n\nok,1\n"never closed,2\nlost,3', "csv")).toThrow("Line 3");
    expect(() => readCaseFile('input,n\n"a "b"\nlooks,fine\n"c",2', "csv")).toThrow("Line 2");
    expect(() => readCaseFile('input,n\na, "b\nc"', "csv")).toThrow("Line 2");
    expect(() => readCaseFile('input,n\n5" pipe,1', "csv")).toThrow("Line 2");
  });
  test("empty lines are skipped, and rows of empty cells are reported", () => {
    const plan = csv("input,n\n\na,1\n\n\n,\n");
    expect(plan.ready.map(item => item.line)).toEqual([3]);
    expect(rejected(plan)).toEqual(["Line 6: input is empty."]);
  });
  test("a file that cannot be matched is refused", () => {
    expect(() => readCaseFile("", "csv")).toThrow("empty");
    expect(() => readCaseFile("\uFEFF\n\n", "csv")).toThrow("empty");
    expect(() => readCaseFile("input,name\n", "csv")).toThrow("no rows");
    expect(() => readCaseFile("input,Input ,input\na,b,c", "csv")).toThrow("two columns named");
    expect(readCaseFile("input,,\na,b,c", "csv").columns).toEqual(["input", "Column 2", "Column 3"]);
    expect(() => readCaseFile("input,,Column 2\na,b,c", "csv")).toThrow("two columns named");
    expect(() => readCaseFile("in\0put\na", "csv")).toThrow("plain text");
  });
});

describe("file bytes", () => {
  test("text in another encoding is refused, not replaced with question marks", () => {
    expect(() => decodeCaseFile(new Uint8Array([0x69, 0x0a, 0x63, 0x61, 0x66, 0xe9]))).toThrow("UTF-8");
    expect(() => decodeCaseFile(new Uint8Array([0xff, 0xfe, 0x69, 0x00]))).toThrow("UTF-16");
    expect(() => decodeCaseFile(new Uint8Array([0xfe, 0xff, 0x00, 0x69]))).toThrow("UTF-16");
    expect(decodeCaseFile(new TextEncoder().encode("café"))).toBe("café");
  });
  test("size limit at, below and above", () => {
    for (const size of [IMPORT_LIMITS.MAX_BYTES - 1, IMPORT_LIMITS.MAX_BYTES]) expect(decodeCaseFile(new Uint8Array(size).fill(97))).toHaveLength(size);
    expect(() => decodeCaseFile(new Uint8Array(IMPORT_LIMITS.MAX_BYTES + 1).fill(97))).toThrow(expect.objectContaining({ status: 413 }));
    const text = (bytes: number) => `input\n${"é".repeat((bytes - 6) / 2)}`;
    expect(readCaseFile(text(IMPORT_LIMITS.MAX_BYTES), "csv").rows).toHaveLength(1);
    expect(() => readCaseFile(text(IMPORT_LIMITS.MAX_BYTES + 2), "csv")).toThrow(expect.objectContaining({ status: 413 }));
  });
});

describe("JSONL", () => {
  test("each line stands alone, and bad lines keep their number", () => {
    const plan = jsonl('{"input":"a"}\r\n\n{"input":"b"\n["input"]\n{"input":"c","input":"d"}\n{"input":"e","n":12345678901234567890}\n{"input":"f"}');
    expect(plan.ready.map(item => [item.line, item.case.input])).toEqual([[1, "a"], [7, "f"]]);
    expect(rejected(plan)).toEqual(["Line 3: is not valid JSON.", "Line 4: is not a JSON object.", "Line 5: repeats a field name, so one value would be lost.", "Line 6: has a number too long to keep exactly."]);
  });
  test("line breaks, quotes and a byte order mark inside text are kept", () => {
    const text = 'one\ntwo "x", =1+1 \uFEFF\u2028end';
    expect(jsonl(`\uFEFF${JSON.stringify({ input: text })}`).ready[0].case.input).toBe(text);
    expect(rejected(jsonl(`${JSON.stringify({ input: "a" })}\n\uFEFF${JSON.stringify({ input: "b" })}`))).toEqual(["Line 2: is not valid JSON."]);
  });
  test("columns are collected from every line, and a missing field is empty", () => {
    const table = readCaseFile('{"input":"a"}\n{"input":"b","want":"yes"}\n{"want":"no"}', "jsonl");
    expect(table.columns).toEqual(["input", "want"]);
    const plan = planImport(table, { input: "input", expectedAnswer: "want" }, shared, readers);
    expect(plan.ready.map(item => item.case.expectedAnswer)).toEqual([undefined, "yes"]);
    expect(rejected(plan)).toEqual(["Line 3: has no field input, which is chosen as the input."]);
  });
  test("fields or a list instead of text are rejected, and an empty answer is none", () => {
    const plan = jsonl('{"input":{"q":"a"}}\n{"input":42}\n{"input":"a","want":1.0}\n{"input":"b","want":null}', { input: "input", expectedAnswer: "want" });
    expect(rejected(plan)).toEqual(["Line 1: input holds fields instead of text. Choose a column that holds the text."]);
    expect(plan.ready.map(item => [item.case.input, item.case.expectedAnswer])).toEqual([["42", undefined], ["a", "1.0"], ["b", undefined]]);
    expect(rejected(jsonl('{"input":"q","want":["Paris","Paris, France"]}', { input: "input", expectedAnswer: "want" }))[0]).toContain("one answer or several");
    expect(jsonl('{"input":"q","want":{}}', { input: "input", expectedAnswer: "want" }).ready[0].case).not.toHaveProperty("expectedAnswer");
    expect(rejected(jsonl('{"input":["a"]}'))).toEqual(["Line 1: input must be text."]);
  });
  test("numbers keep the digits they were written with, whatever else is on the line", () => {
    const line = (value: string) => readCaseFile(`{"input":"q","want":${value},"note":"1.0 \\"2.0\\"","score":1.0,"meta":{"t":0.50}}`, "jsonl"), match = { input: "input", expectedAnswer: "want" };
    for (const value of ["4", "0", "-3", "2.5", "1234567", "1.0", "2.50", "1e3", "-0", "4E2"]) expect(planImport(line(value), match, shared, readers).ready[0].case).toMatchObject({ expectedAnswer: value, rules: [saysAnswer(value), { kind: "errors", max: 0 }] });
    const table = line("4"), [row] = table.rows;
    expect(["want", "note", "score", "meta", "meta.t", "none"].map(column => cellText(row, column))).toEqual(["4", '1.0 "2.0"', "1.0", '{"t":0.50}', "0.50", ""]);
  });
  test("a null character is refused, and text that only looks like one changes nothing", () => {
    const plan = jsonl('{"input":"q","want":1.50,"note":"\\u0000"}\n{"input":"q","want":1.50,"note":"\\\\u0000"}\n{"input":"q","want":"\\\\u00001.0","n":1.0}', { input: "input", expectedAnswer: "want" });
    expect(rejected(plan)).toEqual(["Line 1: has a null character, which cannot be saved."]);
    expect(plan.ready.map(item => item.case.expectedAnswer)).toEqual(["1.50", "\\u00001.0"]);
  });
  test("a yes or no does not pass inside another word", () => {
    const [{ case: item }] = jsonl('{"input":"q","want":true}', { input: "input", expectedAnswer: "want" }).ready;
    expect(item.rules[0]).toEqual({ kind: "value", from: { in: "response" }, test: { is: "contains", text: "true", ignoreCase: true, wholeWords: true, ignoreTypography: true } });
    const says = (value: string) => evaluateRule(item.rules[0], replying(value)).status;
    expect([says("True."), says("That is untrue.")]).toEqual(["pass", "fail"]);
  });
  test("a yes or no is found in any case, as code prints it", () => {
    const [{ case: item }] = jsonl('{"input":"q","want":true}', { input: "input", expectedAnswer: "want" }).ready;
    expect(item).toMatchObject({ expectedAnswer: "true", rules: [{ kind: "value", from: { in: "response" }, test: { is: "contains", text: "true", ignoreCase: true } }, { kind: "errors", max: 0 }] });
    expect(jsonl('{"input":"q","want":true}', { input: "input", expectedAnswer: "want" }, { ...shared, exactAnswer: true }).ready[0].case.rules[0]).toEqual({ kind: "output", operation: "equals", value: "true" });
  });
  test("an answer with fields is compared as JSON, whichever check was chosen for text", () => {
    for (const exactAnswer of [true, false]) {
      const [{ case: item }] = jsonl('{"input":"q","want":{"city":"Oslo","zip":[1,2.0]}}', { input: "input", expectedAnswer: "want" }, { ...shared, exactAnswer }).ready;
      expect(item).toMatchObject({ expectedAnswer: '{"city":"Oslo","zip":[1,2.0]}', rules: [{ kind: "jsonPath", path: "", equals: { city: "Oslo", zip: [1, 2] } }, { kind: "errors", max: 0 }] });
    }
    expect(jsonl('{"input":"q","want":"Oslo"}', { input: "input", expectedAnswer: "want" }, { containsExpectedAnswer: true, exactAnswer: true, rules: [] }).ready[0].case.rules).toEqual([{ kind: "output", operation: "equals", value: "Oslo" }]);
  });
  test("fields inside an object can be chosen, and the question is found by itself", () => {
    const text = '{"input":{"question":"Where?","lang":"en"},"expected":"Oslo"}\n{"input":{"question":"When?"},"expected":"Today"}\n{"input":"plain","expected":"x"}', table = readCaseFile(text, "jsonl");
    expect(table.columns).toEqual(["input", "expected", "input.question", "input.lang"]);
    const match = suggestColumns(table.columns, table.rows);
    expect(match).toEqual({ input: "input.question", expectedAnswer: "expected" });
    const plan = planImport(table, match as ColumnMatch, shared, readers);
    expect(plan.ready.map(item => item.case.input)).toEqual(["Where?", "When?"]); expect(rejected(plan)).toEqual(["Line 3: has no field input.question, which is chosen as the input."]);
    const suggested = (line: string) => { const read = readCaseFile(line, "jsonl"); return suggestColumns(read.columns, read.rows).input; };
    expect(suggested('{"input":{"text":"a"}}')).toBe("input.text"); expect(suggested('{"input":{"a":"1","b":"2"}}')).toBe("input"); expect(suggested('{"input":{"body":{"question":"deep"}}}')).toBe("input");
    expect(readCaseFile('{"input":{"q":"inner"},"input.q":"own"}', "jsonl").rows[0].cells.get("input.q")).toBe("own");
    const wide = readCaseFile(JSON.stringify({ input: Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`f${index}`, "x"])) }), "jsonl");
    expect([wide.rows.length, wide.rejected.length, wide.columns.length]).toEqual([1, 0, 64]);
    const crowded = readCaseFile(JSON.stringify({ metadata: Object.fromEntries(Array.from({ length: 70 }, (_, index) => [`m${index}`, "x"])), input: { question: "Q?" } }), "jsonl");
    expect(crowded.leftOut).toBe(9); expect(readCaseFile('{"input":{"q":"a"}}', "jsonl")).not.toHaveProperty("leftOut");
    const last = readCaseFile(JSON.stringify({ expected: Object.fromEntries(Array.from({ length: 70 }, (_, index) => [`e${index}`, "x"])), input: { ...Object.fromEntries(Array.from({ length: 70 }, (_, index) => [`i${index}`, "x"])), question: "Q?" }, inputs: { question: "Q?" } }), "jsonl");
    expect(last.columns).toContain("input.question"); expect(last.columns).toContain("inputs.question");
    expect([crowded.columns.length, crowded.columns.includes("input.question")]).toEqual([64, true]);
  });
  test("a field named like an object method cannot reach the case", () => {
    expect(rejected(jsonl('{"__proto__":{"input":"x"}}\n{"input":"y"}'))).toEqual(["Line 1: has a field name that is not supported."]);
    expect(rejected(jsonl('{"other":"x"}\n{"input":"y"}'))).toEqual(["Line 1: has no field input, which is chosen as the input."]);
    expect(() => jsonl('{"input":"x"}', { input: "toString" })).toThrow("no column named");
  });
});

describe("a long number does not stall the page", () => {
  const long = (zeros: number) => `0.1${"0".repeat(zeros)}1`;
  test("in JSONL, whatever its form and whichever column holds it", () => {
    const time = (text: string) => { const started = performance.now(); const table = readCaseFile(text, "jsonl"); return { table, took: performance.now() - started }; };
    const first = time(`{"input":"Refund order 249","amount":${long(40_000)}}\n{"input":"b"}`);
    expect(first.took).toBeLessThan(500);
    expect(first.table.rejected).toEqual([{ line: 1, reason: "has a number too long to keep exactly." }]);
    expect(first.table.rows).toHaveLength(1);
    const zeros = IMPORT_LIMITS.MAX_BYTES - 64;
    for (const number of [long(zeros), `1${"0".repeat(zeros)}1`, `1${"0".repeat(300)}1${"0".repeat(zeros - 400)}`, `0.${"0".repeat(zeros)}`, `0.${"10".repeat(zeros / 2)}`, `1.${"0".repeat(zeros)}`]) expect(time(`{"input":"a","amount":${number}}`).took).toBeLessThan(1500);
    // Zeros at the end change nothing, so these are still exact.
    expect(time(`{"input":"a","amount":1.${"0".repeat(zeros)}}`).table.rows[0].cells.get("amount")).toBe(1);
  });
  test("many long numbers, or text full of escapes, are read in one pass", () => {
    const started = performance.now();
    expect(readCaseFile(`{"input":"a","n":[${Array.from({ length: 4000 }, () => long(500)).join(",")}]}`, "jsonl").rejected).toHaveLength(1);
    const text = "\n\"".repeat(400_000);
    expect(readCaseFile(JSON.stringify({ input: text, n: 1 }), "jsonl").rows[0].cells.get("input")).toBe(text);
    expect(performance.now() - started).toBeLessThan(3000);
  });
});

describe("matching columns and checks", () => {
  test("space around an answer, or its kind of line break, does not turn a right reply into a fail", () => {
    const check = (cell: string) => csv(`input, want\nIs it refunded?,${cell}`, { input: "input", expectedAnswer: "want" }).ready[0].case;
    expect(check(" yes")).toMatchObject({ expectedAnswer: " yes", rules: [saysAnswer("yes"), { kind: "errors" }] });
    expect(check("yes\t ").rules[0]).toEqual(saysAnswer("yes"));
    expect(check('"Refunded.\r\nOrder 249\r\n"')).toMatchObject({ expectedAnswer: "Refunded.\r\nOrder 249\r\n", rules: [saysAnswer("Refunded.\nOrder 249"), { kind: "errors" }] });
    expect(check("not  yet").rules[0]).toEqual(saysAnswer("not  yet"));
    expect(jsonl('{"input":"q","want":" yes "}', { input: "input", expectedAnswer: "want" }).ready[0].case.rules[0]).toEqual(saysAnswer("yes"));
  });
  test("an answer too long for its check says so, at the length the check really allows", () => {
    const plan = (answer: string, checks = shared) => jsonl(JSON.stringify({ input: "q", want: answer }), { input: "input", expectedAnswer: "want" }, checks);
    for (const answer of ["e".repeat(4093), "e".repeat(4094), `  ${"e".repeat(4094)}`, '"'.repeat(2047)]) expect(plan(answer).ready[0].case.rules[0]).toEqual(saysAnswer(answer.trim()));
    for (const answer of ["e".repeat(4095), "e".repeat(4096), '"'.repeat(2048)]) expect(rejected(plan(answer))).toEqual(["Line 1: expected answer is too long for a check on the response, which holds 4,094 characters and counts each quote or line break as two."]);
    // Without that check the full length is fine.
    for (const answer of ["e".repeat(4095), "e".repeat(4096)]) expect(plan(answer, { ...shared, containsExpectedAnswer: false }).ready[0].case.expectedAnswer).toBe(answer);
    expect(rejected(plan("e".repeat(4097), { ...shared, containsExpectedAnswer: false }))[0]).toContain("at most 4096");
  });
  test("suggestions never offer a captured reply as the expected answer", () => {
    expect(suggestColumns(["Case Name", "Question", "Expected_Answer", "Tags", "stable key", "output"])).toEqual({ name: "Case Name", input: "Question", expectedAnswer: "Expected_Answer", tags: "Tags", key: "stable key" });
    expect(suggestColumns(["input", "output", "response", "answer"])).toEqual({ input: "input" });
    expect(suggestColumns(["foo"])).toEqual({});
  });
  test("the expected answer becomes a check on the response", () => {
    const [{ case: item }] = csv("input,want\nq,Refunded once", { input: "input", expectedAnswer: "want" }).ready;
    expect(item).toEqual({ key: "q", name: "q", input: "q", expectedAnswer: "Refunded once", rules: [saysAnswer("Refunded once"), { kind: "errors", max: 0 }] });
    const [{ case: plain }] = csv("input,want\nq,yes", { input: "input", expectedAnswer: "want" }, { ...shared, containsExpectedAnswer: false }).ready;
    expect(plain.rules).toEqual(shared.rules as Rule[]);
  });
  test("a case without any check is rejected, because it could not fail", () => {
    const only = { containsExpectedAnswer: true, rules: [] };
    const plan = csv("input,want\na,yes\nb,\nc,   ", { input: "input", expectedAnswer: "want" }, only);
    expect(plan.ready.map(item => item.case.input)).toEqual(["a"]);
    expect(rejected(plan)).toEqual(["Line 3: has no expected answer, so it would have no check.", "Line 4: has no expected answer, so it would have no check."]);
    expect(() => csv("input,want\na,yes", { input: "input" }, only)).toThrow("Add at least one check");
    expect(() => csv("input,want\na,yes", { input: "input", expectedAnswer: "want" }, { containsExpectedAnswer: false, rules: [] })).toThrow("Add at least one check");
  });
  test("a rubric that reads the expected answer rejects rows without one", () => {
    const plan = csv("input,want\na,yes\nb,", { input: "input", expectedAnswer: "want" }, { containsExpectedAnswer: false, rules: [everyRule[13]] });
    expect(plan.ready).toHaveLength(1);
    expect(plan.rejected[0]).toMatchObject({ line: 3, reason: expect.stringContaining("expected answer") });
  });
  test("names come from the column, or from the first line of the input", () => {
    expect(csv("input,name\nq,Refund twice", { input: "input", name: "name" }).ready[0].case).toMatchObject({ name: "Refund twice", key: "refund-twice" });
    expect(csv('input\n"\n  Refund order 249\nplease"').ready[0].case.name).toBe("Refund order 249");
    const long = csv(`input\n${"😀".repeat(200)}`).ready[0].case.name;
    expect(long).toBe(`${"😀".repeat(60)}…`);
    expect(rejected(csv(`input,name\nq,${"n".repeat(129)}`, { input: "input", name: "name" }))[0]).toContain("at most 128");
  });
  test("tags split on commas and semicolons and lose nothing else", () => {
    const tags = (cell: string) => csv(`input,tags\nq,"${cell}"`, { input: "input", tags: "tags" });
    expect(tags("billing; refunds , billing,").ready[0].case.tags).toEqual(["billing", "refunds"]);
    expect(tags("").ready[0].case).not.toHaveProperty("tags");
    expect(tags("a,b,c,d,e,f,g,h").ready[0].case.tags).toHaveLength(8);
    expect(rejected(tags("a,b,c,d,e,f,g,h,i"))[0]).toStartWith("Line 2: tags");
    expect(jsonl('{"input":"q","tags":["a, b","c"]}', { input: "input", tags: "tags" }).ready[0].case.tags).toEqual(["a, b", "c"]);
    expect(rejected(jsonl('{"input":"q","tags":[1]}', { input: "input", tags: "tags" }))).toEqual(["Line 1: tags must be text."]);
  });
  test("stable keys are never repaired or reused", () => {
    const plan = csv("input,id\na,one\nb,Two\nc,\nd,one\ne,five", { input: "input", key: "id" });
    expect(plan.ready.map(item => item.case.key)).toEqual(["one", "five"]);
    expect(rejected(plan)).toEqual(["Line 3: stable key needs 1 to 64 lowercase letters, digits, dots, dashes or underscores, starting with a letter or digit.", "Line 4: stable key is empty.", "Line 5: repeats the stable key of line 2."]);
  });
  test("a repeated key is reported even when the first row was rejected", () => {
    const plan = csv("input,id\n,one\nb,one", { input: "input", key: "id" });
    expect(plan.ready).toEqual([]);
    expect(rejected(plan)).toEqual(["Line 2: input is empty.", "Line 3: repeats the stable key of line 2."]);
  });
  test("generated keys are distinct", () => {
    expect(csv('input\n"same\n1"\n"same\n2"\n"same\n3"').ready.map(item => item.case.key)).toEqual(["same", "same-2", "same-3"]);
    expect(new Set(csv(`input\n${Array.from({ length: IMPORT_LIMITS.MAX_ROWS }, (_, index) => `"same\n${index}"`).join("\n")}`).ready.map(item => item.case.key)).size).toBe(IMPORT_LIMITS.MAX_ROWS);
  });
  test("a line that repeats another one is listed, and one that differs in anything is not", () => {
    const plan = csv("input,want,tag\na,b,x\na,b,x\na,c,x\na,b,y\na,b,x", { input: "input", expectedAnswer: "want", tags: "tag" });
    expect(plan.ready.map(item => item.line)).toEqual([2, 4, 5]);
    expect(rejected(plan)).toEqual(["Line 3: repeats line 2, so the same case would count twice.", "Line 6: repeats line 2, so the same case would count twice."]);
    expect(csv("input,id\na,one\na,two", { input: "input", key: "id" }).ready).toHaveLength(2);
    expect(csv("input,name\na,one\na,two", { input: "input", name: "name" }).ready).toHaveLength(2);
    const lines = (...rows: string[]) => jsonl(rows.join("\n"), { input: "input", expectedAnswer: "want", tags: "tags" }).ready.map(item => item.line);
    expect(lines('{"input":"q","want":{"a":1,"b":2},"tags":["x","y"]}', '{"input":"q","want":{"b":2,"a":1},"tags":["y","x"]}')).toEqual([1]);
    expect(lines('{"input":"q","want":{"a":1},"tags":[]}', '{"input":"q","want":"{\\"a\\":1}"}')).toEqual([1, 2]);
    const both = csv(`input,name\nq,${"n".repeat(129)}\nq,${"n".repeat(129)}`, { input: "input", name: "name" });
    expect(rejected(both).every(reason => reason.includes("at most 128"))).toBe(true);
  });
  test("numbers and very short answers are easy to find in a wrong reply", () => {
    for (const answer of ["4", "42", " 7 ", "-3.5", "1,200", "1e3", "no", "yes", "A", "true", "False"]) expect(isShortAnswer(answer)).toBe(true);
    for (const answer of ["4 days", "Oslo", "{\"a\":1}"]) expect(isShortAnswer(answer)).toBe(false);
  });
  test("cases join a dataset once, with their own keys or new ones", () => {
    const saved = (name: string, value: string, key?: string): DatasetCase => ({ id: name, name, input: name, sourceRunId: null, sourceSpanId: null, sourceOutput: null, tags: [], rules: [{ value, operation: "contains", kind: "output" }], sourceCapturedAt: null, sourceRedacted: false, sourceTruncated: false, sourceSnapshotVersion: null, ...(key ? { key } : {}) });
    const [one, two] = [fileCase("one", { input: "one", rules: [contains("x")] }), fileCase("two", { input: "two", rules: [contains("x")] })];
    expect(addToDataset([saved("one", "x")], [one, two], false)).toEqual({ added: [{ name: two.name, input: "two", rules: two.rules }], already: 1, older: 0, taken: [] });
    // Earlier imports saved the answer check in its old form.
    const imported = { ...one, expectedAnswer: "4", rules: [saysAnswer("4")] }, old = { ...saved("one", ""), expectedAnswer: "4", rules: [contains("4")] };
    expect(addToDataset([old], [imported], false)).toEqual({ added: [], already: 1, older: 1, taken: [] });
    expect(addToDataset([old, { ...old, id: "new", rules: imported.rules }], [imported], false)).toMatchObject({ already: 1, older: 0 });
    expect(addToDataset([{ ...old, rules: [contains("5")] }], [imported], false).added).toHaveLength(1);
    expect(addToDataset([saved("one", "changed")], [one], false)).toMatchObject({ added: [{ input: "one" }], already: 0 });
    expect(addToDataset([saved("other", "x", "zzz")], [one], true).added[0].key).toBe("one");
    expect(addToDataset([saved("other", "x", "one")], [one, two], true)).toMatchObject({ added: [{ key: "two" }], already: 0, taken: ["one"] });
    const answered = (text: string) => jsonl(`{"input":"s","want":${text}}`, { input: "input", expectedAnswer: "want" }).ready[0].case, { rules, expectedAnswer } = answered('{"a":"x","b":2}');
    for (const text of ['{"b":2,"a":"x"}', '{"a":"x", "b":2.0}']) for (const own of [true, false]) expect(addToDataset([{ ...saved("s", ""), rules, expectedAnswer, key: "s" }], [answered(text)], own)).toEqual({ added: [], already: 1, older: 0, taken: [] });
    expect(addToDataset([{ ...saved("s", ""), rules, expectedAnswer }], [answered('{"a":"x","b":3}')], false).added).toHaveLength(1);
    expect(addToDataset([saved("one", "x", "one")], [{ ...one, expectedAnswer: "new" }], false).added).toHaveLength(1);
    const many = Array.from({ length: 49 }, (_, index) => saved(`n${index}`, "x"));
    expect(addToDataset(many, [one], false).added).toHaveLength(1); expect(() => addToDataset(many, [one, two], false)).toThrow("has 49 cases and holds 50, so 2 more do not fit");
  });
  test("every row is either ready or listed with a reason", () => {
    const lines = Array.from({ length: 300 }, (_, index) => index % 7 === 0 ? "," : index % 5 === 0 ? "a,b,c" : `q${index},yes`);
    const table = readCaseFile(["input,want", ...lines].join("\n"), "csv"), plan = planImport(table, { input: "input", expectedAnswer: "want" }, shared, readers);
    expect([...plan.ready, ...plan.rejected].map(item => item.line).sort((a, b) => a - b)).toEqual(lines.map((_, index) => index + 2));
    expect(plan.rejected.map(item => item.line)).toEqual(plan.rejected.map(item => item.line).sort((a, b) => a - b));
  });
  test("a reason never repeats the cell", () => {
    const plan = csv(`input,name,id\nuse sk-${"proj"}-MARKER7890MARKER7890MARKER,n,a\nq,password=MARKER,b\nq,n,MARKER`, { input: "input", name: "name", key: "id" });
    expect(plan.ready).toEqual([]);
    expect(JSON.stringify(plan.rejected)).not.toContain("MARKER");
  });
  test("an unknown column or too many checks is refused before any row", () => {
    expect(() => csv("input\na", { input: "question" })).toThrow('no column named "question"');
    const rules = (count: number) => Array.from({ length: count }, () => contains("x")), match = { input: "input", expectedAnswer: "want" };
    expect(csv("input,want\na,yes", match, { containsExpectedAnswer: true, rules: rules(7) }).ready[0].case.rules).toHaveLength(8);
    expect(() => csv("input,want\na,yes", match, { containsExpectedAnswer: true, rules: rules(8) })).toThrow("8 checks");
    expect(csv("input,want\na,yes", match, { containsExpectedAnswer: false, rules: rules(8) }).ready[0].case.rules).toHaveLength(8);
  });
});

describe("limits and several datasets", () => {
  const rows = (count: number) => `input\n${Array.from({ length: count }, (_, index) => `q${index}`).join("\n")}`;
  test("rows and columns at, below and above", () => {
    for (const count of [IMPORT_LIMITS.MAX_ROWS - 1, IMPORT_LIMITS.MAX_ROWS]) expect(readCaseFile(rows(count), "csv").rows).toHaveLength(count);
    expect(() => readCaseFile(rows(IMPORT_LIMITS.MAX_ROWS + 1), "csv")).toThrow(expect.objectContaining({ status: 413 }));
    const lines = (count: number) => Array.from({ length: count }, () => '{"input":"q"}').join("\n");
    expect(readCaseFile(lines(IMPORT_LIMITS.MAX_ROWS), "jsonl").rows).toHaveLength(IMPORT_LIMITS.MAX_ROWS);
    expect(() => readCaseFile(lines(IMPORT_LIMITS.MAX_ROWS + 1), "jsonl")).toThrow(expect.objectContaining({ status: 413 }));
    const wide = (count: number) => [0, 1].map(row => Array.from({ length: count }, (_, index) => `c${row}-${index}`).join(",")).join("\n");
    for (const count of [63, 64]) expect(readCaseFile(wide(count), "csv").columns).toHaveLength(count);
    expect(() => readCaseFile(wide(65), "csv")).toThrow("64 columns");
    const object = (count: number) => JSON.stringify(Object.fromEntries(Array.from({ length: count }, (_, index) => [`c${index}`, ""])));
    for (const count of [63, 64]) expect(readCaseFile(object(count), "jsonl").columns).toHaveLength(count);
    // JSONL has no header, so the line that goes over is the one to name.
    expect(rejected(readCaseFile(`{"input":"a"}\n${object(65)}\n{"input":"b"}`, "jsonl"))).toEqual(["Line 2: has 65 fields, and a file can have at most 64."]);
    const table = readCaseFile(`${object(64)}\n{"input":"a"}\n${object(3)}`, "jsonl");
    expect(rejected(table)).toEqual(["Line 2: takes the file past 64 different fields."]);
    expect(table.columns).toHaveLength(64);
    expect(table.rows.map(row => row.line)).toEqual([1, 3]);
  });
  test("50 cases fit one dataset and 51 need two, with every case in exactly one", () => {
    const cases = (count: number) => Array.from({ length: count }, (_, index) => fileCase(`c${index}`));
    for (const [count, sizes] of [[1, [1]], [49, [49]], [50, [50]], [51, [50, 1]], [120, [50, 50, 20]]] as const) {
      const files = importDatasets("Refunds", cases(count), readers);
      expect(files.map(file => file.cases.length)).toEqual([...sizes]);
      expect(files.flatMap(file => file.cases)).toEqual(cases(count));
      expect(new Set(files.map(file => file.key)).size).toBe(files.length);
      for (const file of files) expect(readDatasetFile(formatDatasetFile(file), readers)).toEqual(file);
    }
    expect(importDatasets("Refunds", cases(51), readers).map(file => [file.key, file.name])).toEqual([["refunds-1", "Refunds (1 of 2)"], ["refunds-2", "Refunds (2 of 2)"]]);
    expect(importDatasets("Refunds", cases(1), readers)[0]).toMatchObject({ key: "refunds", name: "Refunds" });
    expect(() => importDatasets("Refunds", [], readers)).toThrow("no cases");
    expect(importDatasets("Refunds", cases(L.MAX_CASES * L.MAX_DATASETS), readers)).toHaveLength(L.MAX_DATASETS);
    expect(() => importDatasets("Refunds", cases(L.MAX_CASES * L.MAX_DATASETS + 1), readers)).toThrow("50 datasets");
  });
  test("a long name is shortened to make room for its part number", () => {
    const cases = (count: number) => Array.from({ length: count }, (_, index) => fileCase(`c${index}`)), names = (name: string, count = 51) => importDatasets(name, cases(count), readers).map(file => file.name);
    expect(names("n".repeat(119))).toEqual([`${"n".repeat(119)} (1 of 2)`, `${"n".repeat(119)} (2 of 2)`]);
    for (const length of [120, 127, 128]) expect(names("n".repeat(length))).toEqual([`${"n".repeat(118)}… (1 of 2)`, `${"n".repeat(118)}… (2 of 2)`]);
    expect(names("n".repeat(128), 50)).toEqual(["n".repeat(128)]);
    expect(names("n".repeat(128), 500).at(-1)).toBe(`${"n".repeat(116)}… (10 of 10)`);
    // Cutting an emoji in half would leave text that cannot be stored.
    for (const name of names("😀".repeat(64))) expect(!/\p{Cs}/u.test(name) && name.length <= 128).toBe(true);
    for (const count of [50, 51]) for (const name of ["n".repeat(129), " "]) expect(() => names(name, count)).toThrow("Dataset name");
  });
  test("large cases are split by size too, so every dataset can be saved", () => {
    const answer = '"'.repeat(2000), big = (count: number) => Array.from({ length: count }, (_, index) => fileCase(`c${index}`, { input: "\n".repeat(16384), expectedAnswer: '"'.repeat(4096), rules: [contains(answer), contains(answer)] }));
    const files = importDatasets("Refunds", big(50), readers);
    expect(files.length).toBeGreaterThan(1);
    expect(files.flatMap(file => file.cases)).toEqual(big(50));
    expect(files.map(file => file.name)).toEqual(files.map((_, index) => `Refunds (${index + 1} of ${files.length})`));
    for (const file of files) expect(readDatasetFile(formatDatasetFile(file), readers)).toEqual(file);
  });
  test("a file built to be slow is still read in one pass", () => {
    const size = IMPORT_LIMITS.MAX_BYTES - 16;
    expect(readCaseFile(`input\n"${'""'.repeat(size / 2)}"`, "csv").rows).toHaveLength(1);
    expect(() => readCaseFile(`input\n"${",\n".repeat(size / 2)}`, "csv")).toThrow("never closed");
    expect(() => readCaseFile("\n".repeat(size), "jsonl")).toThrow("empty");
    expect(readCaseFile("[".repeat(size), "jsonl").rejected).toHaveLength(1);
  });
});
