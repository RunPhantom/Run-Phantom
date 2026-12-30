import { expect, test } from "bun:test";
import { compareWithSchema } from "../src/evaluations/json-schema";

const order = { type: "object", required: ["orderId", "amount"], additionalProperties: false, properties: { orderId: { type: "string", minLength: 1 }, amount: { type: "number", exclusiveMinimum: 0, maximum: 500 }, currency: { enum: ["EUR", "USD"] },
  items: { type: "array", minItems: 1, items: { $ref: "#/$defs/item" } }, note: { anyOf: [{ type: "string" }, { type: "null" }] } }, $defs: { item: { type: "object", required: ["sku"], properties: { sku: { type: "string" }, count: { type: "integer" } } } } };
const fits = { orderId: "A1", amount: 12 };
const no = (...problems: string[]) => ({ fits: "no", problems });

test.each([
  ["a full input", { ...fits, currency: "EUR", items: [{ sku: "x", count: 2 }], note: null }, order, { fits: "yes" }],
  ["a missing field", { orderId: "A1" }, order, no("amount is missing")],
  ["an invented field", { ...fits, reason: "late" }, order, no("reason is not a declared field")],
  ["a wrong type", { ...fits, amount: "12" }, order, no("amount is text, but it has to be a number")],
  ["a value outside the list", { ...fits, currency: "eur" }, order, no("currency is not one of the allowed values")],
  ["a value at an open end", { ...fits, amount: 0 }, order, no("amount has to be above 0")],
  ["a value above the limit", { ...fits, amount: 501 }, order, no("amount is above 500")],
  ["a nested field behind a reference", { ...fits, items: [{ sku: "x" }, { count: 1.5 }] }, order, no("items[1].count is not a whole number", "items[1].sku is missing")],
  ["an optional value of a wrong type", { ...fits, note: 3 }, order, no("note is a number, but it has to be text")],
  ["an empty list", { ...fits, items: [] }, order, no("items has fewer than 1 entry")],
  ["more problems than anyone reads", { a: 1, b: 1, c: 1 }, order, no("a is not a declared field", "b is not a declared field", "3 more problems")],
  ["something that is no object", "A1", order, no("The input is text, but it has to be an object")],
  ["types in capitals, as Gemini writes them", { a: null }, { type: "OBJECT", properties: { a: { type: "STRING", nullable: true } } }, { fits: "yes" }],
  ["an old mark for an open end", { a: 5 }, { properties: { a: { type: "number", minimum: 5, exclusiveMinimum: true } } }, no("a has to be above 5")],
  ["a name that every object has", { constructor: 1 }, { type: "object", additionalProperties: false }, no("constructor is not a declared field")],
  ["a declaration without any rule", { a: 1 }, {}, { fits: "yes" }],
  ["fields that the declaration does not forbid", { a: 1 }, { type: "object", properties: {} }, { fits: "yes" }],
  ["two forms at once", 3, { oneOf: [{ type: "integer" }, { type: "number" }] }, no("The input fits more than one of the declared forms")],
])("compares %s", (_name, value, schema, verdict) => { expect(compareWithSchema(value, schema)).toEqual(verdict as ReturnType<typeof compareWithSchema>); });

test("what it cannot read leaves the answer open, and a certain problem still counts", () => {
  const pattern = { type: "object", required: ["b"], properties: { a: { type: "string", pattern: "^(a+)+$" } } };
  expect(compareWithSchema({ a: `${"a".repeat(60)}!`, b: 1 }, pattern)).toEqual({ fits: "unknown", reason: "The declared input uses “pattern”, which is not compared." });
  expect(compareWithSchema({ a: "a" }, pattern)).toEqual(no("b is missing") as never);
  for (const broken of ["[REDACTED]", null, 4, { type: "text" }, { type: [] }, { required: "a" }, { required: ["[REDACTED]"] }, { enum: "a" }, { properties: { a: "[REDACTED]" } }, { $ref: "#/$defs/none" }, { $ref: "https://example.com/a.json" }, { items: [], not: {} }, { maxProperties: "1" }])
    expect(compareWithSchema({ a: "a" }, broken).fits).toBe("unknown");
  expect(compareWithSchema({ a: "[REDACTED]" }, { properties: { a: { type: "number" } } }).fits).toBe("unknown");
});

