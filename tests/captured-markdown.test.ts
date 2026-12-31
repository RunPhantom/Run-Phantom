import { expect, test } from "bun:test";
import { createRequire } from "node:module";
import { Markdown } from "../app/src/components/Markdown";
const appRequire = createRequire(new URL("../app/package.json", import.meta.url));
const { renderToStaticMarkup } = appRequire("react-dom/server");
const { createElement } = appRequire("react");

const render = (text: string) => renderToStaticMarkup(createElement(Markdown, null, text)) as string;

test.each([
  ["Markdown image", "![chart](https://images.example/chart.png)"],
  ["protocol-relative image", "![chart](//images.example/chart.png)"],
  ["raw HTML image", '<img src="https://images.example/chart.png" alt="chart">'],
])("captured text does not load a remote image: %s", (_name, text) => {
  const html = render(`before\n\n${text}\n\nafter`);
  expect(html).toContain("before");
  expect(html).toContain("after");
  expect(html).toContain("chart");
  expect(html).not.toContain("<img");
  expect(html).not.toContain("images.example");
});

test("captured text keeps its links, code and emphasis", () => {
  const html = render("**bold** `code` [docs](https://docs.example/page)");
  expect(html).toContain("bold</");
  expect(html).toContain("code</code>");
  expect(html).toContain("docs");
});

test.each([
  ["after a closed element", "<div>note</div> The refund was NOT sent", "The refund was NOT sent"],
  ["inside an element that Markdown splits", "<details>\n<summary>Log</summary>\nThe deploy FAILED with code 7\n\n</details>", "The deploy FAILED with code 7"],
  ["inside an element that is never closed", "<p>line one<br>line two", "line two"],
  ["after a comment", "<!-- note --> The refund was NOT sent", "The refund was NOT sent"],
])("captured text keeps its last words: %s", (_name, text, words) => {
  const html = render(text);
  expect(html).toContain(words);
  expect(html).not.toContain("Formatting is off");
});
