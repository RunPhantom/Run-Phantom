import { expect, test } from "./fixtures";

const hostile = {
  lists: "- ".repeat(1_000) + "end of lists",
  html: "<div>".repeat(2_000) + "end of html",
  emphasis: "first line\n" + "_a __b ".repeat(2_000) + "end of emphasis",
  maths: "$$" + "\\sqrt{".repeat(300) + "a" + "}".repeat(300) + "$$",
};
const section = (i: number) => `## Step ${i}\n\nThe **retry budget** in \`src/run_${i}.ts\` was *too low*.\n\n- Set \`MAX_RETRY=${i}\`\n- Check **status**\n\n| Field | After |\n|---|---:|\n| timeout_ms | ${i} |\n\n`;
const ordinary = Array.from({ length: 150 }, (_, i) => section(i + 1)).join("");

function trace(id: string, messages: string[]) {
  const attribute = (key: string, value: string) => ({ key, value: { stringValue: value } });
  return { resourceSpans: [{ scopeSpans: [{ spans: messages.map((message, i) => ({
    traceId: id, spanId: (i + 1).toString(16).padStart(16, "0"), name: `answer ${i + 1}`,
    startTimeUnixNano: String(1_770_000_000_000_000_000n + BigInt(i) * 1_000_000_000n),
    endTimeUnixNano: String(1_770_000_000_500_000_000n + BigInt(i) * 1_000_000_000n),
    status: { code: 1 },
    attributes: [
      attribute("gen_ai.operation.name", "chat"),
      attribute("ai.prompt.messages", JSON.stringify([{ role: "user", content: `question ${i + 1}` }])),
      attribute("ai.response.text", message),
    ],
  })) }] }] };
}

test("a run with hostile messages stays usable and a long ordinary answer keeps its formatting", async ({ page, request, runPhantom }, info) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("crash", () => errors.push("page crashed"));
  const hostileId = "c1".repeat(16);
  const ordinaryId = "c2".repeat(16);
  for (const body of [trace(hostileId, Object.values(hostile)), trace(ordinaryId, [ordinary])]) {
    expect((await request.post(`${runPhantom.url}/v1/traces`, { data: body })).status()).toBe(200);
  }

  for (const theme of ["light", "dark"] as const) {
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${runPhantom.url}/runs`);
      await page.evaluate(value => localStorage.setItem("runphantom:theme", value), theme);
      await page.goto(`${runPhantom.url}/runs/${hostileId}`);
      const plain = page.locator("[data-markdown-plain]");
      await expect(plain).toHaveCount(4);
      for (const text of [hostile.lists, hostile.html, hostile.emphasis, hostile.maths]) {
        await expect.poll(() => plain.evaluateAll((items, wanted) => items.some(item => item.lastElementChild?.textContent === wanted), text)).toBe(true);
      }
      await expect(page.getByRole("button", { name: "Show formatting anyway" })).toHaveCount(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
      await page.getByRole("button", { name: "Show formatting anyway" }).evaluate(button => button.scrollIntoView({ block: "center" }));
      await page.screenshot({ path: info.outputPath(`plain-${theme}-${width}.png`) });
    }
  }
  await page.goto(`${runPhantom.url}/runs/${hostileId}/span/0000000000000001`);
  await expect(page.locator(".rp-drawer-markdown [data-markdown-plain]").first()).toContainText("end of lists");

  await page.goto(`${runPhantom.url}/runs/${ordinaryId}`);
  await expect(page.locator(".streamdown h2")).toHaveCount(150);
  await expect(page.locator("[data-markdown-plain]")).toHaveCount(0);
  expect(errors).toEqual([]);
});

const wide = (columns: number, rows: string) => "|a".repeat(columns) + "|\n" + "|-".repeat(columns) + "|\n" + rows;
const freezing: Record<string, string | string[]> = {
  "one repeated maths character": "$$\n" + "½".repeat(31_000) + "\n$$",
  "three long maths messages": [1, 2, 3].map(end => "$$\n" + "a+".repeat(15_500) + `\n$$\n\nend ${end}`),
  "wide table, short rows": wide(200, "a\n".repeat(1_000)),
  "wider table, one pipe per row": wide(500, "a|\n".repeat(4_900)),
  "maths macro": "$$\n\\def\\a{" + "\\frac12".repeat(100) + "}" + "\\a".repeat(900) + "\n$$",
  "maths matrix": "$$\n\\begin{matrix}" + "a&".repeat(15_900) + "\\end{matrix}\n$$",
  "maths powers": "$$\n" + "a^b ".repeat(7_950) + "\n$$",
  "unfinished links": "[a](".repeat(8_000),
  "underlined headings": "a\n=\n".repeat(8_000),
  "short lines that continue a quote": "> " + "a\n".repeat(16_000),
  "a bracket that never closes": "[" + "&a".repeat(9_000),
};
Object.entries(freezing).forEach(([name, text], index) => test(`hostile text does not freeze the page: ${name}`, async ({ page, request, runPhantom }, info) => {
  const id = `e${index}`.repeat(16);
  const messages = [text].flat();
  expect((await request.post(`${runPhantom.url}/v1/traces`, { data: trace(id, messages) })).status()).toBe(200);
  await page.addInitScript(() => {
    let last = performance.now();
    Object.assign(window, { longestPause: 0 });
    setInterval(() => {
      const now = performance.now();
      Object.assign(window, { longestPause: Math.max((window as unknown as { longestPause: number }).longestPause, now - last) });
      last = now;
    }, 20);
  });
  await page.goto(`${runPhantom.url}/runs/${id}`, { waitUntil: "commit" });
  await expect(page.locator(".streamdown, [data-markdown-plain]")).toHaveCount(messages.length, { timeout: 30_000 });
  await page.waitForTimeout(300);
  const pause = await page.evaluate(() => (window as unknown as { longestPause: number }).longestPause);
  info.annotations.push({ type: "longest pause", description: `${Math.round(pause)} ms` });
  expect(pause).toBeLessThan(3_000);
}));

test("requested formatting keeps focus and survives a longer version of the message", async ({ page, request, runPhantom }) => {
  const id = "c3".repeat(16);
  const text = ordinary + ordinary;
  const send = async (message: string) => expect((await request.post(`${runPhantom.url}/v1/traces`, { data: trace(id, [message]) })).status()).toBe(200);
  await send(text);
  await page.goto(`${runPhantom.url}/runs/${id}`);
  const button = page.getByRole("button", { name: "Show formatting anyway" });
  await button.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".streamdown h2")).toHaveCount(300);
  expect(await page.evaluate(() => document.activeElement?.contains(document.querySelector(".streamdown")) && document.activeElement !== document.body)).toBe(true);
  await send(`${text}## One more step\n`);
  await expect(page.locator(".streamdown h2")).toHaveCount(301);
  await expect(page.locator("[data-markdown-plain]")).toHaveCount(0);
});