test("a format that is not compared leaves the answer open, but only for text and numbers", () => {
  for (const [value, schema] of [["nobody", { type: "string", format: "email" }], ["yesterday", { type: "string", format: "date-time" }], ["7", { type: "string", format: "uuid" }], [9999999999999, { type: "integer", format: "int32" }],
    ["%%", { type: "string", contentEncoding: "base64" }], ["{", { type: "string", contentMediaType: "application/json" }], ["2026-12-30", { oneOf: [{ type: "string", format: "date" }, { type: "string", format: "email" }] }]] as const)
    expect(compareWithSchema({ to: value }, { properties: { to: schema } }).fits).toBe("unknown");
  expect(compareWithSchema({ to: "nobody" }, { properties: { to: { format: "email" } } })).toEqual({ fits: "unknown", reason: "The declared input uses “format”, which is not compared." });
  expect(compareWithSchema({ to: 7 }, { properties: { to: { type: "string", format: "email" } } })).toEqual(no("to is a number, but it has to be text") as never);
  expect(compareWithSchema({ to: null }, { properties: { to: { anyOf: [{ type: "string", format: "email" }, { type: "null" }] } } })).toEqual({ fits: "yes" });
  expect(compareWithSchema({ to: null }, { properties: { to: { type: "string", format: "email", nullable: true } } })).toEqual({ fits: "yes" });
});

test("a number that JavaScript cannot hold exactly is not compared", () => {
  const id = { properties: { id: { type: "integer", const: 9007199254740992 } } };
  expect(compareWithSchema(JSON.parse('{"id":9007199254740993}'), id).fits).toBe("unknown");
});

test("a mark on the field itself, as old schemas have it, is not read as optional", () => {
  const old = { type: "object", properties: { a: { type: "string", required: true }, b: { type: "string", required: false } } };
  expect(compareWithSchema({}, old).fits).toBe("unknown");
  expect(compareWithSchema({ a: "x" }, old)).toEqual({ fits: "yes" });
});

test("a reference in a part with an ID of its own is not looked up at the root", () => {
  const part = { $id: "https://example.com/item", $defs: { code: { type: "integer" } }, type: "object", properties: { code: { $ref: "#/$defs/code" } } };
  expect(compareWithSchema({ item: { code: "x" } }, { $defs: { code: { type: "string" } }, properties: { item: part } }).fits).toBe("unknown");
  expect(compareWithSchema({ item: { code: "x" } }, { $defs: { code: { type: "string" }, item: part }, properties: { item: { $ref: "#/$defs/item" } } }).fits).toBe("unknown");
  expect(compareWithSchema({ code: "x" }, { $id: "https://example.com/order", $defs: { code: { type: "string" } }, properties: { code: { $ref: "#/$defs/code" } } })).toEqual({ fits: "yes" });
  expect(compareWithSchema({ $id: 1 }, { properties: { $id: { type: "string" } } })).toEqual(no("$id is a number, but it has to be text") as never);
});

test("a declaration that points at itself ends", () => {
  expect(compareWithSchema({}, { $ref: "#" }).fits).toBe("unknown");
  const tree = { type: "object", properties: { next: { anyOf: [{ $ref: "#" }, { type: "null" }] } } };
  expect(compareWithSchema({ next: { next: null } }, tree)).toEqual({ fits: "yes" });
  const wide = { anyOf: Array.from({ length: 8 }, () => ({ $ref: "#" })) }, started = performance.now();
  expect(compareWithSchema({}, wide).fits).toBe("unknown");
  expect(performance.now() - started).toBeLessThan(2_000);
});
