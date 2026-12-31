import { sentences, isNegative, singular, words } from "./wording";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH = "(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)";
export type FigureKind = "id" | "date" | "time" | "number";
export interface Figure {
  kind: FigureKind; text: string; at: number;
  /** Every reading of an unclear figure. 03/04/2026 has two and 3:30 without am or pm has two. */
  days: Array<{ year: number | null; month: number; day: number }>;
  minutes: number[];
  /** 1.250 is a thousand and more in one country and a little over one in another. */
  numbers: number[];
  /** Half of the last digit that was written. 12.5 million may stand for 12,543,000. */
  tolerance: number;
  percent: boolean; money: boolean;
  /** A length of time such as "2 h 35 m", in minutes. */
  length: boolean;
  /** Written as a word, such as "third". */
  word: boolean;
}
const figure = (kind: FigureKind, text: string, at: number, rest: Partial<Figure> = {}): Figure => ({ kind, text, at, days: [], minutes: [], numbers: [], tolerance: 0, percent: false, money: false, length: false, word: false, ...rest });
const SCALES: Readonly<Record<string, number>> = { k: 1e3, thousand: 1e3, m: 1e6, mn: 1e6, million: 1e6, bn: 1e9, b: 1e9, billion: 1e9, t: 1e12, tn: 1e12, trn: 1e12, trillion: 1e12 };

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
  take(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th|\\.)?\\s{1,3}(?:of\\s{1,3})?${MONTH}\\b\\.?(?:,?\\s{1,3}(\\d{4})\\b)?`, "gi"), match => dated(match, [day(match[3], month(match[2]), match[1])]));
  take(new RegExp(`\\b${MONTH}\\.?\\s{1,3}(\\d{1,2})(?:st|nd|rd|th)?\\b(?!:)(?:,?\\s{1,3}(\\d{4})\\b)?`, "gi"), match => dated(match, [day(match[3], month(match[1]), match[2])]));
  take(/\b(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})\b/g, match => dated(match, [day(match[3], Number(match[2]), match[1]), day(match[3], Number(match[1]), match[2])]));
  // `PT2H35M`, "2 h 35 m" and "2 hours and 35 minutes".
  take(/\b(?:PT)?(?:(\d{1,3})\s?d(?:ays?)?[\s,]{0,2}(?:and\s)?)?(\d{1,3})\s?h(?:(?:ou)?rs?)?[\s,]{0,2}(?:and\s)?(\d{1,2})\s?m(?:in(?:ute)?s?)?\b/gi, match => {
    const minutes = Number(match[1] ?? 0) * 1440 + Number(match[2]) * 60 + Number(match[3]);
    return figure("number", match[0].trim(), match.index, { numbers: [minutes], tolerance: .5, length: true });
  });
  take(/\b(\d{1,2})(?::(\d{2}))(?::\d{2}(?:\.\d{1,9})?)?\s{0,2}([ap]\.?m\b\.?)?Z?|\b(\d{1,2})\s{0,2}([ap]\.?m\b)\.?|\b(\d{1,2})\s{0,2}(?:o['’]clock|Uhr)\b/gi, match => {
    const hour = Number(match[1] ?? match[4] ?? match[6]), minute = Number(match[2] ?? 0), half = (match[3] ?? match[5])?.[0].toLowerCase();
    if (hour > 24 || minute > 59 || half && (hour > 12 || hour < 1)) return null;
    const base = hour * 60 + minute;
    return figure("time", match[0].trim().replace(/(?<=[ap])\.?m\.$/i, "m"), match.index, { minutes: half ? [hour % 12 * 60 + minute + (half === "p" ? 720 : 0)] : hour < 12 ? [base, base + 720] : [base] });
  });
  take(/(?<![\w-])(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[A-Za-z\d]+(?:[-_][A-Za-z\d]+)*(?![\w-])/g, match => {
    const digits = match[0].replace(/\D/g, "").length, upper = /^[A-Z][A-Z\d_-]*$/.test(match[0]);
    // R32, A4 and CO2 are names of things and not references, and 250ml and 3rd are amounts.
    if (/^\d+[A-Za-z]{1,3}$/.test(match[0])) return null;
    return digits >= 3 || digits >= 2 && (upper ? /[-_]/ : /_/).test(match[0]) ? figure("id", match[0], match.index) : null;
  });
  // A list number is layout. It is taken out so that it is not compared.
  left = left.replace(/(?:^|\n)[ \t]{0,8}\d{1,2}[.)](?=\s)/g, all => " ".repeat(all.length));
  const NUMBER = /(?<![\w.,-]|\d\s?[-–]\s?)(?:(?<=[\s:([]|^)[-−](?=[$€£¥\d]))?([$€£¥]\s?)?(\d{1,3}(?:[.,\u00a0\u202f ]\d{3})+(?!\d)|\d+)([.,]\d+)?(?:(\s?%| percent\b)|([kKMBT]|m(?=\b)|\s?(?:mn|bn|tn|trn|thousand|million|billion|trillion))\b)?(\s?(?:[€£$¥]|(?:EUR|USD|GBP|euros?|dollars?|pounds?|cents?|pence)\b))?(?![.,]?\d|(?:st|nd|rd|th)\b)/gi;
  // The sign is dropped on both sides: 79.4 below zero, -79.4, and a change of -2 told as "2 fewer".
  take(NUMBER, match => {
    const [, sign, whole, rest = "", percent, scale, unit] = match, factor = scale === "m" && !sign ? 1 : SCALES[scale?.trim().toLowerCase() ?? ""] ?? 1, readings = new Set<number>(), places = Math.max(0, rest.length - 1);
    // "5T" may be tonnes, teslas or terabytes. Only money leaves no doubt.
    if (scale?.toLowerCase() === "t" && !sign && !unit) return null;
    const separators = [...new Set(whole.replace(/\d/g, ""))];
    if (separators.length > 1 || rest && separators[0] === rest[0]) return null;
    const joined = whole.replace(/\D/g, "");
    // "3,4 and 5" is a list, and "12,50" is an amount.
    if (rest[0] === "," && places !== 2 && places !== 1) return null;
    readings.add(Number(`${joined}${rest ? `.${rest.slice(1)}` : ""}`));
    let tolerance = .5 * 10 ** -places;
    if (separators.length === 1 && !rest && whole.split(separators[0]).length === 2) {
      const parts = whole.split(separators[0]).map(Number);
      if (separators[0] === ".") readings.add(Number(`${parts[0]}.${whole.split(separators[0])[1]}`));
      // "5 100 ml bottles" is two numbers.
      if (separators[0] !== "." && separators[0] !== ",") parts.forEach(part => readings.add(part));
      if (separators[0] === ".") tolerance = .0005;
    }
    const numbers = [...readings].filter(Number.isFinite).map(value => value * factor);
    return numbers.length ? figure("number", match[0].trim(), match.index, { numbers, tolerance: tolerance * factor, percent: !!percent, money: !!(sign || unit) }) : null;
  });
  return found.sort((a, b) => a.at - b.at);
}

export interface EvidenceStep { spanId: string; name: string; args: unknown; result: unknown }
export interface Leaf { spanId: string; tool: string; path: string; key: string; labels: ReadonlySet<string>; value: string | number | boolean | null; order: number; /** A field beside a number that names its unit. */ unit?: unknown }
const DULL = new Set("id ids name value number no num date time at on in of the a an and or to for by is are was has have be total status state type code count amount key ref reference item result data info detail details current currently new old note message description title text first last next min max from per".split(" "));
const stem = (word: string) => { const base = singular(word); return base.length > 5 ? base.replace(/(?:ing|ed|al|ment)$/, "") : base; };
export const labelWords = (text: string): string[] => words(text).map(stem);
/** Different words for the same field. */
const SYNONYMS = [["price", "cost", "fee", "fare", "charge", "rate"], ["eta", "arrive", "arriv", "arrival", "deliver", "delivery", "expect"], ["depart", "departure", "leave"], ["temp", "temperature", "degree"], ["phone", "telephone", "call"], ["stock", "hand", "left", "remain", "available"], ["due", "deadline", "owe"], ["position", "queue", "place"], ["save", "sav", "saving"], ["start", "begin", "opens"], ["end", "finish", "until"]].map(group => new Set(group));
const heard = (sentence: string): Set<string> => { const own = new Set(labelWords(sentence)); for (const group of SYNONYMS) if ([...group].some(word => own.has(word))) for (const word of group) own.add(word); return own; };

const MAX_LEAVES = 4000, MAX_DEPTH = 12, MAX_COLUMN = 200;
export function leavesOf(steps: readonly EvidenceStep[]): Leaf[] {
  const out: Leaf[] = [];
  steps.forEach((step, order) => {
    const visit = (value: unknown, path: string, key: string, depth: number, unit?: unknown) => {
      if (out.length >= MAX_LEAVES || depth > MAX_DEPTH) return;
      if (Array.isArray(value)) value.forEach((item, index) => visit(item, `${path}[${index}]`, key, depth + 1));
      else if (value && typeof value === "object") {
        const beside = value as Record<string, unknown>;
        for (const [name, item] of Object.entries(value)) visit(item, path ? `${path}.${name}` : name, name, depth + 1, beside[`${name}_unit`] ?? beside[`${name}Unit`] ?? beside.unit ?? beside.units ?? beside.time_unit);
      } else if (["string", "number", "boolean"].includes(typeof value) || value === null) {
        out.push({ spanId: step.spanId, tool: step.name, path, key, labels: new Set(labelWords(key).filter(word => !DULL.has(word))), value: value as Leaf["value"], order, unit });
      }
    };
    visit(step.result, "", "", 0);
  });
  return out;
}

export const MAX_READ_CHARACTERS = 1_500_000;
export interface Known {
  /** Figures in the messages, the arguments and the results. The limits in the instructions are known, and nobody calculates with them. */
  operands: number[]; text: string; figures: Figure[]; leaves: Leaf[]; steps: readonly EvidenceStep[];
  /** What a reply may work out from a list: how long it is, its sums and averages, and row totals such as quantity times price. Sorted. */
  fromLists: Float64Array; longestList: number;
  /** Times of day whose zone is written with them, and whether the run speaks of time zones. */
  zoned: ReadonlySet<number>; speaksOfZones: boolean;
}
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const sorted = (values: Iterable<number>) => Float64Array.from(values).sort();
/** Whether a sorted list holds a value this close to the goal. */
function near(values: Float64Array, goal: number, slack: number): boolean {
  let low = 0, high = values.length;
  while (low < high) { const middle = (low + high) >> 1; if (values[middle] < goal - slack) low = middle + 1; else high = middle; }
  return low < values.length && values[low] <= goal + slack;
}
const MAX_DERIVED = 300_000;
function readLists(steps: readonly EvidenceStep[], leaves: readonly Leaf[]): Pick<Known, "fromLists" | "longestList"> {
  const derived = new Set<number>(), columns = new Map<string, number[]>();
  let longestList = 0, budget = 20_000;
  const visit = (value: unknown, depth: number) => {
    if (depth > MAX_DEPTH || --budget < 0) return;
    if (Array.isArray(value)) {
      longestList = Math.max(longestList, value.length);
      if (value.length) derived.add(value.length);
      if (value.length <= MAX_COLUMN && value.length > 1 && value.every(isObject)) {
        const keys = Object.keys(value[0]).filter(key => typeof value[0][key] === "number").slice(0, 8);
        keys.forEach((a, index) => { for (const b of keys.slice(index + 1)) derived.add(value.reduce((sum, row) => sum + Number(row[a] ?? 0) * Number(row[b] ?? 0), 0)); });
      }
      for (const item of value) visit(item, depth + 1);
    } else if (isObject(value)) for (const item of Object.values(value)) visit(item, depth + 1);
  };
  for (const step of steps) visit(step.result, 0);
  for (const { key, tool, order, value } of leaves) if (typeof value === "number") for (const name of [`${order}:${key}`, `${tool}:${key}`]) { const column = columns.get(name); if (column) column.push(value); else columns.set(name, [value]); }
  for (const column of columns.values()) {
    if (column.length > 1) derived.add(column.length);
    if (column.length > MAX_COLUMN || derived.size > MAX_DERIVED) { derived.add(column.reduce((sum, value) => sum + value, 0)); continue; }
    // Any run of neighbours, because a reply may speak of three months out of twelve.
    for (let from = 0; from < column.length; from++) for (let to = from, sum = 0; to < column.length; to++) { sum += column[to]; if (to > from) { derived.add(sum); derived.add(sum / (to - from + 1)); } }
  }
  return { fromLists: sorted([...derived].filter(Number.isFinite)), longestList };
}
const ZONED = /T(\d{2}):(\d{2})(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})/g;
const ZONE = /\b(?:UTC|GMT|[ECMP][SD]T|CES?T|BST|IST|JST|AE[SD]T|time ?zones?|(?:Eastern|Central|Mountain|Pacific|local|your|my|our) time|Eastern|(?:in|from) [A-Z][a-z]+(?: [A-Z][a-z]+)?|[A-Z][a-z]+ time)\b|\b(?:Europe|America|Asia|Africa|Australia|Pacific)\/[A-Z]/;
/** Numbers in a table with separators, where a comma does not belong to the number. */
const cells = (text: string): number[] => [...text.matchAll(/(?<=[,;|\t])[ ]?(\d{1,15}(?:\.\d{1,6})?)(?=[ ]?(?:[,;|\t\r\n"\\]|$))/g)].map(match => Number(match[1]));
/** Everything the agent was shown in this run. */
export function gatherKnown(steps: readonly EvidenceStep[], messages: readonly string[], instructions: readonly string[]): Known {
  const data = [...messages, ...steps.flatMap(step => [step.args, step.result].map(value => typeof value === "string" ? value : JSON.stringify(value) ?? ""))].join("\n"), all = [...instructions, data].join("\n");
  // The caller refuses to compare this much, so there is no reason to read it.
  if (all.length > MAX_READ_CHARACTERS) return { operands: [], text: all, figures: [], leaves: [], steps, fromLists: sorted([]), longestList: 0, zoned: new Set(), speaksOfZones: false };
  const leaves = leavesOf(steps), numeric = leaves.flatMap(leaf => typeof leaf.value === "number" ? [leaf.value] : []), figures = readFigures(all);
  const moments: number[] = [];
  for (const value of numeric) {
    const at = value >= 1e9 && value < 4e9 ? value * 1000 : value >= 1e12 && value < 4e12 ? value : null;
    // A moment as a number. The day depends on the reader's zone.
    if (at !== null) { const minute = Math.floor(at / 60_000) % 1440; moments.push(minute); figures.push(figure("time", String(value), 0, { minutes: [minute] })); }
    if (at !== null) figures.push(figure("date", String(value), 0, { days: [-DAY / 2, 0, DAY / 2].map(shift => new Date(at + shift)).map(date => ({ year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() })) }));
  }
  return { operands: [...new Set([...numeric.map(Math.abs), ...readFigures(data).flatMap(item => item.kind === "number" ? item.numbers : []), ...cells(data)])], text: all, figures, leaves, steps, ...readLists(steps, leaves),
    zoned: new Set([...moments, ...[...data.matchAll(ZONED)].map(match => Number(match[1]) * 60 + Number(match[2]))]), speaksOfZones: ZONE.test([...instructions, ...messages].join("\n").slice(0, 100_000)) };
}

const plain = (id: string) => id.toLowerCase().replace(/[^a-z\d]/g, "");
const family = (id: string) => /^[A-Za-z]+/.exec(id)?.[0].toUpperCase() ?? "";
const DAY = 86_400_000;
const sameDay = (a: Figure["days"][number], b: Figure["days"][number]) => a.month === b.month && a.day === b.day && (a.year === null || b.year === null || a.year === b.year);
const time = (day: Figure["days"][number], year: number) => Date.UTC(day.year ?? year, day.month - 1, day.day);

const ROUGHLY = /\b(?:about|around|roughly|approximately|approx|nearly|almost|over(?!\s+(?:the|a|\w+\s+(?:day|week|month|year|hour|minute)s?)\b)|under|more than|less than|just|some)\b|~/i;
const SHARE = /%|\b(?:percent|per|average|mean|median|times|half|third|quarter|double|ratio|share|each)\b/i;
/** The sentence speaks of a sum, a rest or a change, and not only of one field. */
const CALCULATES = /\b(?:total(?:s|ling)?|sum|altogether|together|combined|overall|both|all|left|remain(?:s|ing)?|after|before|includ(?:es|ing|ed)|exclud(?:es|ing|ed)|plus|minus|with|without|more|less|fewer|extra|save|saves|saving|savings|difference|discount(?:ed)?|reduced|off|increase[ds]?|decrease[ds]?|rise|rose|fell|drop(?:ped)?|short|over|under|than|per|each|average|annual(?:ly)?|year(?:ly)?|month(?:ly)?|week(?:ly)?|dai?ly|now|new|split|between|tax|vat|spare|enough|leaves|leaving|refund(?:ed|able)?)\b/i;
/** Units with a fixed factor. Each needs its word in the sentence, so that a chance product does not pass for a conversion. */
const UNITS: ReadonlyArray<{ word: RegExp; factors: readonly number[] }> = [
  { word: /./, factors: [1] },
  { word: /%|per ?cent|\bpence\b|\d\s?p\b|\bcents?\b/i, factors: [100, .01] },
  { word: /\bk[a-z]{1,3}\b|\bkilo|\bm[lgmsw]h?\b|milli|\bl\b|lit(?:re|er)|\bgrams?\b|\bg\b|met(?:re|er)|\bm\b|tonnes?|\bt\b|\bwh?\b|watt|second|\bms\b|\bµ|\bul\b/i, factors: [1000, .001, 1e6, 1e-6] },
  { word: /hour|min(?:ute)?s?\b|second|\bh\b|\d\s?(?:h|m|s|hrs?|secs?)\b/i, factors: [60, 1 / 60, 3600, 1 / 3600, 1 / 3_600_000, 1 / 60_000] },
  { word: /year|annual|month|age|old/i, factors: [12, 1 / 12, 365, 1 / 365, 1 / 365.25, 30, 1 / 30, 52, 1 / 52] },
  { word: /week|fortnight|day|hour|night/i, factors: [7, 1 / 7, 24, 1 / 24, 5, 1 / 5, 1 / 1440, 1 / 86_400] },
  { word: /[kmgt]i?b\b|byte/i, factors: [1024, 1024 ** 2, 1024 ** 3, 1024 ** 4, 1e6, 1e9, 1e12].flatMap(unit => [unit, 1 / unit]) },
  { word: /\bmi(?:les?)?\b|\bmph\b|\bkm|kilomet/i, factors: [1.609344, 1 / 1.609344, 1.609344 / 1000, 1 / 1609.344] },
  { word: /\bm\/s\b|met(?:re|er)s? per second|km\/h|kph|knots?/i, factors: [3.6, 1 / 3.6, 1.852, 1 / 1.852, 2.236936, 1 / 2.236936] },
  { word: /\b(?:kg|kilos?|lbs?|pounds?|ounces?|oz|stones?|grams?|g)\b/i, factors: [2.204623, 1 / 2.204623, 28.34952, 1 / 28.34952, 6.350293, 1 / 6.350293] },
  { word: /\b(?:cm|inch(?:es)?|in|feet|foot|ft|yards?|met(?:re|er)s?|m)\b|["″′]/i, factors: [2.54, 1 / 2.54, .3048, 1 / .3048, .9144, 1 / .9144] },
  { word: /lit(?:re|er)s?|gallons?|pints?|\bl\b|\bml\b/i, factors: [4.54609, 1 / 4.54609, 3.785412, 1 / 3.785412, .568261, 1 / .568261] },
];
const DEGREES = /°|degree|temperature|fahrenheit|celsius|\d\s?[CF]\b/i;

interface Goal { item: Figure; sentence: string }
const slackOf = ({ item, sentence }: Goal, goal: number) => Math.max(item.tolerance + 1e-9 + Math.abs(goal) * 1e-12, ROUGHLY.test(sentence) ? Math.abs(goal) * .05 : 0);
const matcher = (goal: Goal) => { const wanted = goal.item.numbers.map(value => [value, slackOf(goal, value)]); return (value: number) => wanted.some(([number, slack]) => Math.abs(value - number) <= slack); };
/** The same amount in the same or another unit. The numbers are sorted. */
function sameAmount(goal: Goal, numbers: Float64Array): boolean {
  const sentence = goal.item.length ? "minutes" : goal.sentence, factors = UNITS.filter(unit => unit.word.test(sentence)).flatMap(unit => unit.factors), degrees = DEGREES.test(sentence);
  // Many services keep money in the smaller unit: 1490 is 14.90.
  if (goal.item.money) factors.push(.01);
  return goal.item.numbers.some(value => { const slack = slackOf(goal, value); return factors.some(factor => near(numbers, value / factor, slack / factor)) || degrees && (near(numbers, (value - 32) * 5 / 9, slack * 5 / 9) || near(numbers, value * 9 / 5 + 32, slack * 9 / 5)); });
}
/** A count, a sum or an average over values that stand under one name. */
const fromColumns = (goal: Goal, { fromLists }: Known): boolean => goal.item.numbers.some(value => near(fromLists, value, slackOf(goal, value)));
/**
 * One or two ordinary steps with any two values. With enough numbers any value can be reached somehow, so only steps that
 * people take in a reply count: a total, a difference, a price times a quantity, a percentage added or taken off, and a
 * share when the sentence speaks of one.
 */
function fromPairs(goal: Goal, operands: readonly number[]): boolean {
  const hit = matcher(goal), { sentence, item } = goal, calculates = CALCULATES.test(sentence);
  // A quantity may be named only here: "4 nights plus the flight is 957". Other figures of the sentence would vouch for each other.
  const numbers = calculates ? [...new Set([...operands, ...readFigures(sentence).filter(other => other.at !== item.at && other.kind === "number" && !other.money).flatMap(other => other.numbers.filter(value => Number.isInteger(value) && value <= 100)), ...[...sentence.matchAll(SPELLED)].map(match => spelled(match[0].toLowerCase()))])] : operands;
  // A price times a quantity with something added. For plain counts, three free values reach too much.
  const share = SHARE.test(sentence), priced = item.money || /\b(?:plus|minus|fee|cost|price)\b/i.test(sentence);
  for (const [index, a] of numbers.entries()) for (const b of numbers.slice(index)) {
    if (hit(a + b) || hit(Math.abs(a - b)) || hit(a * b) || hit(a * b / 100) || hit(a * b / 1000)) return true;
    for (const [whole, rate] of [[a, b], [b, a]]) {
      const part = rate > 0 && rate < 1 ? rate : rate >= 1 && rate <= 100 ? rate / 100 : null;
      if (part !== null && (hit(whole * (1 + part)) || hit(whole * (1 - part)))) return true;
    }
    if (share && a && b && [a / b, b / a, 100 * a / b, 100 * b / a, 100 * (a - b) / b, 100 * (b - a) / a].some(value => hit(value) || hit(Math.abs(value)))) return true;
    if (calculates && numbers.length <= 40 && numbers.some(c => c !== a && c !== b && (priced && (hit(a * b + c) || hit(a * b - c)) || hit(a + b + c) || hit(a - b - c) || hit(b - a - c)))) return true;
  }
  return false;
}
/** A temperature or a balance below zero, told without its sign, is another value. */
const MAY_BE_NEGATIVE = /temp|balance|degree/i, COLD = /[-−]\s?[$€£]?\d|\b(?:minus|below|negative|under|overdrawn|owe[sd]?|debt|freez\w*)\b/i;
/** With more operands than this, some pair reaches almost any value, and trying them all proves nothing. */
const MAX_OPERANDS = 200;
/** Pairs tried for one reply. Past this, the remaining figures are named as not matched. */
const MAX_PAIRS = 1_500_000;
/** "One of them", "first of all" and "2nd edition" say nothing about an amount. */
const IDLE = /^\S+\s+(?:of (?:them|the|these|all|your|its)|all|edition|time|step|option|kinds?|types?|things?|ways?|parts?|classes|labs|people|more|other)\b/i;

const NEXT_DAY = /\b(?:tomorrow|yesterday|(?:the )?(?:day|night) (?:before|after)|next day|previous day)\b/i;
/** Another date or time than the one a tool returned may be meant. */
const SHIFTED = /\b(?:after|before|later|earlier|within|until|till|by|return(?:s|ed)?|ends?|ending|finish(?:es)?|expir(?:es|y)|from|plus|extend(?:ed)?|renew(?:ed|al)?|new|now|moved?|postponed|rescheduled|last(?:s|ing)?|for|then|check[- ]?out|arriv(?:e|es|al)|be there|leave)\b/i;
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

/** A length of time in seconds. `step` is its smallest unit, so "1 hour 5 minutes" has 60. */
interface Length { seconds: number; step: number; at: number; end: number }
const NEXT_PART = String.raw`(?:\*{0,2}\.?[^\S\n]?,?[^\S\n]?(?:and[^\S\n])?\*{0,2}(?=\d))?`, UNIT_SECONDS = [86_400, 3600, 60, 1];
const IN_UNITS = new RegExp(String.raw`(?<![\w.,:-])(?=\d)(?:(\d{1,3})[^\S\n]?(?:days?|d)${NEXT_PART})?(?:(\d{1,3})[^\S\n]?(?:hours?|hrs?|h)${NEXT_PART})?(?:(\d{1,4})[^\S\n]?(?:minutes?|mins?|m)${NEXT_PART})?(?:(\d{1,2}(?:\.\d{1,3})?)[^\S\n]?(?:seconds?|secs?|s))?(?!\w)`, "gi");
/** Lengths told in two or more units, such as "6 minutes and 48 seconds" and "6m48s". 6:48 may be a time of day. */
const unitLengths = (text: string): Length[] => [...text.matchAll(IN_UNITS)].flatMap(match => {
  const parts = match.slice(1, 5).flatMap((part, index) => part === undefined ? [] : [{ count: Number(part), unit: UNIT_SECONDS[index] }]);
  return parts.length < 2 ? [] : [{ seconds: parts.reduce((sum, { count, unit }) => sum + count * unit, 0), step: parts.at(-1)!.unit, at: match.index, end: match.index + match[0].length }];
}).slice(0, MAX_FIGURES);
const KEY_UNITS: ReadonlyArray<readonly [RegExp, number]> = [[/^(?:ms|msecs?|millis|milliseconds?)$/i, .001], [/^(?:s|secs?|seconds?)$/i, 1], [/^(?:mins?|minutes?)$/i, 60], [/^(?:h|hrs?|hours?)$/i, 3600], [/^days?$/i, 86_400]];
const unitOf = (word: string) => KEY_UNITS.find(([pattern]) => pattern.test(word.trim()))?.[1];
const LASTS = /(?:^|_)(?:duration|length|runtime|elapsed|lasts?|took|takes|(?:total|run|running|play|playing|elapsed)_time)(?:_|$)/;
/** A recorded length in seconds, when its name or the unit beside it says so. The sign says early or late, and the reply says that in words. */
function recordedLength({ key, value, unit }: Leaf): number[] {
  const name = words(key), whole = name.join("_"), text = String(value).trim(), clock = LASTS.test(whole) ? /^(?:(\d{1,2}):)?(\d{1,3}):([0-5]\d)$/.exec(text) : null;
  if (clock) return [Number(clock[1] ?? 0) * 3600 + Number(clock[2]) * 60 + Number(clock[3])];
  if (!/^-?\d{1,12}(?:\.\d{1,9})?$/.test(text)) return [];
  // `min` alone is a minimum, and a price per minute is no length.
  const factor = (whole === "min" ? undefined : name.filter((_, index) => name[index - 1] !== "per").flatMap(word => unitOf(word) ?? []).at(-1)) ?? (typeof unit === "string" && (LASTS.test(whole) || /^(?:amount|value|quantity|time)$/.test(whole)) ? unitOf(unit) : undefined);
  return factor === undefined ? [] : [Math.abs(Number(text)) * factor];
}
/** With more lengths than this, some sum of two reaches almost anything. */
const MAX_SUMMED = 50;
/** Every length that a reply may repeat, with the sum and the difference of any two. Which thing it belongs to is not looked at. */
function knownLengths({ leaves, steps }: Known): Float64Array {
  const all = [...leaves, ...leavesOf(steps.map(step => ({ ...step, result: step.args })))].flatMap(recordedLength);
  return sorted(all.length > MAX_SUMMED ? all : [...all, ...all.flatMap((a, index) => all.slice(index + 1).flatMap(b => [a + b, Math.abs(a - b)]))]);
}
/** 408.9 seconds are told as 48 or as 49 seconds after the minute. */
const isKnownLength = ({ seconds, step }: Length, lengths: Float64Array): boolean => step === 1 ? near(lengths, seconds + .2499, .7499) : near(lengths, seconds, step / 2);

export interface Mismatch { kind: FigureKind | "state"; said: string; figure: string; found: string; foundValue: Leaf["value"]; spanId: string; tool: string; path: string; /** Said instead of the usual explanation. */ why?: string; /** The sentence is about this one field and nothing else. */ exact: boolean }
export interface Comparison { mismatches: Mismatch[]; /** Figures that the run does not contain, where nothing shows what the right one would be. */ unknown: string[] }
/** A reply with more figures than this is a table, and the first ones show whether it can be trusted. */
const MAX_FIGURES = 300;
const REFERENCE = /\b(?:reference|ref|confirmation|booking|reservation|ticket|request|hold|order|case|tracking|receipt|transaction|loan|appointment|job)\b/i;
const MAX_MISMATCHES = 6;
const IDENTIFIES = /(?:^|_|\b)(?:ids?|number|num|no|index|idx|week|page|year|code|phone|zip|postcode|lat|lng|lon|latitude|longitude|rank|position|timestamp|created_at|updated_at)$/i, isIdentifier = (key: string) => IDENTIFIES.test(words(key).join("_"));
const MONEY = /(?:price|cost|fee|fare|total|amount|charge|revenue|income|balance|subtotal|tax|salary|budget|deposit|saving|fine|due|owed|paid|debt|gbp|usd|eur)/i, NOT_MONEY = /(?:kwh|_kw|kg|_km|qty|quantity|count|day|hour|minute|week|month|percent|pct|stock|hand|seat|size|level|temp|page|room|score|rating|used|limit|left)/i, SHARES = /(?:percent|pct|rate|share|ratio|humid|level|discount|vat|tax|progress|complet|battery|usage|used|chance|probab|score|growth|margin)/i;
/** Ways of speaking that contain a number and state none. */
const IDIOM = /\b24\/7\b|\b\d{1,3}\/(?:5|10|100)\b|\bout of (?:5|10|100)\b|\btop \d{1,3}\b|\b(?:24|12|48)[- ]hours?\b|\b(?:step|option|part|section|chapter|version|line|question|tip) \d{1,3}\b|\b1 in \d+\b/gi;

/** A phone number, ISBN or barcode is one thing, however its digits are grouped. */
const GROUPED = /(?<![\w.,])\+?\(?\d[\d()]*(?:[ \u00a0-]\(?\d[\d()]*){1,8}(?![\w])/g, DATE_LIKE = /\d{4}-\d{2}-\d{2}/;
function withoutGrouped(sentence: string, digits: string): string {
  return sentence.replace(GROUPED, text => {
    const joined = text.replace(/\D/g, "");
    return joined.length >= 8 && !DATE_LIKE.test(text) && (digits.includes(joined) || digits.includes(joined.replace(/^0/, "")) || digits.includes(joined.slice(-9))) ? " ".repeat(text.length) : text;
  });
}
/** "The end of May 2027" and the hour in "between 9 and 11 am". */
const MONTH_YEAR = new RegExp(`(?<!\\d\\s{0,2})\\b${MONTH}\\.?,? (\\d{4})\\b`, "gi"), HOUR_SPAN = /\b(\d{1,2})(?=\s?(?:and|to|until|-|–)\s?\d{1,2}(?::\d{2})?\s?([ap])\.?m\b)/gi;
function withoutLooseTimes(sentence: string, days: ReadonlyArray<Figure["days"][number]>, minutes: ReadonlySet<number>): string {
  const blank = (text: string) => " ".repeat(text.length);
  return sentence.replace(MONTH_YEAR, (text, name: string, year: string) => days.some(day => day.year === Number(year) && MONTHS[day.month - 1] === name.slice(0, 3).toLowerCase()) ? blank(text) : text)
    .replace(HOUR_SPAN, text => [0, 720].some(shift => minutes.has(Number(text) % 12 * 60 + shift)) ? blank(text) : text);
}
const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"], ORDINALS = ["", "first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];
const SPELLED = new RegExp(`\\b(?:${[...NUMBER_WORDS.slice(2), ...ORDINALS.slice(2)].join("|")})\\b`, "gi"), spelled = (word: string) => Math.max(NUMBER_WORDS.indexOf(word), ORDINALS.indexOf(word));
const SHORT_CODE = /(?<![\w-])[A-Z]{1,3}-?\d{1,3}[A-Z]?(?![\w-])/g, ADDRESS = /\bhttps?:\/\/[^\s<>"')\]]+|\b[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,4}\b/g;
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"], WEEKDAY = "(Mon|Tues?|Wed(?:nes)?|Thu(?:rs)?|Fri|Sat(?:ur)?|Sun)(?:day)?";
/** The day of the week that a sentence gives for this date, when it is another than the calendar says. */
function wrongWeekday(sentence: string, item: Figure, known: ReadonlyArray<Figure["days"][number]>): { said: string; real: string } | null {
  const before = new RegExp(`\\b${WEEKDAY}[,.]?\\s+(?:the\\s+|\\()?$`, "i").exec(sentence.slice(0, item.at)), after = new RegExp(`^[\\s,]*(?:\\(|is a |on a )?${WEEKDAY}\\b`, "i").exec(sentence.slice(item.at + item.text.length)), found = before ?? after;
  const dates = item.days.flatMap(day => day.year !== null ? [day] : known.filter(other => other.year !== null && sameDay(day, other)));
  if (!found || !dates.length) return null;
  const real = dates.map(day => new Date(Date.UTC(day.year!, day.month - 1, day.day)).getUTCDay());
  return real.some(day => found[1].toLowerCase().startsWith(DAYS[day])) ? null : { said: `${found[0].trim().replace(/^[\s,(]+|[,(]+$/g, "")}`, real: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][real[0]] };
}
/** Advice and general knowledge give figures of their own, and a tool result does not make them wrong. */
const ADVISES = /\b(?:I['’]d|I would|suggest|recommend(?:ed)?|you (?:should|could|may want)|aim for|typical(?:ly)?|usual(?:ly)?|normal(?:ly)?|general(?:ly)?|most (?:people|homes|houses|schools|labs|libraries)|ideal(?:ly)?|as a rule|rule of thumb|for comparison|similar (?:homes|houses)|between .{1,24} and|buy|order (?:at least|about|another))\b/i;
/** "Older than 30 days" and "the 30-day window" state a rule, so no field has to hold the number. */
const LIMIT_BEFORE = /\b(?:(?:older|newer|more|less|fewer|longer|shorter|later|earlier|higher|lower|greater|larger|smaller) than|over|under|above|below|within|up to|at least|at most|past the|maximum of|minimum of|limit of) $/i, LIMIT_AFTER = /^[- ]?(?:\w+[- ])?(?:window|limit|period|policy|deadline|maximum|minimum|threshold|rule)\b/i;
/** `session.ts:112` and `session.ts#L112` name a line, which an agent may have counted itself. */
const PLACE_IN_FILE = /(?<=\w\.(?:[cm]?[jt]sx?|py|ipynb|rb|go|rs|java|kts?|swift|[ch](?:c|pp|xx)?|cs|php|scala|vue|svelte|sql|s?css|html?|json|ya?ml|toml|xml|mdx?|txt|log|csv|sh|tf|proto))(?::\d+(?:[:-]\d+)*|#L\d+(?:-L?\d+)?)/g;

/**
 * Figures in a reply that disagree with what the tools returned. A figure counts only when it appears nowhere in the run,
 * cannot be worked out from what does, and a tool returned another value of the same kind under a name the sentence uses,
 * which the reply gives nowhere. The rest are named as unknown, because general knowledge and a slip look alike.
 */
export function compareFigures(written: string, known: Known): Comparison {
  const reply = written.replace(PLACE_IN_FILE, all => " ".repeat(all.length));
  const mismatches: Mismatch[] = [], unknown: string[] = [], { operands, steps } = known;
  const knownDays = [...new Map(known.figures.flatMap(item => item.days).map(day => [`${day.year}-${day.month}-${day.day}`, day])).values()], knownMinutes = new Set(known.figures.flatMap(item => item.minutes));
  const stated = sorted(new Set([...known.figures.flatMap(item => item.numbers), ...operands])), ids = known.figures.filter(item => item.kind === "id");
  const years = knownDays.flatMap(day => day.year ?? []), year = years.length ? Math.max(...years) : new Date().getUTCFullYear();
  const longest = known.longestList, terms = durations(known), whole = readFigures(reply), lower = reply.toLowerCase(), keyCounts = new Map<string, number>();
  for (const leaf of known.leaves) keyCounts.set(leaf.key, (keyCounts.get(leaf.key) ?? 0) + 1);
  const digits = known.text.replace(/(?<=\d)[ \u00a0()-]+(?=\d)/g, ""), tokens = new Set((known.text.match(/[\p{L}\d]+(?:[-_.][\p{L}\d]+)*/gu) ?? []).map(plain));
  const spell = (sentence: string) => [...sentence.matchAll(SPELLED)].map(match => figure("number", match[0], match.index, { numbers: [spelled(match[0].toLowerCase())], word: true }));
  const lengths = unitLengths(reply).length ? knownLengths(known) : null;
  const said = sentences(reply).map(sentence => withoutLooseTimes(withoutGrouped(sentence, digits), knownDays, knownMinutes)).flatMap(sentence => {
    const spoken = heard(sentence), idioms = [...sentence.matchAll(IDIOM)].map(match => [match.index, match.index + match[0].length]), told = lengths ? unitLengths(sentence).filter(length => isKnownLength(length, lengths)) : [];
    return [...readFigures(sentence), ...spell(sentence)].filter(item => item.kind !== "number" || !idioms.some(([from, to]) => item.at >= from && item.at < to || item.at + item.text.length > from && item.at + item.text.length <= to)).map(item => ({ sentence, spoken, item, isLength: told.some(({ at, end }) => item.at >= at && item.at < end) }));
  });
  const readings = new Map<Leaf, Figure[]>(), figuresOf = (leaf: Leaf) => { if (!readings.has(leaf)) readings.set(leaf, typeof leaf.value === "string" ? leaf.value.length <= 500 ? readFigures(leaf.value) : [] : typeof leaf.value === "number" ? [figure("number", String(leaf.value), 0, { numbers: [Math.abs(leaf.value)] })] : []); return readings.get(leaf)!; };
  const amount = (leaf: Leaf): Figure | null => { const all = figuresOf(leaf); return all.length === 1 && all[0].kind === "number" && (typeof leaf.value === "number" || all[0].text === String(leaf.value).trim()) ? all[0] : null; };
  /** The reply gives this value somewhere, so another figure beside it is about something else. */
  const answers = new Map<Leaf, boolean>(), given = (leaf: Leaf): boolean => { if (!answers.has(leaf)) answers.set(leaf, isGiven(leaf)); return answers.get(leaf)!; };
  const isGiven = (leaf: Leaf): boolean => {
    const text = String(leaf.value).trim().toLowerCase();
    for (let at = text ? lower.indexOf(text) : -1; at >= 0; at = lower.indexOf(text, at + 1)) if (!/\w/.test(lower[at - 1] ?? " ") && !/\w/.test(lower[at + text.length] ?? " ")) return true;
    return figuresOf(leaf).some(own => whole.some(other => own.kind === "date" ? other.days.some(day => own.days.some(item => sameDay(day, item))) : own.kind === "time" ? other.minutes.some(minute => own.minutes.includes(minute)) : own.kind === "number" ? other.kind === "number" && own.numbers.some(value => sameAmount({ item: other, sentence: reply.slice(Math.max(0, other.at - 40), other.at + other.text.length + 40) }, sorted([value]))) : plain(other.text) === plain(own.text)));
  };
  /** One value out of a list would look like the right one, so the whole column is shown. */
  const evidence = (leaf: Leaf): string => {
    const column = known.leaves.filter(own => own.order === leaf.order && own.key === leaf.key);
    return column.length < 2 ? `${leaf.path || leaf.tool}: ${String(leaf.value)}` : `${leaf.path.replace(/\[\d+\]/g, "[]")}: ${column.slice(0, 12).map(own => String(own.value)).join(", ")}${column.length > 12 ? ", …" : ""}`;
  };
  const doubt = (text: string) => { if (!unknown.includes(text)) unknown.push(text); };
  // Values that are too short or too free in their form to call them wrong. When the run has another one of the kind, they are named.
  const codes = new Map<string, Set<string>>();
  for (const leaf of known.leaves) if (typeof leaf.value === "string" && leaf.value.length <= 200) for (const [code] of leaf.value.matchAll(SHORT_CODE)) { const kind = family(code); codes.set(kind, (codes.get(kind) ?? new Set()).add(plain(code))); }
  for (const [code] of reply.slice(0, 50_000).matchAll(SHORT_CODE)) if ((codes.has(family(code)) || steps.length > 0 && !known.leaves.length) && !tokens.has(plain(code))) doubt(code);
  if (known.leaves.some(leaf => typeof leaf.value === "string" && /https?:|@/.test(leaf.value))) for (const [address] of reply.slice(0, 50_000).matchAll(ADDRESS)) { const own = address.replace(/[.,;:!?]+$/, ""); if (!known.text.toLowerCase().includes(own.toLowerCase())) doubt(own); }
  // "£1,150 in five years. Minus the cost that leaves £670": the second sum starts from the first.
  const workedOut: number[] = [];
  let budget = MAX_PAIRS;
  for (const { sentence, spoken, item, isLength } of said.slice(0, MAX_FIGURES)) {
    if (mismatches.length >= MAX_MISMATCHES) break;
    const overlap = (leaf: Leaf) => [...leaf.labels].filter(label => spoken.has(label)).length;
    const labelled = (reads: (leaf: Leaf) => boolean, evenGiven = false): Leaf | undefined => known.leaves.filter(leaf => overlap(leaf) > 0 && reads(leaf)).sort((a, b) => overlap(b) / b.labels.size - overlap(a) / a.labels.size || overlap(b) - overlap(a) || b.order - a.order).find(leaf => evenGiven || !given(leaf));
    /** The sentence names this one field and nothing else, so its value should simply be repeated. */
    const direct = (leaf: Leaf | undefined): boolean => !!leaf && keyCounts.get(leaf.key) === 1 && overlap(leaf) === leaf.labels.size;
    const advises = item.kind === "number" && (ADVISES.test(sentence) || LIMIT_BEFORE.test(sentence.slice(Math.max(0, item.at - 20), item.at)) || LIMIT_AFTER.test(sentence.slice(item.at + item.text.length, item.at + item.text.length + 30)));
    const report = (leaf: Leaf | undefined, kind: Mismatch["kind"] = item.kind) => {
      if (isLength) return;
      if (leaf && !advises) mismatches.push({ kind, said: sentence, figure: item.text, found: evidence(leaf), foundValue: leaf.value, spanId: leaf.spanId, tool: leaf.tool, path: leaf.path, exact: direct(leaf) });
      else if (!unknown.includes(item.text)) unknown.push(item.text);
    };
    if (item.kind === "id") {
      const own = plain(item.text);
      // The beginning of a long ID is enough to recognise it. PO-1002 is no short form of PO-10023.
      if (tokens.has(own) || own.length >= 8 && [...tokens].some(token => token.length >= 16 && token.startsWith(own))) continue;
      const alike = ids.filter(other => family(other.text) === family(item.text) && family(item.text) !== "");
      const holds = (leaf: Leaf) => typeof leaf.value === "string" && alike.some(other => (leaf.value as string).includes(other.text));
      const only = (leaf: Leaf) => { const all = figuresOf(leaf); return all.length === 1 && all[0].kind === "id" && all[0].text === String(leaf.value).trim(); };
      report(alike.length ? labelled(holds) ?? known.leaves.filter(leaf => holds(leaf) && !given(leaf)).at(-1) : REFERENCE.test(sentence) ? labelled(only) : undefined);
    } else if (item.kind === "date") {
      const calendar = wrongWeekday(sentence, item, knownDays);
      if (calendar) {
        const leaf = [...known.leaves].reverse().find(own => figuresOf(own).some(other => other.days.some(day => item.days.some(mine => sameDay(mine, day)))));
        if (leaf) mismatches.push({ kind: "date", said: sentence, figure: `${calendar.said} ${item.text}`, found: `${leaf.path || leaf.tool}: ${String(leaf.value)}`, foundValue: leaf.value, spanId: leaf.spanId, tool: leaf.tool, path: leaf.path, exact: true, why: `${item.text} is a ${calendar.real}, and the reply says ${calendar.said}.` });
        else unknown.push(`${calendar.said} ${item.text}`);
        continue;
      }
      if (item.days.some(day => knownDays.some(other => sameDay(day, other)))) continue;
      const leaf = labelled(own => figuresOf(own).some(other => other.kind === "date")), gaps = item.days.flatMap(day => knownDays.map(other => Math.abs(time(day, year) - time(other, year)) / DAY));
      const zone = known.zoned.size > 0 && gaps.includes(1);
      if (gaps.includes(1) && (NEXT_DAY.test(sentence) || zone && (known.speaksOfZones || ZONE.test(sentence))) || gaps.some(gap => terms.days.has(gap)) && (!direct(leaf) || SHIFTED.test(sentence))) continue;
      report(zone ? undefined : leaf);
    } else if (item.kind === "time") {
      if (item.minutes.some(minute => knownMinutes.has(minute))) continue;
      const leaf = labelled(own => figuresOf(own).some(other => other.kind === "time"));
      if ((!direct(leaf) || SHIFTED.test(sentence)) && item.minutes.some(minute => [...terms.minutes].some(step => knownMinutes.has((minute - step + 1440) % 1440) || knownMinutes.has((minute + step) % 1440)))) continue;
      const zone = item.minutes.some(minute => [...known.zoned].some(other => { const gap = Math.abs(minute - other) % 1440; return gap % 30 === 0 && Math.min(gap, 1440 - gap) <= 14 * 60; }));
      if (zone && (known.speaksOfZones || ZONE.test(sentence))) continue;
      report(zone ? undefined : leaf);
    } else {
      const goal = { item, sentence };
      // "9.30" is a time as well as an amount.
      const clock = /^(\d{1,2})\.([0-5]\d)$/.exec(item.text), minute = clock ? Number(clock[1]) * 60 + Number(clock[2]) : NaN;
      if (knownMinutes.has(minute) || knownMinutes.has(minute + 720)) continue;
      const cold = COLD.test(sentence) ? undefined : labelled(own => typeof own.value === "number" && own.value < 0 && MAY_BE_NEGATIVE.test(own.key) && item.numbers.includes(-own.value), true);
      if (cold && !operands.some(value => value > 0 && item.numbers.includes(value) && !known.leaves.some(own => own.value === -value))) { report(cold); continue; }
      if (sameAmount(goal, stated)) continue;
      // Small numbers are everywhere in ordinary speech. One counts only where the sentence names a field that holds another number.
      if (item.word || item.numbers.every(value => Number.isInteger(value) && value <= 3) && !item.percent && !item.money && !item.length) {
        if (!fromColumns(goal, known) && !IDLE.test(sentence.slice(item.at)) && !/\b(?:first|last|next|past|previous|top|these|those|all)\s+$/i.test(sentence.slice(0, item.at)) && labelled(own => { const value = amount(own); return !!value && (!isIdentifier(own.key) || /(?:position|rank)$/i.test(own.key)) && !value.percent && !MONEY.test(own.key); }) && !isLength) doubt(item.text);
        continue;
      }
      // A reference made of digits. Two of them swapped is no matter of arithmetic.
      if (/^\d{5,}$/.test(item.text)) {
        const reference = labelled(leaf => /^\d{5,}$/.test(String(leaf.value)) && (typeof leaf.value === "string" || isIdentifier(leaf.key))) ?? (REFERENCE.test(sentence) ? known.leaves.filter(leaf => typeof leaf.value === "string" && /^\d{5,}$/.test(leaf.value) && !given(leaf)).at(-1) : undefined);
        if (reference) { report(reference, "id"); continue; }
      }
      const noun = /^\s?([a-z]{3,})/.exec(sentence.slice(item.at + item.text.length))?.[1], counts = !!noun && !/^(?:per|each|for|and|including|with|plus|or|the|from|this|that|now|today|right|which|but|out|when|after|before|until|while|because|so)$/.test(noun);
      const leaf = labelled(own => {
        const value = amount(own);
        if (!value || isIdentifier(own.key)) return false;
        const money = MONEY.test(own.key) || value.money;
        return !(money && !item.money && (counts || item.percent || item.length) || item.money && !money && NOT_MONEY.test(own.key) || (item.percent || value.percent) && !SHARES.test(own.key) && item.percent !== value.percent);
      });
      const plainly = direct(leaf) && !CALCULATES.test(sentence);
      if (fromColumns(goal, known) || !plainly && (Number.isInteger(item.numbers[0]) && !item.money && !item.percent && item.numbers[0] <= longest || operands.length <= MAX_OPERANDS && (budget -= operands.length ** 2) > 0 && fromPairs(goal, [...operands, ...workedOut]))) { if (workedOut.length < 20) workedOut.push(...item.numbers); continue; }
      report((operands.length > MAX_OPERANDS || budget <= 0) && !plainly ? undefined : leaf);
    }
  }
  return { mismatches, unknown };
}

/** The opposite is said as well, so the sentence that looks wrong is about something else: another colour, another day. */
const OPPOSITES = /\b(?:sold out|out of stock|taken|closed|full(?:y booked)?|gone|off|unavailable|unfortunately|not|no longer|isn['’]t|aren['’]t|non[- ]\w+|in(?:active|complete|valid|eligible)|un(?:available|paid|confirmed|verified|occupied))\b/i;
const ELSEWHERE = "(?!\\s+(?:until|from|if|when|once|after|only|at|on|tomorrow|today|tonight|again|between|in|for (?!the\\b|a\\b|an\\b|this\\b|it\\b)|later|next|mon|tues|wednes|thurs|fri|satur|sun|\\d))";
/** "It is available" against `available: false`, when every current answer under that name agrees. */
export function compareStates(reply: string, leaves: readonly Leaf[], request = ""): { mismatches: Mismatch[]; undecided: string | null } {
  let undecided: string | null = null;
  const out: Mismatch[] = [], byKey = new Map<string, Leaf[]>();
  for (const leaf of leaves) if (typeof leaf.value === "boolean" && leaf.key) byKey.set(leaf.key, [...byKey.get(leaf.key) ?? [], leaf]);
  for (const [key, list] of byKey) {
    if (new Set(list.map(leaf => leaf.value)).size > 1) continue;
    const value = list[0].value as boolean, name = words(key).filter(word => !["is", "has", "can", "was", "are"].includes(word));
    if (!name.length || name.some(word => ["not", "no", "non"].includes(word))) continue;
    const spoken = name.join("[\\s-]+"), last = name.at(-1)!;
    const stated = new RegExp(`\\b(?:(?:is|are|it['’]s|they['’]re|you['’]re|(?:has|have) been)\\s+(not\\s+|no longer\\s+)?(?:currently\\s+|now\\s+|still\\s+|also\\s+)*(not\\s+)?|(?:we|I)\\s+(?:do\\s+)?have\\s+(?:it|this|that|them|one)\\s+)${spoken}\\b${ELSEWHERE}`, "i"), yes = new RegExp(`^yes\\b.{0,80}?\\b(?:is|are)\\s+(?:currently\\s+|now\\s+)?${last}\\b`, "i");
    const about = name.slice(0, -1);
    const found = sentences(reply).flatMap(sentence => {
      const affirmed = value ? null : yes.exec(sentence), match = affirmed && about.every(word => new RegExp(`\\b${word}`, "i").test(sentence)) ? affirmed : stated.exec(sentence);
      return match && !/\?\s*$/.test(sentence) && !/\b(?:if|once|when|unless|until|whether)\b/i.test(sentence) ? [{ sentence, match, denies: !!(match[1] || match[2]) }] : [];
    });
    const wrong = found.find(item => item.denies === value && (item.denies || !isNegative(item.sentence)));
    if (!wrong && !value && !OPPOSITES.test(reply)) {
      // The words fit, and something behind them may turn them to another day or place.
      const loose = new RegExp(`\\b(?:is|are|['’]re|['’]s|been)\\s+(?:now\\s+|currently\\s+)?${spoken}\\b`, "i"), sentence = sentences(reply).find(item => loose.test(item) && !/\?\s*$/.test(item) && !isNegative(item) && !/\b(?:if|once|when|unless|until|whether)\b/i.test(item));
      const agrees = /^yes\b/i.test(reply.trim()) && name.every(word => new RegExp(`\\b${word}`, "i").test(request)) ? sentences(reply)[0] : undefined;
      if (sentence ?? agrees) undecided ??= `Whether “${sentence ?? agrees}” fits the answer of ${list.at(-1)!.tool}, ${key}: false, could not be decided.`;
    }
    if (!wrong || found.some(item => item.denies !== value) || !value && OPPOSITES.test(reply)) continue;
    const leaf = list.at(-1)!;
    out.push({ kind: "state", said: wrong.sentence, figure: wrong.match[0], found: `${leaf.path}: ${value}`, foundValue: value, spanId: leaf.spanId, tool: leaf.tool, path: leaf.path, exact: true });
  }
  return { mismatches: out, undecided };
}
