import { describe, expect, test } from "bun:test";
import type { JsonSource, Shape } from "../src/evaluations/protocol";
import { EvaluationError } from "../src/evaluations/validation-primitives";
import { SHAPE_LIMITS, shapeCheck } from "../src/evaluations/checks/shape";
import { MAX_SAMPLE_VALUES, draftShape } from "../src/evaluations/checks/shape-draft";
import { jsonResult, lostArguments, lostResult, randomFrom, replying, runWith, textResult, toolCall } from "./helpers/evaluation-w3-a";

const whole: JsonSource = { in: "responseJson", path: "" };
const parse = (shape: unknown, from: unknown = whole) => shapeCheck.parse({ kind: "shape", from, shape });
const check = (shape: Shape, value: unknown) => shapeCheck.evaluate({ kind: "shape", from: whole, shape }, replying(JSON.stringify(value)));
const text: Shape = { type: "string" }, amount: Shape = { type: "number" };
const nested = (depth: number): Shape => depth === 1 ? { type: "string" } : { type: "object", fields: { a: nested(depth - 1) } };
const wide = (nodes: number): Shape => ({ type: "object", fields: Object.fromEntries(Array.from({ length: nodes - 1 }, (_, index) => [`f${index}`, text])) });

describe("saving a shape check", () => {
  test("rebuilds the shape without adding empty options", () => {
    const shape: Shape = { type: "object", extra: "forbid", fields: {
      status: { type: "string", oneOf: ["ok", "pending"], nullable: true }, count: { type: "integer", optional: true }, anything: { type: "any" },
      items: { type: "array", minItems: 1, maxItems: 3, items: { type: "object", fields: { price: amount } } }, empty: { type: "null" }, flag: { type: "boolean" },
    } };
    const rule = parse(shape);
    expect(rule).toEqual({ kind: "shape", from: whole, shape });
    expect(JSON.parse(JSON.stringify(rule))).toEqual(rule);
    expect(shapeCheck.parse({ ...rule })).toEqual(rule);
    expect(parse(text, { in: "toolResult", tool: "refund", path: "a.b", calls: "last" })).toBeObject();
  });
  test("plain text has no shape, so a response source is refused", () => {
    expect(() => parse(text, { in: "response" })).toThrow(EvaluationError);
  });
  test("optional is accepted only on a field, so an absent root can never pass", () => {
    expect(() => parse({ type: "string", optional: true })).toThrow(/field/);
    expect(() => parse({ type: "array", items: { type: "string", optional: true } })).toThrow(/field/);
    expect(parse({ type: "object", fields: { a: { type: "string", optional: true } } })).toBeObject();
  });
  test("malformed shapes are refused", () => {
    for (const shape of [null, {}, "string", { type: "text" }, { type: "string", nullable: false }, { type: "string", nullable: null }, { type: "string", oneOf: [] }, { type: "string", oneOf: [1] }, { type: "integer", oneOf: [1.5] }, { type: "number", oneOf: ["1"] }, { type: "number", oneOf: [1, "x"] }, { type: "number", oneOf: ["x", 1] }, { type: "string", oneOf: ["x", null] }, { type: "any", oneOf: [1, {}] }, { type: "string", oneOf: [{}] },
      { type: "object" }, { type: "object", fields: [] }, { type: "object", fields: {}, extra: "allow" }, { type: "object", fields: {}, oneOf: [1] }, { type: "object", fields: { password: text } }, { type: "object", fields: { "": text } }, { type: "object", fields: JSON.parse('{"__proto__":{"type":"string"}}') as unknown },
      { type: "array" }, { type: "array", items: text, minItems: -1 }, { type: "array", items: text, maxItems: -1 }, { type: "array", items: text, minItems: 1.5 }, { type: "array", items: text, maxItems: 1.5 }, { type: "array", items: text, minItems: 3, maxItems: 2 }, { type: "array", items: text, fields: {} }, { type: "string", items: text }, { type: "string", description: "x" }]) {
      expect(() => parse(shape)).toThrow(EvaluationError);
    }
  });
  test("limits hold at, below and above their boundary", () => {
    expect(SHAPE_LIMITS).toMatchObject({ MAX_DEPTH: 8, MAX_NODES: 200 });
    for (const depth of [7, 8]) expect(parse(nested(depth))).toBeObject();
    expect(() => parse(nested(9))).toThrow(/8/);
    const lists = (depth: number): Shape => depth === 1 ? text : { type: "array", items: lists(depth - 1) }, mixed = (depth: number): Shape => depth === 1 ? text : depth % 2 ? { type: "array", items: mixed(depth - 1) } : { type: "object", fields: { a: mixed(depth - 1) } };
    for (const build of [lists, mixed]) {
      for (const depth of [7, 8]) expect(parse(build(depth)).shape).toEqual(build(depth));
      expect(() => parse(build(9))).toThrow(/8 levels/);
    }
    // The object and its nine lists of 20 parts take 181. Each field of text adds one.
    const spread = (more: number): Shape => ({ type: "object", fields: { ...Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`list${index}`, { type: "array", items: wide(19) }])), ...Object.fromEntries(Array.from({ length: more }, (_, index) => [`f${index}`, text])) } });
    for (const more of [18, 19]) expect(parse(spread(more))).toBeObject();
    expect(() => parse(spread(20))).toThrow(/200/);
    for (const nodes of [199, 200]) expect(parse(wide(nodes))).toBeObject();
    expect(() => parse(wide(201))).toThrow(/200/);
    const choices = (count: number) => ({ type: "integer", oneOf: Array.from({ length: count }, (_, index) => index) });
    for (const count of [SHAPE_LIMITS.MAX_CHOICES - 1, SHAPE_LIMITS.MAX_CHOICES]) expect(parse(choices(count))).toBeObject();
    expect(() => parse(choices(SHAPE_LIMITS.MAX_CHOICES + 1))).toThrow(EvaluationError);
    const sized = (characters: number): Shape => {
      const fields: Record<string, Shape> = {};
      for (let index = 0; index < 100; index++) fields[`${String(index).padStart(3, "0")}${"n".repeat(125)}`] = text;
      const shape = { type: "object" as const, fields, extra: "forbid" as const };
      let missing = characters - JSON.stringify(shape).length;
      for (const name of Object.keys(fields)) { const size = Math.min(1000, Math.max(0, missing - 13)); if (missing <= 0) break; fields[name] = { type: "string", oneOf: ["o".repeat(size)] }; missing = characters - JSON.stringify(shape).length; }
      return shape;
    };
    for (const characters of [SHAPE_LIMITS.MAX_CHARACTERS - 1, SHAPE_LIMITS.MAX_CHARACTERS]) {
      const shape = sized(characters);
      expect(JSON.stringify(shape).length).toBe(characters);
      expect(parse(shape)).toBeObject();
    }
    expect(() => parse(sized(SHAPE_LIMITS.MAX_CHARACTERS + 1))).toThrow(EvaluationError);
  });
});

