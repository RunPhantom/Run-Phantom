/**
 * Finds texts that could be shortened copies of each other without comparing every pair. Safe to use in the browser.
 *
 * Two texts could be the same when what stands before the first hidden part agrees, and what stands after the last one agrees too:
 * one of the two starts must begin with the other, and one of the two ends must finish with the other. In sorted order, everything
 * that begins with a start follows it directly, so each start is a range that holds the ranges of all longer ones. The same goes for
 * the ends once they are reversed. A text is then a rectangle, and two texts could be the same exactly when their rectangles overlap.
 *
 * Every question becomes a sum of counts of overlapping rectangles up to some call, and each of those is a count of points below and
 * left of a corner. No partner is ever visited, so the time does not depend on how many partners a text has or how they are nested.
 * It is n log² n, where n counts the unbroken series of calls that hold a text and the questions. Sorting the halves comes on top.
 * Walking the partners instead was quadratic or cubic when one long text was clipped to many lengths.
 */
import { UNAVAILABLE_EVIDENCE } from "./protocol";

export interface SentText {
  text: string;
  /** True when a part was withheld or cut off. Two whole texts that differ are never copies. */
  cut: boolean;
  /** The calls that held it, as increasing numbers without repeats. Leave no number out, or a text looks interrupted. */
  calls: readonly number[];
}
/** False until `settle` has run. */
export interface Answer { yes: boolean }

/** A call takes a limited number of arguments. */
const REVERSED_AT_ONCE = 8192, units = new Uint16Array(REVERSED_AT_ONCE);
/** By UTF-16 unit, as `endsWith` compares. Splitting by character would keep surrogate pairs in order. */
function reversed(text: string): string {
  let result = "";
  for (let end = text.length; end > 0; end -= REVERSED_AT_ONCE) {
    const size = Math.min(end, REVERSED_AT_ONCE);
    for (let at = 0; at < size; at++) units[at] = text.charCodeAt(end - 1 - at);
    result += String.fromCharCode.apply(null, (size < REVERSED_AT_ONCE ? units.subarray(0, size) : units) as unknown as number[]);
  }
  return result;
}

/** The unbroken series in increasing call numbers, as [first, last]. */
function runs(calls: readonly number[]): Array<[number, number]> {
  const found: Array<[number, number]> = [];
  for (const call of calls) {
    const open = found[found.length - 1];
    if (open && open[1] === call - 1) open[1] = call; else found.push([call, call]);
  }
  return found;
}

/** For each text, the half-open range of its half. A cut text's range holds the ranges of all halves that start with its own. */
interface Ranges {
  from: Int32Array;
  to: Int32Array;
  /** The end to ask with. A whole text stops short of its own place, so it counts neither itself nor other whole texts. */
  reach: Int32Array;
  size: number;
}
function rangesOf(texts: readonly SentText[], halves: readonly string[]): Ranges {
  const sorted = [...new Set(halves)].sort(), rank = new Map(sorted.map((half, index) => [half, index])), count = sorted.length;
  const node = halves.map(half => rank.get(half)!), hasCut = new Uint8Array(count), end = new Int32Array(count).fill(count), open: number[] = [];
  texts.forEach(({ cut }, index) => { if (cut) hasCut[node[index]] = 1; });
  for (let at = 0; at < count; at++) {
    while (open.length && !sorted[at].startsWith(sorted[open[open.length - 1]])) end[open.pop()!] = at;
    if (hasCut[at]) open.push(at);
  }
  // Each half has two places: one where its cut texts start, then one for its whole texts, which must lie inside.
  const from = Int32Array.from(node, (at, index) => texts[index].cut ? 2 * at : 2 * at + 1);
  const until = (whole: number) => from.map((place, index) => texts[index].cut ? 2 * end[node[index]] : place + whole);
  return { from, to: until(1), reach: until(0), size: 2 * count };
}
/** Whether each range overlaps another one. Says yes too often for whole texts with the same half, which only costs time. */
function overlapsAny({ from, to, size }: Ranges): boolean[] {
  const started = new Int32Array(size + 1), ended = new Int32Array(size + 1);
  from.forEach((place, index) => { started[place + 1]++; ended[to[index]]++; });
  for (let at = 0; at < size; at++) { started[at + 1] += started[at]; ended[at + 1] += ended[at]; }
  // Itself is one.
  return Array.from(from, (place, index) => started[to[index]] - ended[place] > 1);
}

