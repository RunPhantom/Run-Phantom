import { sentences, isNegative, singular, words } from "./wording";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH = "(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)";
export type FigureKind = "id" | "date" | "time" | "number";
export interface Figure {
  kind: FigureKind; text: string; at: number;
  /** Every reading of an unclear figure. 03/04/2026 has two and 3:30 without am or pm has two. */
  days: Array<{ year: number | null; month: number; day: number }>;
  minutes: number[];
  number: number; decimals: number; percent: boolean;
}
const figure = (kind: FigureKind, text: string, at: number, rest: Partial<Figure> = {}): Figure => ({ kind, text, at, days: [], minutes: [], number: NaN, decimals: 0, percent: false, ...rest });

/** Finds IDs, dates, times and numbers. Each character belongs to one figure, so a date is not also three numbers. */
export function readFigures(text: string): Figure[] {
  const found: Figure[] = [];
  let left = text;
  const take = (pattern: RegExp, read: (match: RegExpExecArray) => Figure | null) => {
    left = left.replace(pattern, (...parts: unknown[]) => {
      const at = parts.findIndex((part, index) => index > 0 && typeof part === "number"), match = parts.slice(0, at) as unknown as RegExpExecArray;
      match.index = parts[at] as number;
      const item = read(match);
      if (item) found.push(item);
      return item ? " ".repeat(String(parts[0]).length) : String(parts[0]);
    });
  };
  const day = (year: string | undefined, month: number, date: string) => ({ year: year ? Number(year.length === 2 ? `20${year}` : year) : null, month, day: Number(date) });
  const real = (item: { month: number; day: number }) => item.month >= 1 && item.month <= 12 && item.day >= 1 && item.day <= 31;
  const month = (name: string) => MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;
  const dated = (match: RegExpExecArray, days: Figure["days"]) => days.some(real) ? figure("date", match[0].trim().replace(/[T,]$/, ""), match.index, { days: days.filter(real) }) : null;
  take(/\b(\d{4})-(\d{2})-(\d{2})(?!\d)T?/g, match => dated(match, [day(match[1], Number(match[2]), match[3])]));
  take(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s{1,3}(?:of\\s{1,3})?${MONTH}\\b\\.?(?:,?\\s{1,3}(\\d{4})\\b)?`, "gi"), match => dated(match, [day(match[3], month(match[2]), match[1])]));
  take(new RegExp(`\\b${MONTH}\\.?\\s{1,3}(\\d{1,2})(?:st|nd|rd|th)?\\b(?!:)(?:,?\\s{1,3}(\\d{4})\\b)?`, "gi"), match => dated(match, [day(match[3], month(match[1]), match[2])]));
  take(/\b(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})\b/g, match => dated(match, [day(match[3], Number(match[2]), match[1]), day(match[3], Number(match[1]), match[2])]));
  take(/\b(\d{1,2})(?::(\d{2}))(?::\d{2}(?:\.\d{1,9})?)?\s{0,2}([ap]\.?m\b\.?)?Z?|\b(\d{1,2})\s{0,2}([ap]\.?m\b)\.?/gi, match => {
    const hour = Number(match[1] ?? match[4]), minute = Number(match[2] ?? 0), half = (match[3] ?? match[5])?.[0].toLowerCase();
    if (hour > 24 || minute > 59 || half && (hour > 12 || hour < 1)) return null;
    const base = hour * 60 + minute;
    return figure("time", match[0].trim(), match.index, { minutes: half ? [hour % 12 * 60 + minute + (half === "p" ? 720 : 0)] : hour < 12 ? [base, base + 720] : [base] });
  });
  take(/(?<![\w-])(?=[\w-]*\d)(?=[\w-]*[A-Z])[A-Z][A-Z\d]*(?:[-_][A-Z\d]+)*(?![\w-])/g, match => {
    const digits = match[0].replace(/\D/g, "").length;
    // R32, A4 and CO2 are names of things and not references.
    return digits >= 3 || digits >= 2 && /[-_]/.test(match[0]) ? figure("id", match[0], match.index) : null;
  });
  // A list number is layout. It is taken out so that it is not compared.
  left = left.replace(/(?:^|\n)[ \t]{0,8}\d{1,2}[.)](?=\s)/g, all => " ".repeat(all.length));
  take(/(?<![\w.,-]|\d\s?[-–]\s?)(?:[$€£]\s?)?(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?(\s?%| percent\b)?(?!\.?\d|(?:st|nd|rd|th)\b)/g, match => {
    const number = Number(match[1].replace(/,/g, "") + (match[2] ?? ""));
    return Number.isFinite(number) ? figure("number", match[0].trim(), match.index, { number, decimals: Math.max(0, (match[2]?.length ?? 1) - 1), percent: !!match[3] }) : null;
  });
  return found.sort((a, b) => a.at - b.at);
}

export interface EvidenceStep { spanId: string; name: string; args: unknown; result: unknown }
export interface Leaf { spanId: string; tool: string; path: string; key: string; labels: ReadonlySet<string>; value: string | number | boolean | null; order: number }
const DULL = new Set("id ids name value number no num date time at on in of the a an and or to for by is are was has have be total status state type code count amount key ref reference item result data info detail details current currently new old note message description title text first last next min max from per".split(" "));
const stem = (word: string) => { const base = singular(word); return base.length > 5 ? base.replace(/(?:ing|ed|al|ment)$/, "") : base; };
export const labelWords = (text: string): string[] => words(text).map(stem);

const MAX_LEAVES = 4000, MAX_DEPTH = 12, MAX_COLUMN = 200;
export function leavesOf(steps: readonly EvidenceStep[]): Leaf[] {
  const out: Leaf[] = [];
  steps.forEach((step, order) => {
    const visit = (value: unknown, path: string, key: string, depth: number) => {
      if (out.length >= MAX_LEAVES || depth > MAX_DEPTH) return;
      if (Array.isArray(value)) value.forEach((item, index) => visit(item, `${path}[${index}]`, key, depth + 1));
      else if (value && typeof value === "object") for (const [name, item] of Object.entries(value)) visit(item, path ? `${path}.${name}` : name, name, depth + 1);
      else if (["string", "number", "boolean"].includes(typeof value) || value === null) {
        out.push({ spanId: step.spanId, tool: step.name, path, key, labels: new Set(labelWords(key).filter(word => !DULL.has(word))), value: value as Leaf["value"], order });
      }
    };
    visit(step.result, "", "", 0);
  });
  return out;
}

export const MAX_READ_CHARACTERS = 4_000_000;
export interface Known { /** Figures in the messages, the arguments and the results. The limits in the instructions are known, and nobody calculates with them. */ operands: number[]; text: string; figures: Figure[]; leaves: Leaf[]; steps: readonly EvidenceStep[] }
/** Everything the agent was shown in this run. */
export function gatherKnown(steps: readonly EvidenceStep[], messages: readonly string[], instructions: readonly string[]): Known {
  const data = [...messages, ...steps.flatMap(step => [step.args, step.result].map(value => typeof value === "string" ? value : JSON.stringify(value) ?? ""))].join("\n"), all = [...instructions, data].join("\n");
  // The caller refuses to compare this much, so there is no reason to read it.
  if (all.length > MAX_READ_CHARACTERS) return { operands: [], text: all, figures: [], leaves: [], steps };
  return { operands: [...new Set(readFigures(data).flatMap(item => item.kind === "number" ? [item.number] : []))], text: all, figures: readFigures(all), leaves: leavesOf(steps), steps };
}

const plain = (id: string) => id.toLowerCase().replace(/[^a-z\d]/g, "");
const family = (id: string) => /^[A-Za-z]+/.exec(id)?.[0].toUpperCase() ?? "";
const DAY = 86_400_000;
const sameDay = (a: Figure["days"][number], b: Figure["days"][number]) => a.month === b.month && a.day === b.day && (a.year === null || b.year === null || a.year === b.year);
const time = (day: Figure["days"][number], year: number) => Date.UTC(day.year ?? year, day.month - 1, day.day);
const close = (a: number, b: number, decimals: number) => Math.abs(a - b) <= .5 * 10 ** -decimals + 1e-9;

const ROUGHLY = /\b(?:about|around|roughly|approximately|approx|nearly|almost|over|under|more than|less than|just)\b|~/i;
const SHARE = /%|\b(?:percent|per|average|mean|times|half|third|quarter|double|ratio|share|each)\b/i;
/**
 * Whether a number can be worked out from the others in one or two ordinary steps. With enough numbers any value can be
 * reached somehow, so only steps that people take in a reply count: a unit, a total, a difference, a price times a
 * quantity, and a share when the sentence speaks of one.
 */
function derivable({ number: goal, decimals }: Figure, sentence: string, numbers: readonly number[], leaves: readonly Leaf[]): boolean {
  const slack = ROUGHLY.test(sentence) ? Math.abs(goal) * .05 : 0;
  const hit = (value: number) => Number.isFinite(value) && (close(value, goal, decimals) || Math.abs(value - goal) <= slack);
  if (numbers.some(value => [1, 100, .01, 1000, .001, 60, 1 / 60].some(unit => hit(value * unit)))) return true;
  const columns = new Map<string, number[]>();
  for (const { key, tool, order, value } of leaves) if (typeof value === "number") for (const column of [`${order}:${key}`, `${tool}:${key}`]) columns.set(column, [...columns.get(column) ?? [], value]);
  for (const column of columns.values()) {
    if (hit(column.length)) return true;
    if (column.length > MAX_COLUMN) { if (hit(column.reduce((sum, value) => sum + value, 0))) return true; continue; }
    // Any run of neighbours, because a reply may speak of three months out of twelve.
    for (let from = 0; from < column.length; from++) for (let to = from, sum = 0; to < column.length; to++) { sum += column[to]; if (to > from && (hit(sum) || hit(sum / (to - from + 1)))) return true; }
  }
  if (numbers.length > 200) return true;
  const share = SHARE.test(sentence);
  for (const [index, a] of numbers.entries()) for (const b of numbers.slice(index)) {
    if (hit(a + b) || hit(Math.abs(a - b)) || hit(a * b) || hit(a * b / 100) || hit(a * b / 1000)) return true;
    if (share && a && b && [a / b, b / a, 100 * a / b, 100 * b / a, 100 * (a - b) / b, 100 * (b - a) / a].some(value => hit(value) || hit(Math.abs(value)))) return true;
  }
  return false;
}

const NEXT_DAY = /\b(?:tomorrow|yesterday|(?:the )?(?:day|night) (?:before|after)|next day|previous day)\b/i;
/** Lengths of time that the run mentions, so that "due three weeks later" can be told from a wrong date. Other numbers are no lengths. */
function durations({ text, leaves }: Known): { days: ReadonlySet<number>; minutes: ReadonlySet<number> } {
  const days = new Set<number>(), minutes = new Set<number>();
  const add = (count: number, unit: string) => {
    if (/^(?:day|night)/.test(unit)) days.add(count);
    else if (unit.startsWith("week") || unit.startsWith("fortnight")) days.add(count * (unit.startsWith("week") ? 7 : 14));
    else if (unit.startsWith("month")) for (const length of [28, 29, 30, 31]) days.add(Math.round(count * length));
    else if (unit.startsWith("hour")) minutes.add(count * 60); else if (unit.startsWith("min")) minutes.add(count);
  };
  for (const [, count, unit] of text.matchAll(/\b(\d{1,3})[\s-]*(days?|nights?|weeks?|months?|hours?|min(?:ute)?s?)\b/gi)) add(Number(count), unit.toLowerCase());
  for (const { key, value } of leaves) if (typeof value === "number") for (const unit of words(key)) add(value, unit);
  return { days, minutes };
}

export interface Mismatch { kind: FigureKind | "state"; said: string; figure: string; found: string; foundValue: Leaf["value"]; spanId: string; tool: string; path: string }
/** A reply with more figures than this is a table, and the first ones show whether it can be trusted. */
const MAX_FIGURES = 300;
const REFERENCE = /\b(?:reference|ref|confirmation|booking|reservation|ticket|request|hold|order|case|tracking|receipt|transaction|loan|appointment|job)\b/i;
const MAX_MISMATCHES = 6;

/**
 * Figures in a reply that disagree with what the tools returned. A figure counts only when it appears nowhere in the run,
 * cannot be worked out from what does, and a tool returned another value of the same kind under a name the sentence uses.
 */
export function compareFigures(reply: string, known: Known): Mismatch[] {
  const out: Mismatch[] = [], { operands } = known, stated = new Set(known.figures.map(item => item.number));
  const knownDays = [...new Map(known.figures.flatMap(item => item.days).map(day => [`${day.year}-${day.month}-${day.day}`, day])).values()], knownMinutes = new Set(known.figures.flatMap(item => item.minutes));
  const ids = known.figures.filter(item => item.kind === "id"), flat = plain(known.text);
  const years = knownDays.flatMap(day => day.year ?? []), year = years.length ? Math.max(...years) : new Date().getUTCFullYear();
  const terms = durations(known);
  const said = sentences(reply).flatMap(sentence => { const spoken = new Set(labelWords(sentence)); return readFigures(sentence).map(item => ({ sentence, spoken, item })); });
  for (const { sentence, spoken, item } of said.slice(0, MAX_FIGURES)) {
    if (out.length >= MAX_MISMATCHES) return out;
    const labelled = (reads: (leaf: Leaf) => boolean): Leaf | undefined => known.leaves.filter(leaf => reads(leaf) && [...leaf.labels].some(label => spoken.has(label)))
      .sort((a, b) => [...b.labels].filter(label => spoken.has(label)).length - [...a.labels].filter(label => spoken.has(label)).length || b.order - a.order)[0];
    const report = (leaf: Leaf | undefined) => { if (leaf) out.push({ kind: item.kind, said: sentence, figure: item.text, found: `${leaf.path || leaf.tool}: ${String(leaf.value)}`, foundValue: leaf.value, spanId: leaf.spanId, tool: leaf.tool, path: leaf.path }); };
    if (item.kind === "id") {
      if (flat.includes(plain(item.text))) continue;
      const alike = ids.filter(other => family(other.text) === family(item.text) && family(item.text) !== "");
      if (!alike.length && !REFERENCE.test(sentence)) continue;
      const holds = (leaf: Leaf) => typeof leaf.value === "string" && alike.some(other => (leaf.value as string).includes(other.text));
      report(labelled(holds) ?? known.leaves.filter(holds).at(-1));
    } else if (item.kind === "date") {
      if (item.days.some(day => knownDays.some(other => sameDay(day, other)))) continue;
      if (item.days.some(day => knownDays.some(other => { const gap = Math.abs(time(day, year) - time(other, year)) / DAY; return gap === 1 && NEXT_DAY.test(sentence) || terms.days.has(gap); }))) continue;
      report(labelled(leaf => typeof leaf.value === "string" && readFigures(leaf.value).some(other => other.kind === "date")));
    } else if (item.kind === "time") {
      if (item.minutes.some(minute => knownMinutes.has(minute) || [...terms.minutes].some(step => knownMinutes.has((minute - step + 1440) % 1440) || knownMinutes.has((minute + step) % 1440)))) continue;
      report(labelled(leaf => typeof leaf.value === "string" && readFigures(leaf.value).some(other => other.kind === "time")));
    } else {
      if (Number.isInteger(item.number) && item.number <= 3 && !item.percent || stated.has(item.number) || derivable(item, sentence, operands, known.leaves)) continue;
      report(labelled(leaf => typeof leaf.value === "number"));
    }
  }
  return out;
}

/** "It is available" against `available: false`, when every current answer under that name agrees. */
export function compareStates(reply: string, leaves: readonly Leaf[]): Mismatch[] {
  const out: Mismatch[] = [], byKey = new Map<string, Leaf[]>();
  for (const leaf of leaves) if (typeof leaf.value === "boolean" && leaf.key) byKey.set(leaf.key, [...byKey.get(leaf.key) ?? [], leaf]);
  for (const [key, list] of byKey) {
    if (new Set(list.map(leaf => leaf.value)).size > 1) continue;
    const value = list[0].value as boolean, name = words(key).filter(word => !["is", "has", "can", "was", "are"].includes(word));
    if (!name.length || name.some(word => ["not", "no", "non"].includes(word))) continue;
    const stated = new RegExp(`\\b(?:is|are|it['’]s|they['’]re)\\s+(not\\s+|no longer\\s+)?(?:currently\\s+|now\\s+|still\\s+|also\\s+)*(not\\s+)?${name.join("[\\s-]+")}\\b(?!\\s+(?:until|from|if|when|once|after|only))`, "i");
    for (const sentence of sentences(reply)) {
      const match = stated.exec(sentence);
      if (!match || /\?\s*$/.test(sentence) || /\b(?:if|once|when|unless|until|whether)\b/i.test(sentence)) continue;
      const denies = !!(match[1] || match[2]);
      if (denies !== value || !denies && isNegative(sentence)) continue;
      const leaf = list.at(-1)!;
      out.push({ kind: "state", said: sentence, figure: match[0], found: `${leaf.path}: ${value}`, foundValue: value, spanId: leaf.spanId, tool: leaf.tool, path: leaf.path });
      break;
    }
  }
  return out;
}
