import { EvaluationError, boundedText, expectation, isToolName } from "../validation-primitives";
import { isSensitiveKey } from "../../verification/redaction";

const MAX_PATH_CHARACTERS = 1024, MAX_PATH_SEGMENTS = 32;
const unsafe = new Set(["__proto__", "constructor", "prototype"]);

export function refuse(message: string): never { throw new EvaluationError(message); }

export function parseToolName(value: unknown): string {
  if (!isToolName(value)) return refuse("Tool names must be nonempty, unpadded single lines of at most 128 UTF-8 bytes");
  expectation(value);
  return value;
}
/** An own-property dot path. Only a source may use the empty path, which reads the whole value. */
export function parsePath(value: unknown, label: string, emptyAllowed: boolean): string {
  const path = boundedText(value, label, MAX_PATH_CHARACTERS, emptyAllowed);
  expectation(path);
  const names = path === "" ? [] : path.split(".");
  if (names.length > MAX_PATH_SEGMENTS || names.some(name => !name.trim() || unsafe.has(name) || isSensitiveKey(name))) {
    return refuse(`${label} contains an unsupported or credential-bearing segment`);
  }
  return path;
}
/** Options typed `true` are left out when off, so an unchanged rule keeps its hash. */
export function parseFlag(rule: Record<string, unknown>, name: string): boolean {
  if (!Object.hasOwn(rule, name)) return false;
  return rule[name] === true || refuse(`${name} must be true or left out`);
}
export function oneOf<const T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  return allowed.find(item => item === value) ?? refuse(`${label} must be one of ${allowed.join(", ")}`);
}
const MAX_SHOWN_BYTES = 80, encoder = new TextEncoder();
/**
 * A tool name or path as it appears in a reason. A saved reason keeps 512 characters and 700 bytes of JSON, and one
 * reason can hold four names, so a long name loses its middle here. Otherwise the end of the sentence would be cut, which
 * says what went wrong. The rule beside the result holds every name in full.
 */
export function shown(name: string): string {
  const size = (text: string) => encoder.encode(JSON.stringify(text)).byteLength - 2;
  if (size(name) <= MAX_SHOWN_BYTES) return name;
  const characters = [...name];
  let start = 0, end = characters.length, room = MAX_SHOWN_BYTES - size("…");
  for (;;) {
    const fromStart = start <= characters.length - end;
    room -= size(characters[fromStart ? start : end - 1]);
    if (room < 0) return `${characters.slice(0, start).join("")}…${characters.slice(end).join("")}`;
    if (fromStart) start++; else end--;
  }
}
export function plural(count: number, one: string, many = `${one}s`): string { return `${count} ${count === 1 ? one : many}`; }
export function boundsLabel({ min, max }: { min?: number; max?: number }): string {
  return min === undefined ? `at most ${max}` : max === undefined ? `at least ${min}` : `between ${min} and ${max}`;
}