describe("matching a shape", () => {
  const order: Shape = { type: "object", fields: { id: text, note: { type: "string", optional: true }, total: { type: "number", nullable: true }, items: { type: "array", items: { type: "object", fields: { price: amount } } } } };
  test("accepts the whole value and names the path of the first mismatch", () => {
    expect(check(order, { id: "a", total: null, items: [{ price: 1 }, { price: 2.5 }], extra: true }).status).toBe("pass");
    const table: Array<[unknown, string]> = [
      [{ total: 1, items: [] }, "id is missing"], [{ id: "a", items: [] }, "total is missing"], [{ id: "a", total: 1, items: [{ price: 1 }, { price: 1 }, { price: "9" }] }, "items[2].price is text. Expected a number"],
      [{ id: null, total: 1, items: [] }, "id is null. Expected text"], [{ id: "a", total: 1, items: {} }, "items is an object. Expected a list"], [{ id: "a", total: 1, items: [[]] }, "items[0] is a list. Expected an object"],
      [{ id: "a", total: 1, items: [], note: null }, "note is null. Expected text"], ["text", "The value is text. Expected an object"], [5, "The value is a number. Expected an object"], [null, "The value is null. Expected an object"],
    ];
    for (const [value, reason] of table) {
      const outcome = check(order, value);
      expect(outcome.status).toBe("fail");
      expect(outcome.reason).toContain(reason);
    }
    expect(check(order, { id: "a", total: 1, items: [{ price: "9" }] })).toMatchObject({ actual: "9", expected: "a number", spanIds: ["reply"] });
    expect(check(order, { id: "a", total: 1 })).toMatchObject({ actual: { id: "a", total: 1 }, expected: "a list" });
    expect(check(order, { id: "a", total: 1, items: [] })).toMatchObject({ status: "pass", expected: "an object" });
  });
  test("types follow JSON and never convert", () => {
    const accepts: Record<string, unknown[]> = { string: ["", "1"], number: [1, 1.5, -0], integer: [1, -3], boolean: [true, false], null: [null], any: ["1", 1.5, 1, true, null, [], {}] };
    const values = ["", "1", 1, 1.5, -0, -3, true, false, null, [], {}];
    for (const [type, good] of Object.entries(accepts)) for (const value of values) {
      const expected = type === "any" || good.some(item => Object.is(item, value)) || type === "number" && typeof value === "number" || type === "integer" && Number.isInteger(value);
      expect([type, value, check({ type } as Shape, value).status]).toEqual([type, value, expected ? "pass" : "fail"]);
    }
    expect(check({ type: "null", nullable: true }, null).status).toBe("pass");
    expect(check({ type: "integer" }, 1.5).reason).toBe("Response JSON: The value is not whole. Expected a whole number.");
    expect(check({ type: "integer" }, "1").reason).toBe("Response JSON: The value is text. Expected a whole number.");
    expect(check({ type: "string" }, 1.5).reason).toBe("Response JSON: The value is a number. Expected text.");
  });
  test("allowed values compare type and content", () => {
    const shape: Shape = { type: "any", oneOf: ["1", 2, null] };
    for (const [value, expected] of [["1", "pass"], [1, "fail"], [2, "pass"], ["2", "fail"], [null, "pass"], [false, "fail"]] as const) expect(check(shape, value).status).toBe(expected);
    expect(check({ type: "string", oneOf: ["ok"], nullable: true }, null).status).toBe("pass");
    expect(check({ type: "string", oneOf: ["ok"] }, "marker").reason).not.toContain("marker");
  });
  test("extra fields are allowed unless forbidden, and their names stay out of the reason", () => {
    const shape: Shape = { type: "object", fields: { data: { type: "object", fields: { id: text }, extra: "forbid" } } };
    expect(check(shape, { data: { id: "a" }, more: 1 }).status).toBe("pass");
    const outcome = check(shape, { data: { id: "a", "jane@example.com": 1 } });
    expect(outcome.status).toBe("fail");
    expect(outcome.reason).toContain("data has a field that is not in the shape");
    expect(outcome.reason).not.toContain("jane");
    expect(check({ type: "object", fields: {}, extra: "forbid" }, { a: 1 }).status).toBe("fail");
  });
  test("list bounds include their limit", () => {
    const shape: Shape = { type: "array", items: { type: "any" }, minItems: 1, maxItems: 2 };
    expect([0, 1, 2, 3].map(size => check(shape, Array(size).fill(1)).status)).toEqual(["fail", "pass", "pass", "fail"]);
    expect(check(shape, []).reason).toContain("has 0 entries. Expected at least 1");
    const two = parse({ type: "array", items: { type: "any" }, minItems: 2, maxItems: 2 }).shape;
    expect([1, 2, 3].map(size => check(two, Array(size).fill(1)).status)).toEqual(["fail", "pass", "fail"]);
  });
  test("a field inherited from Object is missing", () => {
    const anything: Shape = { type: "any" };
    expect(check({ type: "object", fields: { toString: anything } }, {}).status).toBe("fail");
  });
  test("evidence follows the same rules as a value check", () => {
    const from: JsonSource = { in: "toolResult", tool: "refund", path: "data", calls: "every" };
    const run = (...results: Array<ReturnType<typeof jsonResult> | undefined>) => runWith(results.map(result => toolCall("refund", {}, { result })));
    const status = (snapshot: ReturnType<typeof runWith>, source: JsonSource = from) => shapeCheck.evaluate({ kind: "shape", from: source, shape: text }, snapshot).status;
    expect(status(run(jsonResult({ data: "a" }), jsonResult({ data: "b" })))).toBe("pass");
    expect(status(run(jsonResult({ data: "a" }), jsonResult({ data: 1 })))).toBe("fail");
    expect(status(run(jsonResult({ data: "a" }), jsonResult({ date: "b" })))).toBe("fail");
    expect(status(run(jsonResult({ data: "a" }), lostResult("shed")))).toBe("inconclusive");
    expect(status(run(jsonResult({ data: "a" }), undefined))).toBe("inconclusive");
    expect(status(run())).toBe("fail");
    expect(status(run(textResult("a")))).toBe("fail");
    expect(status(run(textResult("a")), { ...from, path: "" })).toBe("pass");
    expect(status(runWith([toolCall("refund", {}, { arguments: lostArguments("invalid") })]), { ...from, in: "toolArgument" })).toBe("inconclusive");
    for (const [reply, expected] of [["not json", "fail"], ['{"data":"a","data":"b"}', "inconclusive"], ['{"data":"a","n":9007199254740993}', "inconclusive"]] as const) {
      expect(status(replying(reply), { in: "responseJson", path: "data" })).toBe(expected);
    }
    expect(status({ ...replying('{"data":"a"}'), complete: false }, { in: "responseJson", path: "data" })).toBe("inconclusive");
  });
});

