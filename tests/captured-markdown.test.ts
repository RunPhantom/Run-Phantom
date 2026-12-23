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