/** Points and corners in the order in which they count: a corner counts the earlier points that are below it on both axes. */
class Corners {
  readonly #x: Int32Array;
  readonly #y: Int32Array;
  /** The question that a corner belongs to, or -1 for a point. */
  readonly #question: Int32Array;
  readonly #sign: Int8Array;
  readonly #totals: Float64Array;
  readonly #sums: Int32Array;
  constructor(size: number, height: number, totals: Float64Array) {
    this.#x = new Int32Array(size);
    this.#y = new Int32Array(size);
    this.#question = new Int32Array(size);
    this.#sign = new Int8Array(size);
    this.#totals = totals;
    this.#sums = new Int32Array(height + 2);
  }
  set(at: number, x: number, y: number, question: number, sign: number): void {
    this.#x[at] = x; this.#y[at] = y; this.#question[at] = question; this.#sign[at] = sign;
  }
  /** Splits the x axis in two. Points on the left count for corners on the right, whatever their exact x. Each side is then split again. */
  count(events: Int32Array, low: number, high: number): void {
    const x = this.#x, y = this.#y, question = this.#question, sums = this.#sums, middle = (low + high) >> 1;
    let left = 0, points = 0, leftPoints = 0;
    for (const event of events) {
      const isLeft = x[event] < middle;
      if (isLeft) left++;
      if (question[event] < 0) { points++; if (isLeft) leftPoints++; }
    }
    if (!points || points === events.length || high - low < 2) return;
    const below = new Int32Array(left), above = new Int32Array(events.length - left), crosses = leftPoints > 0 && points - leftPoints < above.length;
    let belowAt = 0, aboveAt = 0;
    for (const event of events) {
      const isLeft = x[event] < middle;
      if (isLeft) below[belowAt++] = event; else above[aboveAt++] = event;
      if (!crosses) continue;
      if (isLeft && question[event] < 0) for (let at = y[event] + 1; at < sums.length; at += at & -at) sums[at]++;
      else if (!isLeft && question[event] >= 0) {
        let sum = 0;
        for (let at = y[event]; at > 0; at -= at & -at) sum += sums[at];
        this.#totals[question[event]] += this.#sign[event] * sum;
      }
    }
    if (crosses) for (const event of below) if (question[event] < 0) for (let at = y[event] + 1; at < sums.length && sums[at]; at += at & -at) sums[at] = 0;
    this.count(below, low, middle);
    this.count(above, middle, high);
  }
}

/** Counts something that happens to texts at certain calls, such as starting to be sent. */
class Tally {
  readonly #texts: number[] = [];
  readonly #calls: number[] = [];
  /** The question, or -1 for something that happened. */
  readonly #questions: number[] = [];
  readonly #signs: number[] = [];
  #add(text: number, call: number, question: number, sign: number): void {
    this.#texts.push(text); this.#calls.push(call); this.#questions.push(question); this.#signs.push(sign);
  }
  happened(text: number, call: number): void { this.#add(text, call, -1, 1); }
  /** Adds to a question, or takes from it, how often this happened up to and including `call` to the partners and, if it is cut, to the text itself. */
  ask(text: number, call: number, question: number, sign: 1 | -1): void { this.#add(text, call, question, sign); }

  addTo(totals: Float64Array, starts: Ranges, stops: Ranges): void {
    const size = this.#texts.length, questions = this.#questions, moment = (at: number) => 2 * (this.#calls[at] + 1) + (questions[at] < 0 ? 0 : 1);
    if (!questions.some(question => question >= 0) || !questions.some(question => question < 0)) return;
    const inOrder = Int32Array.from(Float64Array.from({ length: size }, (_, at) => moment(at) * size + at).sort(), key => key % size);
    // Ranges overlap when one starts before the other ends, except when it also ends before the other starts. Hence two terms per axis.
    for (const [x, askX, moreX, signX] of [[starts.from, starts.reach, 0, 1], [starts.to, starts.from, 1, -1]] as const) {
      for (const [y, askY, moreY, signY] of [[stops.from, stops.reach, 0, 1], [stops.to, stops.from, 1, -1]] as const) {
        const corners = new Corners(size, stops.size, totals);
        this.#texts.forEach((text, at) => {
          if (questions[at] < 0) corners.set(at, x[text], y[text], -1, 0);
          else corners.set(at, askX[text] + moreX, askY[text] + moreY, questions[at], signX * signY * this.#signs[at]);
        });
        corners.count(inOrder, 0, starts.size + 2);
      }
    }
  }
}

