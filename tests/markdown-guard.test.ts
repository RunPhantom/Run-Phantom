import { expect, test } from "bun:test";
import { createRequire } from "node:module";
import { Markdown } from "../app/src/components/Markdown";
import { looksLikeMarkdown } from "../app/src/components/run-detail/span-details";
import { assertTreeWithinLimits, markdownHold, type TreeNode } from "../app/src/utils/markdown-guard";
import { escapeEmptyOrderedListMarkers, escapeXmlTags } from "../app/src/utils/markdown-normalize";
const appRequire = createRequire(new URL("../app/package.json", import.meta.url));
const { renderToStaticMarkup } = appRequire("react-dom/server");
const { createElement } = appRequire("react");

const render = (text: string) => renderToStaticMarkup(createElement(Markdown, null, text)) as string;
const emphasis = "_a __b\n".repeat(3_600);

function longAnswer(length: number): string {
  let text = "# Report\n\n";
  for (let i = 1; text.length < length; i++) {
    text += `## Step ${i}: update \`load_config\`\n\nThe **retry budget** in \`src/run_${i}.ts\` was *too low*. See [the docs](https://example.com/a_b/${i}).\n\n`
      + `- Set \`MAX_RETRY=${i}\` and restart.\n- Check **status**:\n  - p50 under 20 ms\n\n1. First\n2. Second\n\n`
      + `\`\`\`ts\nexport const step_${i} = async (a: Array<number>) => {\n  return await fetch_it(a[0] * ${i});\n};\n\`\`\`\n\n`
      + `| Field | Before | After |\n|---|---:|---:|\n| retries | 1 | **${i}** |\n| timeout_ms | 100 | 500 |\n\n`;
  }
  return text.slice(0, length);
}

const table = (columns: number, rows: string) => "|a".repeat(columns) + "|\n" + "|-".repeat(columns) + "|\n" + rows;

test.each([
  ["list markers on one line", "- ".repeat(1_000) + "a"],
  ["quote markers", ">".repeat(300) + " a"],
  ["mixed quote and list markers", "> - 1. ".repeat(60) + "a"],
  ["long delimiter runs", "*".repeat(12_000) + "a" + "*".repeat(12_000)],
  ["emphasis", emphasis],
  ["emphasis with CRLF", emphasis.replaceAll("\n", "\r\n")],
  ["emphasis with CR", emphasis.replaceAll("\n", "\r")],
  ["footnotes", "> a\n" + "[^1]".repeat(7_900)],
  ["comments that never close", "a <!-- ".repeat(4_000)],
  ["a wide table with short rows", table(200, "a\n".repeat(1_000))],
  ["a wide table with one pipe per row", table(500, "a|\n".repeat(4_900))],
  ["a wide table in a quote", table(200, "a\n".repeat(1_000)).replace(/^/gm, "> ")],
  ["emphasis after a fence hidden in a comment", "<!--\n```\n-->\n" + emphasis + "```\n"],
  ["emphasis after a fence hidden in maths", "$$\n```\n$$\n" + emphasis],
  ["emphasis after an indented fence", "  ```\na\n```\n" + emphasis],
  ["emphasis after a fence with a doubtful end", "```\na\n``` x\n```\n" + emphasis],
  ["emphasis after a mixed fence end", "```\na\n```~~~\n" + emphasis],
  ["emphasis after a line that only looks like a fence", "``` a`b\n" + emphasis],
  ["emphasis after a fence that a line separator hides", "```\u2028`\n" + emphasis],
  ["emphasis between lines of no-break space", (emphasis.slice(0, 2_100) + "\u00a0\n").repeat(14)],
  ["emphasis between form feeds", ("_a __b\n".repeat(400) + "\f\n").repeat(11)],
  ["a wide table with a row of no-break space", table(500, "\u00a0\n" + "a\n".repeat(14_000))],
  ["list markers in a footnote", "[^a]: " + "- ".repeat(8_000) + "end\n\n[^a]"],
  ["list markers in a footnote with an escaped bracket", "[^a\\]b]: " + "- ".repeat(8_000) + "end\n\n[^a\\]b]"],
  ["list markers after a byte order mark", "a\n\n\ufeff" + "- ".repeat(8_000) + "x"],
  ["emphasis after a fence that is a link address", "[a]:\n```\n" + emphasis],
  ["emphasis after a fence in a link title", "[a]: b\n\"x\n```\n" + emphasis],
  ["a wide table after a fence that is a link address", "[a]:\n```\n\n" + table(500, "a\n".repeat(13_000))],
  ["unclosed formatting tags", "<b>".repeat(100) + "\n\n" + "x\n\n".repeat(2_850)],
  ["formatting tags closed only inside attributes", '<b a="</b>">'.repeat(1_000)],
])("holds back without offering formatting: %s", (_name, text) => {
  expect(markdownHold(text)).toBe("unsafe");
});

