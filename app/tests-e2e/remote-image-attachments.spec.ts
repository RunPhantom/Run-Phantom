import { expect, test } from "./fixtures";

const RUN_ID = "00000000000000000000000000000d01";
const REMOTE = "https://images.example/receipt.png";
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`a remote image attachment is fetched only when asked for at ${viewport.width}px`, async ({ page, request, runPhantom }, testInfo) => {
    await page.setViewportSize(viewport);
    const requests: string[] = [];
    await page.route("https://images.example/**", route => {
      requests.push(route.request().url());
      return route.fulfill({ contentType: "image/png", body: Buffer.from(PIXEL, "base64") });
    });
    const now = Date.now();
    const input = [{ role: "user", content: [
      { type: "text", text: "Read this receipt" },
      { type: "image", image: REMOTE },
      { type: "image", image: `data:image/png;base64,${PIXEL}` },
    ] }];
    const response = await request.post(`${runPhantom.url}/v1/traces`, { data: { resourceSpans: [{ scopeSpans: [{ spans: [{
      traceId: RUN_ID, spanId: "0000000000000d01", name: "chat",
      startTimeUnixNano: String(BigInt(now) * 1_000_000n), endTimeUnixNano: String(BigInt(now + 5) * 1_000_000n),
      attributes: [
        { key: "gen_ai.operation.name", value: { stringValue: "chat" } },
        { key: "ai.prompt.messages", value: { stringValue: JSON.stringify(input) } },
        { key: "ai.response.text", value: { stringValue: "The total is 12." } },
      ],
    }] }] }] } });
    expect(response.ok()).toBe(true);
    await page.goto(`${runPhantom.url}/runs/${RUN_ID}`);
    await expect(page.getByText("Read this receipt", { exact: true }).first()).toBeVisible();

    const load = page.getByRole("button", { name: "Load attached image 1 of 2 from images.example", exact: true });
    await expect(load).toBeVisible();
    await expect(page.getByRole("img", { name: "Attached image 2 of 2", exact: true })).toBeVisible();
    await expect(page.getByRole("img", { name: "Attached image 1 of 2", exact: true })).toHaveCount(0);
    expect(requests).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath("not-loaded.png") });

    await load.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("img", { name: "Attached image 1 of 2", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Open attached image 1 of 2 in a new tab", exact: true })).toBeFocused();
    expect(requests).toEqual([REMOTE]);
  });
}