/** Ask everything first, then call `settle` once. */
export class ShortenedCopies {
  readonly #texts: readonly SentText[];
  readonly #ranges: readonly [Ranges, Ranges] | null;
  readonly #hasPartner: (text: number) => boolean;
  readonly #answers: Answer[] = [];
  /** A text starts to be sent, starts again after a break, and stops. */
  readonly #started = new Tally();
  readonly #restarted = new Tally();
  readonly #stopped = new Tally();
  readonly #last: number;

  /** `texts` must all differ, and each needs at least one call. */
  constructor(texts: readonly SentText[]) {
    this.#texts = texts;
    this.#last = texts.reduce((last, { calls }) => Math.max(last, calls[calls.length - 1]), 0);
    if (!texts.some(({ cut }) => cut)) { this.#ranges = null; this.#hasPartner = () => false; return; }
    const ends = texts.map(({ text, cut }) => {
      if (!cut) return null;
      const marks = [...text.matchAll(new RegExp(UNAVAILABLE_EVIDENCE.source, "gi"))], last = marks[marks.length - 1];
      return { start: text.slice(0, marks[0].index), end: text.slice(last.index + last[0].length) };
    });
    // Whole texts are only compared with cut ones, so nothing beyond the longest visible part matters.
    let start = 1, end = 1;
    for (const part of ends) if (part) { start = Math.max(start, part.start.length); end = Math.max(end, part.end.length); }
    const starts = rangesOf(texts, texts.map(({ text }, index) => ends[index]?.start ?? text.slice(0, start)));
    const stops = rangesOf(texts, texts.map(({ text }, index) => reversed(ends[index]?.end ?? text.slice(-end))));
    const byStart = overlapsAny(starts), byStop = overlapsAny(stops);
    this.#ranges = [starts, stops];
    this.#hasPartner = text => byStart[text] && byStop[text];
    texts.forEach(({ calls }, text) => {
      if (this.#hasPartner(text)) runs(calls).forEach(([from, to], index) => {
        this.#started.happened(text, from);
        if (index) this.#restarted.happened(text, from);
        this.#stopped.happened(text, to);
      });
    });
  }

  /** Whether a call before `call` held another text that could be this one, and `call` itself does not hold that text. `call` holds this one. */
  sentBefore(text: number, call: number): Answer {
    const answer = { yes: false };
    if (!this.#hasPartner(text)) return answer;
    // Stopped once more than it restarted: it was sent, and it is not being sent now. This text itself is, so it adds nothing.
    const question = this.#answers.push(answer) - 1;
    this.#stopped.ask(text, call - 1, question, 1);
    this.#restarted.ask(text, call, question, -1);
    return answer;
  }
  /** Whether a call that is not among `calls` held a text that could be this one. `calls` are those that held one block of this text. */
  sentOutside(text: number, calls: readonly number[]): Answer {
    const answer = { yes: this.#texts[text].cut && this.#texts[text].calls.length > calls.length };
    if (answer.yes || !this.#hasPartner(text)) return answer;
    // A series touches the calls between two others when it started before the second and had not stopped by the first. This text itself
    // adds nothing: a cut one is not sent outside `calls` here, and a whole one does not count itself.
    const question = this.#answers.push(answer) - 1;
    let after = -1;
    for (const [from, to] of [...runs(calls), [this.#last + 1, 0]]) {
      if (from - 1 > after) {
        this.#started.ask(text, from - 1, question, 1);
        this.#stopped.ask(text, after, question, -1);
      }
      after = to;
    }
    return answer;
  }
  settle(): void {
    if (!this.#ranges || !this.#answers.length) return;
    const totals = new Float64Array(this.#answers.length);
    for (const tally of [this.#started, this.#restarted, this.#stopped]) tally.addTo(totals, ...this.#ranges);
    this.#answers.forEach((answer, question) => { answer.yes = totals[question] > 0; });
  }
}
