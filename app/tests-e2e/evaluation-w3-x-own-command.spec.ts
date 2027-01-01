import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DatasetFileV2, ExperimentSummary } from "../../src/evaluations/protocol";
import { expect, test } from "./fixtures";
import { capture } from "./local-agent-fixture";

const root = path.resolve(import.meta.dirname, "../.."), program = process.platform === "win32" ? `bun "${path.join(root, "src/index.ts")}"` : `"${path.join(root, "bin/runphantom-dev")}"`;
const LONG = "Never refund twice for one order, even when the customer asks again in the same conversation";
const file: DatasetFileV2 = { format: "runphantom-evaluations/v2", key: "support-agent", name: "Support agent",
  cases: ["Refund needs confirmation", LONG, "Cancel an order"].map((name, index) => ({ key: `case-${index + 1}`, name, input: `Order ${index + 1}`, rules: [{ kind: "output", operation: "equals", value: "ok" }] })) };

test("a dataset shows the command to run it, and the result of that command opens in the app", async ({ page, request, context, runPhantom: { url, port } }, info) => {
  const directory = info.outputPath("project"), saved = await request.post(`${url}/api/evaluations/datasets/import`, { data: file });
  expect(saved.status()).toBe(201);
  const { datasetId } = await saved.json() as { datasetId: string };
  await page.goto(`${url}/evaluations/datasets/${datasetId}?version=latest`);
  const line = page.getByRole("region", { name: "Run with your own command" }), shown = `${program} eval exec support-agent.json --url http://127.0.0.1:${port} -- bun agent.ts`;
  await expect(line.getByLabel("Command to run these cases")).toHaveText(shown);
  await capture(page, name => info.outputPath(name), "own-command", '[aria-label="Run with your own command"]');
  // Copying works by keyboard, and says that it worked.
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await line.getByRole("button", { name: "Copy command" }).focus();
  await page.keyboard.press("Enter");
  await expect(line.getByRole("status").filter({ hasText: "Copied" })).toHaveCount(1);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(shown);

  // The second case leaves no trace, and the third answers wrongly.
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "support-agent.json"), JSON.stringify(file));
  await writeFile(path.join(directory, "plan.json"), JSON.stringify({ "Order 2": { trace: "none" }, "Order 3": { output: "no" } }));
  const child = spawn("bun", ["--no-env-file", path.join(root, "src/index.ts"), "eval", "exec", "support-agent.json", "--url", url, "--allow-side-effects", "--trace-wait", "1", "--", "bun", "--no-env-file", path.join(root, "tests/fixtures/command-agent.ts")], { cwd: directory, stdio: ["ignore", "pipe", "pipe"] });
  let output = ""; child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); }); child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  const [code] = await once(child, "close") as [number];
  expect(code, output).toBe(1);
  const [{ id, summary }] = await (await request.get(`${url}/api/evaluations/experiments`)).json() as ExperimentSummary[];
  expect([summary.pass, summary.fail, summary.inconclusive]).toEqual([1, 1, 1]);
  const link = /Open the result: (\S+)/.exec(output)?.[1];
  expect(link).toBe(`${url}/evaluations/experiments/${id}`);
  await page.goto(link!);
  const results = page.getByRole("main");
  await expect(results).toContainText("Refund needs confirmation"); await expect(results).toContainText("1 could not be checked"); await expect(results).toContainText(LONG);
  await capture(page, name => info.outputPath(name), "own-command-result", "main");
  // Whoever opens the case reads why it could not be checked, without the terminal of the person who ran it.
  await results.getByText(LONG).first().click();
  await expect(page.getByRole("complementary", { name: "Case details" })).toContainText("No trace arrived within 1 s.");
  await capture(page, name => info.outputPath(name), "own-command-case", "main");
});
