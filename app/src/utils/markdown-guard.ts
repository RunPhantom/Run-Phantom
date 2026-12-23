export type MarkdownHold = "slow" | "unsafe";

const MAX_LENGTH = 32_000;
const MAX_CONTAINERS = 100;
const MAX_DELIMITER_WORK = 8_000_000;
const CONTINUED_WEIGHT = 0.6;
const MAX_TABLE_CELLS = 8_000;
const MAX_REPEATED_TAGS = 100_000;
/** Past this multiple of a limit formatting would hang the tab, so it is not offered. */
const REQUEST_FACTOR = 4;
export const MAX_REQUESTED_LENGTH = MAX_LENGTH * REQUEST_FACTOR;

export const MAX_FORMULA_LENGTH = 2_000;
export const MAX_MATHS_LENGTH = 16_000;
const MAX_TREE_DEPTH = 250;
const MAX_TREE_ELEMENTS = 30_000;

const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;

/**
 * Whether parsing `text` could freeze or crash the page. These are upper bounds on work the parser multiplies, not a
 * second parser; `assertTreeWithinLimits` measures what parsing really produced.
 */
export function markdownHold(text: string): MarkdownHold | null {
  if (text.length > MAX_REQUESTED_LENGTH) return "unsafe";
  let work = 0;
  let cells = 0;
  let columns = 0;
  let delimiters = 0;
  // Lines that continue a quote, list item, footnote or an open bracket. The parser goes over all earlier ones for each of them.
  let continued = 0;
  let container = false;
  let bracket = false;
  let fence = "";
  // Inside HTML, maths or an indented fence, a line of backticks may not open or close code, so nothing is skipped.
  let skipCode = !/(?:^|[\r\n]) {0,3}(?:<|\$\$| `{3}| ~{3})/.test(text);
  const lines = text.split(/\r\n?|\n/);
  for (const line of lines) {
    if (fence) {
      if (!line.startsWith(fence)) continue;
      skipCode = /^(?:`+|~+) *$/.test(line);
      fence = "";
      continue;
    }
    if (skipCode) fence = /^(?:`{3,}(?![^]*`)|~{3,})/.exec(line)?.[0] ?? "";
    // Markdown counts only spaces and tabs as blank, so other white space does not end a paragraph.
    if (!/[^ \t]/.test(line)) {
      work += delimiters ** 2 + (continued * CONTINUED_WEIGHT) ** 2;
      delimiters = columns = continued = 0;
      container = bracket = false;
      continue;
    }
    if (count(/^(?:\[\^(?:\\.|[^\]\\])*\]:|[ \t>*+\-\d.)\ufeff])*/.exec(line)![0], />|(?:[*+-]|\d[.)])(?=[ \t]|$)/g) > MAX_CONTAINERS) return "unsafe";
    if (/^[ \t]*(?:>|(?:[*+-]|\d{1,9}[.)])(?:[ \t]|$)|\[\^)/.test(line)) {
      // The count goes on, because this line may only look like a marker to this check.
      container = true;
    } else if (container || bracket) continued += 1;
    // The block splitter can take a fence after a link label as part of a link definition.
    if (/^ {0,3}\[/.test(line)) skipCode = false;
    // A comment or instruction that never closes is searched for to the end of the paragraph, hence its weight.
    delimiters += count(line, /[*_~$]{1,2}/g) + count(line, /[[\]]/g) / 2 + count(line, /<[!?]/g) * 4;
    // Each entity splits the text that an open bracket has to be compared with.
    bracket ||= line.includes("[");
    if (bracket) delimiters += count(line, /&/g) * 0.3;
    cells += columns;
    if (/^[ \t>]*[|:-][ \t|:-]*$/.test(line)) columns = Math.max(columns, count(line, /\|/g) + 1);
  }
  work += delimiters ** 2 + (continued * CONTINUED_WEIGHT) ** 2;
  // An unclosed formatting tag is repeated inside every element after it.
  const repeated = count(text, /<(?:a|b|big|code|em|font|i|nobr|s|small|strike|strong|tt|u)\b/gi) * (lines.length + count(text, /<\w/g));
  const load = Math.max(
    text.length / MAX_LENGTH, work / MAX_DELIMITER_WORK, cells / MAX_TABLE_CELLS,
    repeated / MAX_REPEATED_TAGS,
  );
  return load <= 1 ? null : load <= REQUEST_FACTOR ? "slow" : "unsafe";
}

export type TreeNode = { type?: string; value?: string; properties?: { className?: unknown }; children?: TreeNode[] };

const textOf = (node: TreeNode): string => node.value ?? node.children?.map(textOf).join("") ?? "";

// Commands with "@" are KaTeX internals, some of which hold text the message can set. \verb takes any delimiter, even a
// backslash, so what follows it cannot be paired up here.
const DEFINITION = /\\(?:((?:[gex]?def|let|futurelet|global|long|verb|(?:re)?newcommand|providecommand)(?![A-Za-z@])|[A-Za-z]*@[A-Za-z@]*)|[^])/g;

/**
 * Refuses maths too long to render quickly, and shows macro definitions as text because a macro can multiply a short
 * formula without bound. KaTeX defines macros itself for \tag, so its own definitions must keep working.
 */
export function limitMaths(root: TreeNode): void {
  let total = 0;
  const visit = (node: TreeNode) => {
    const classes = node.properties?.className;
    if (!Array.isArray(classes) || !classes.some(name => /^(?:language-math|math-display|math-inline)$/.test(String(name)))) {
      node.children?.forEach(visit);
      return;
    }
    const source = textOf(node);
    // KaTeX logs a console warning for each symbol its fonts lack, which costs more than drawing it.
    const length = source.length + count(source, /[^ -~\s]/g) * 3;
    total += length;
    if (length > MAX_FORMULA_LENGTH || total > MAX_MATHS_LENGTH) throw new Error("Message has too much maths to format");
    node.children = [{ type: "text", value: source.replace(DEFINITION, (match, name) => name ? `\\text{${name}}` : match) }];
  };
  visit(root);
}

/** Throws before the browser is asked to build more, or deeper, elements than it can lay out. */
export function assertTreeWithinLimits(root: TreeNode): void {
  let elements = 0;
  let level = [root];
  for (let depth = 0; level.length; depth++) {
    for (const node of level) if (node.type === "element") elements += 1;
    if (depth > MAX_TREE_DEPTH || elements > MAX_TREE_ELEMENTS) throw new Error("Message is too large or nested too deeply to format");
    level = level.flatMap(node => node.children ?? []);
  }
}