test.each([
  ["nested links", "[".repeat(5_000) + "a" + "](b)".repeat(5_000)],
  ["short emphasis", "_a __b ".repeat(2_000)],
])("holds back but offers formatting: %s", (_name, text) => {
  expect(markdownHold(text)).toBe("slow");
});

test.each([
  ["long answer", longAnswer(32_000)],
  ["long answer with CRLF", longAnswer(30_000).replaceAll("\n", "\r\n")],
  ["large table", "| id | name_x | note |\n|---|---|---|\n" + "| 1 | the item_1 value | **ok** |\n".repeat(850)],
  ["long numbered list", "2. **Check** the `retry_budget` value and restart the worker once\n".repeat(480)],
  ["fenced code", "```py\n" + "    self.cache_map[key] = load_item(self, *args)  # keep the value\n".repeat(470) + "```\n"],
  ["fenced JSON", "```json\n" + '{"user_id": 1, "first_name": "Ann", "tags": ["a", "b"], "city": "Paris"},\n'.repeat(430) + "```\n"],
  ["maths notes", "The value is $$x_i^2 + \\frac{a}{b}$$ for each row in the table below.\n\n".repeat(400)],
  ["fenced Python", "```py\n" + "def __init__(self, *args, **kwargs): self.__x__ = my_var_name\n".repeat(480) + "```\n"],
  ["fenced C", "```c\n" + "static int **foo_bar(char *a_b, const char **c_d) { return *a_b * *c_d; }\n".repeat(400) + "```\n"],
  ["a long ruler", "Name\n" + "-".repeat(120) + "\ntext\n"],
  ["generic types", "Use Array<string> or Promise<void> here.\n\n".repeat(400)],
])("formats ordinary text: %s", (_name, text) => {
  expect(markdownHold(text)).toBeNull();
});

test("offers formatting only while it is merely slow", () => {
  expect(markdownHold(longAnswer(32_001))).toBe("slow");
  expect(markdownHold(longAnswer(100_000))).toBe("slow");
  expect(markdownHold(longAnswer(130_000))).toBe("unsafe");
});

test("the rules and the Markdown hint stay fast on repeated input", () => {
  const started = performance.now();
  for (const unit of ["[", "[a](", "a ]", "<a ", "<A b ", "<!--", "- ", "> ", "1. ", "`", "**", "\n", " ", "\t", "|", "|-", "_a __b "]) {
    const text = unit.repeat(100_000 / unit.length);
    markdownHold(text);
    looksLikeMarkdown(text);
    looksLikeMarkdown("a" + text);
  }
  expect(performance.now() - started).toBeLessThan(3_000);
});

test.each(["# Title", "a\n- b", "1. a", "> a", "**a**", "`a`", "[a](https://x.example/b)", "[a](https://x.example/b_(c))", "a\n| b |", "```\na"])(
  "recognises Markdown: %j", text => { expect(looksLikeMarkdown(text)).toBe(true); },
);

test.each(["plain text", "a * b", "[a] (b)", "x[0](", "a | b"])("leaves plain text alone: %j", text => {
  expect(looksLikeMarkdown(text)).toBe(false);
});

test("held text keeps every character and line, with a request button only when slow", () => {
  const nested = "first\n\n" + "- ".repeat(1_000) + "a";
  expect(render(nested)).toContain(nested);
  expect(render(nested)).toContain("large or deeply nested");
  expect(render(nested)).not.toContain("<button");
  expect(render("_a __b ".repeat(2_000))).toContain("may freeze the page");
});

test("text far over the limit is held without being scanned", () => {
  const started = performance.now();
  expect(markdownHold("`".repeat(100_000) + "a".repeat(100_000) + "`")).toBe("unsafe");
  render("<A ".repeat(1_000_000));
  expect(performance.now() - started).toBeLessThan(2_000);
});

test("a self-closing tag that never ends does not stall the page", () => {
  const started = performance.now();
  render("a\n" + "<User ".repeat(40_000));
  expect(performance.now() - started).toBeLessThan(2_000);
});