describe("labels", () => {
  const label = (shape: Shape, from: JsonSource = whole) => shapeCheck.label({ kind: "shape", from, shape });
  test("say when an empty list is allowed", () => {
    const list: Shape = { type: "array", items: text };
    expect(label(list)).toContain("an empty list is allowed");
    expect(label({ ...list, minItems: 0 })).toContain("an empty list is allowed");
    expect(label({ ...list, minItems: 1 })).not.toContain("empty");
    expect(label({ type: "object", fields: { items: list, rows: { type: "array", items: { type: "object", fields: { tags: list } }, minItems: 1 } } })).toBe("Response JSON is an object with 2 fields (an empty list is allowed at items, rows[].tags)");
    expect(label(text, { in: "toolResult", tool: "refund", path: "status", calls: "any" })).toBe("At least one refund call: result status is text");
    expect(label({ type: "object", fields: { a: list, b: list, c: list } })).toEndWith("(an empty list is allowed at a, b, c)");
    expect(label({ type: "object", fields: Object.fromEntries(["a", "b", "c", "d", "e"].map(name => [name, list])) })).toContain("an empty list is allowed at a, b, c and 2 more");
  });
  test("the schema names the kind and the sources it accepts", () => {
    expect(shapeCheck).toMatchObject({ kind: "shape", version: "shape:2", schema: { type: "object", additionalProperties: false, required: ["kind", "from", "shape"] } });
    expect(JSON.stringify(shapeCheck.schema)).not.toContain('"response"');
  });
});