test("parsed text is refused when it is too deep or has too many elements", () => {
  expect(() => render("$$" + "\\sqrt{".repeat(200) + "a" + "}".repeat(200) + "$$")).toThrow("nested too deeply");
  expect(() => render("<DIV>".repeat(400))).toThrow("nested too deeply");
  expect(render("$$\\frac{\\sqrt{a_1}}{b^{2}}$$")).toContain("katex");
  let deep: TreeNode = {};
  for (let i = 1; i < 50_000; i++) deep = { children: [deep] };
  expect(() => assertTreeWithinLimits(deep)).toThrow();
  const wide = (length: number) => ({ children: Array.from({ length }, () => ({ type: "element" })) });
  expect(() => assertTreeWithinLimits(wide(20_000))).not.toThrow();
  expect(() => assertTreeWithinLimits(wide(40_000))).toThrow();
});

const formula = (source: string) => `$$\n${source}\n$$`;
const fractions = "\\frac12".repeat(20);

test.each([
  ["one repeated character", formula("a+".repeat(2_000))],
  ["one repeated non-ASCII character", formula("½".repeat(1_000))],
  ["a matrix", formula("\\begin{matrix}" + "a&".repeat(15_900) + "\\end{matrix}")],
  ["many formulas", Array.from({ length: 12 }, () => formula("\\,".repeat(900))).join("\n\n")],
  ["many dense formulas", Array.from({ length: 6 }, () => formula("a+".repeat(990))).join("\n\n")],
  ["maths from an HTML class", `<code class="language-math">${"a+".repeat(2_000)}</code>`],
  ["maths from an HTML classname", Array.from({ length: 12 }, () => `<code classname="language-math">${"a ".repeat(900)}</code>`).join("\n\n")],
])("refuses long maths: %s", (_name, text) => {
  expect(markdownHold(text)).toBeNull();
  expect(() => render(text)).toThrow(/too much maths|too large/);
});

test("keeps a long text with many ordinary formulas", () => {
  const html = render("Let $$\\mathcal{L}(\\theta)=\\sum_{i=1}^{N}\\log p_\\theta(x_i|z_i)$$ be the loss we use here.\n\n".repeat(220));
  expect(html.match(/class="katex"/g)).toHaveLength(220);
});

test.each([
  ["\\tag", "E=mc^2 \\tag{1}", ["(1)"]],
  ["\\tag*", "E=mc^2 \\tag*{Eq}", ["Eq"]],
  ["\\tag in align", "\\begin{align} a&=b \\tag{1}\\\\ c&=d \\tag{2}\\end{align}", ["(1)", "(2)"]],
  ["\\tag in gather", "\\begin{gather} a \\tag{A}\\\\ b \\nonumber\\end{gather}", ["(A)"]],
  ["a word like a command after a line break", "\\begin{matrix}a\\\\let\\end{matrix}", ["let"]],
])("maths keeps %s", (_name, source, labels) => {
  const html = render(formula(source));
  expect(html).toContain("katex-html");
  expect(html).not.toMatch(/muted-foreground|katex-error/);
  const text = html.replace(/<[^>]*>/g, "");
  for (const label of labels) expect(text).toContain(label);
});

test.each([
  ["\\def", formula(`\\def\\a{${fractions}}` + "\\a".repeat(100))],
  ["\\gdef", formula(`\\gdef\\a{${fractions}}` + "\\a".repeat(100))],
  ["\\global\\def", formula(`\\global\\def\\a{${fractions}}` + "\\a".repeat(100))],
  ["\\def after a line break", formula(`\\\\\\def\\a{${fractions}}` + "\\a".repeat(100))],
  ["\\def after \\verb", formula(`\\verb\\x\\\\def\\a{${fractions}}` + "\\a".repeat(100))],
  ["\\def after \\verb*", formula(`\\verb*\\x\\\\def\\a{${fractions}}` + "\\a".repeat(100))],
  ["\\newcommand", formula(`\\newcommand{\\a}{${fractions}}` + "\\a".repeat(100))],
  ["\\providecommand", formula(`\\providecommand\\a{${fractions}}` + "\\a".repeat(100))],
  ["HTML entities", `<code class="language-math">&#92;def&#92;a{${fractions}}${"\\a".repeat(100)}</code>`],
  ["KaTeX's stored tag", formula(`\\tag{$${fractions}$}` + "\\df@tag".repeat(100))],
])("a maths macro cannot multiply its formula: %s", (_name, text) => {
  expect(render(text).match(/mfrac/g)?.length ?? 0).toBeLessThan(100);
});

test("many tiny blocks share one parser run, so a link finds its definition", () => {
  const html = render("[docs]\n\n" + "a\n=\n".repeat(7_900) + "\n[docs]: https://docs.example/page\n");
  expect(html.match(/<h1/g)).toHaveLength(7_900);
  expect(html).not.toContain("[docs]");
});

const textOf = (html: string) => html.replace(/<[^>]*>/g, "");
const buttons = "```vue\n" + Array.from({ length: 45 }, (_, i) => `  <button class="btn" @click="go(${i})">Item ${i}</button>`).join("\n") + "\n```\n";
const paragraphs = Array.from({ length: 300 }, (_, i) => `Paragraph ${i} here.\n\n`).join("");
test.each([
  ["markup in a code block", `Wrap it in a <template> tag, like this:\n\n${buttons}\n## Why it works\n\nThe end.`],
  ["many paragraphs", `Wrap it in a <template> tag.\n\n${paragraphs}The end.`],
  ["many paragraphs and maths", `Wrap it in a <select> tag.\n\n$$\n${"a+".repeat(900)}b\n$$\n\n${paragraphs}The end.`],
])("a tag that never closes hides nothing after its own paragraph: %s", (_name, text) => {
  const html = render(text);
  expect(html).not.toContain("data-markdown-plain");
  expect(textOf(html)).toContain("The end.");
  if (text.includes("## Why")) { expect(textOf(html)).toContain("Item 44"); expect(html).toContain("<h2"); }
});

test("a message with too many parts of raw HTML is shown in full as plain text", () => {
  const text = "<div>b</div>\n\n".repeat(1_200) + "The end.";
  // The server renderer has no error boundary, so the refusal itself is visible here.
  expect(() => render(text)).toThrow("too many parts");
});

test("much raw HTML without maths keeps its formatting", () => {
  const card = (i: number) => `<div class="card"><h3>Card ${i}</h3><p>${"Some words. ".repeat(24)}</p></div>\n\n`;
  expect(render(Array.from({ length: 55 }, (_, i) => card(i)).join(""))).toContain("Card 54");
  expect(render("One paragraph<br>on two lines.\n\n".repeat(560) + "The end.")).toContain("The end.");
});

test("a self-closing tag of any length is shown", () => {
  const tag = `<User text="${"word ".repeat(500)}"/>`;
  expect(escapeXmlTags(`Before ${tag} after`)).toBe(`Before \`${tag}\` after`);
  expect(textOf(render(`Before\n\n${tag}\n\nAfter`))).toContain("word word word");
  expect(escapeXmlTags('<A b="1"/> <B> <C /> <D x> <E y/>')).toBe('`<A b="1"/>` <B> `<C />` <D x> `<E y/>`');
  expect(escapeXmlTags("<A <B c/> <a b/> <A b>c</A>")).toBe("`<A <B c/>` <a b/> <A b>c</A>");
});

test.each([
  ["a quote", "> " + "a\n".repeat(16_000)], ["a list item", "- " + "\\\n".repeat(16_000)], ["a footnote", "[^1]: " + "a\n".repeat(16_000)],
  ["a bracket in a quote", "> [" + "a\n".repeat(16_000)], ["a bracket", "[" + "a\n".repeat(16_000)], ["lines that only look like markers", "> [" + ("a\n".repeat(9) + "[^\n").repeat(1_500)], ["entities after a bracket", "[" + "&a".repeat(16_000)],
])("many short lines that continue %s are held", (_name, text) => { expect(markdownHold(text)).not.toBeNull(); });

test("long lists and quotes with a marker on each line are not held", () => {
  for (const marker of ["- ", "> ", "1. "]) expect(markdownHold(`${marker}one line\n`.repeat(2_600))).toBeNull();
  expect(markdownHold("- one item\n  that goes on\n".repeat(1_100))).toBeNull();
});

test("a held message shows the captured text, not the text prepared for formatting", () => {
  const source = "1.\n" + "> ".repeat(300) + "a";
  const html = renderToStaticMarkup(createElement(Markdown, { source }, escapeEmptyOrderedListMarkers(source))) as string;
  expect(html).toContain("data-markdown-plain");
  expect(textOf(html).replaceAll("&gt;", ">")).toEndWith(source);
});

test("empty list markers are escaped in linear time", () => {
  expect(escapeEmptyOrderedListMarkers("1.\n2. two\n  3.  \n\nend")).toBe("1\\.\n2. two\n  3\\.\n\nend");
  const lines = "\n".repeat(400_000), started = performance.now();
  expect(escapeEmptyOrderedListMarkers(lines)).toBe(lines);
  expect(performance.now() - started).toBeLessThan(1_000);
});