describe("drafting a shape from a sample", () => {
  const draft = (sample: unknown) => { const drafted = draftShape(sample); if (!drafted.ok) throw new Error(drafted.reason); return drafted; };
  test("records types, fields that come and go, and nulls", () => {
    expect(draft({ id: "a", total: 129, paid: true, items: [{ sku: "x", qty: 1 }, { sku: null, gift: false, qty: 1.5 }] })).toEqual({ ok: true, loosened: [], shape: { type: "object", fields: {
      id: { type: "string" }, total: { type: "number" }, paid: { type: "boolean" },
      items: { type: "array", items: { type: "object", fields: { sku: { type: "string", nullable: true }, qty: { type: "number" }, gift: { type: "boolean", optional: true } } } },
    } } });
  });
  test("says where the sample could not settle a type", () => {
    expect(draft({ a: null, b: [], c: [1, "x"] })).toEqual({ ok: true, loosened: ["a", "b[]", "c[]"], shape: { type: "object", fields: { a: { type: "any" }, b: { type: "array", items: { type: "any" } }, c: { type: "array", items: { type: "any" } } } } });
  });
  test("skips names that a rule may not hold and says so", () => {
    const sample = JSON.parse('{"__proto__":1,"constructor":1,"prototype":1,"password":"x","":1,"ok":1}') as unknown;
    expect(draft(sample)).toEqual({ ok: true, loosened: ["the value"], shape: { type: "object", fields: { ok: { type: "number" } } } });
  });
  test("stays inside the shape limits and still matches the sample", () => {
    const deep = (depth: number): unknown => depth === 1 ? { end: 1 } : { a: deep(depth - 1) };
    const samples = [deep(6), deep(7), deep(8), deep(30), JSON.parse("[".repeat(3000) + "]".repeat(3000)) as unknown, Object.fromEntries(Array.from({ length: 199 }, (_, index) => [`k${index}`, index])), Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`k${index}`, index])),
      { first: Object.fromEntries(Array.from({ length: 300 }, (_, index) => [`k${index}`, [index]])), last: "kept" }, Object.fromEntries(Array.from({ length: 199 }, (_, index) => [`${"name".repeat(30)}${index}`, [1]]))];
    const loosened = samples.map(sample => {
      const { shape, loosened } = draft(sample);
      expect(parse(shape).shape).toEqual(shape);
      expect(check(shape, sample).status).toBe("pass");
      return loosened.length > 0;
    });
    expect(loosened).toEqual([false, false, true, true, true, false, true, true, true]);
    expect(draft(samples[7]).shape).toMatchObject({ fields: { last: { type: "string" } } });
  });
  test("lists use up the depth limit like objects do", () => {
    const lists = (depth: number): unknown => depth === 1 ? 1 : [lists(depth - 1)];
    const drafts = [7, 8, 9].map(depth => { const { shape, loosened } = draft(lists(depth)); expect(parse(shape).shape).toEqual(shape); expect(check(shape, lists(depth)).status).toBe("pass"); return loosened; });
    expect(drafts).toEqual([[], [], ["[][][][][][][]"]]);
    const wrap = (levels: number, inner: unknown): unknown => levels === 0 ? inner : wrap(levels - 1, [inner]), nest = (levels: number, inner: unknown): unknown => levels === 0 ? inner : nest(levels - 1, { a: inner });
    for (const [sample, fits] of [[wrap(6, { a: 1 }), true], [wrap(7, { a: 1 }), false], [nest(6, [1]), true], [nest(7, [1]), false]] as const) {
      const { shape, loosened } = draft(sample);
      expect(parse(shape).shape).toEqual(shape);
      expect(check(shape, sample).status).toBe("pass");
      expect(loosened.length === 0).toBe(fits);
    }
    expect(draft({ a: { b: [{ c: [{ d: 1 }] }] } }).loosened).toEqual([]);
  });
  test("a drafted shape always parses and accepts its own sample", () => {
    const pick = randomFrom(99);
    const value = (depth: number): unknown => {
      const kind = pick(depth > 5 ? 5 : 7);
      if (kind === 5) return Array.from({ length: pick(4) }, () => value(depth + 1));
      if (kind === 6) return Object.fromEntries(Array.from({ length: pick(5) }, () => ["abcdefg"[pick(7)], value(depth + 1)]));
      return [null, pick(9), pick(9) / 10, "t".repeat(pick(3)), pick(2) === 0][kind];
    };
    for (let round = 0; round < 500; round++) {
      const sample = value(0), { shape } = draft(sample);
      expect(parse(shape).shape).toEqual(shape);
      expect(check(shape, sample).status).toBe("pass");
    }
  });
  test("notices the regressions a person would expect it to catch", () => {
    const { shape } = draft({ status: "ok", items: [{ price: 1 }] });
    for (const broken of [{ status: "ok" }, { status: null, items: [] }, { status: "ok", items: [{ price: "1" }] }, { status: "ok", items: [{}] }, []]) expect(check(shape, broken).status).toBe("fail");
  });
  test("a sample at the size limit is read and a larger one is refused with a reason", () => {
    for (const count of [MAX_SAMPLE_VALUES - 2, MAX_SAMPLE_VALUES - 1]) expect(draftShape(Array(count).fill(1)).ok).toBe(true);
    expect(draftShape(Array(MAX_SAMPLE_VALUES).fill(1))).toMatchObject({ ok: false, reason: expect.stringContaining("large") as unknown });
    for (const sample of [undefined, () => 1, NaN, 1n]) expect(draftShape(sample).ok).toBe(false);
  });
  test("the size limit counts the parts it leaves out", () => {
    const keys = (count: number, name: string) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`${name}${index}`, 1]));
    const deepest = (value: unknown) => { let sample = value; for (let depth = 1; depth < SHAPE_LIMITS.MAX_DEPTH; depth++) sample = [sample]; return sample; };
    const samples: Array<[(count: number) => unknown, number]> = [
      [count => keys(count, "password"), 1], [count => deepest(keys(count, "k")), SHAPE_LIMITS.MAX_DEPTH], [count => deepest(Array(count).fill(1)), SHAPE_LIMITS.MAX_DEPTH]];
    for (const [sample, containers] of samples) {
      const most = MAX_SAMPLE_VALUES - containers;
      expect([most - 1, most, most + 1].map(count => draftShape(sample(count)).ok)).toEqual([true, true, false]);
    }
  });
});
