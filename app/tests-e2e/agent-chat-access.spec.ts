import { expect, test } from "./fixtures";

const label = (name: string) => `Let ${name} change files and run commands without asking`;

test("the connect card and Settings show the same choice for each coding agent, and it is off at first", async ({ page, runPhantom }) => {
  await page.goto(`${runPhantom.url}/runs`);
  await page.getByRole("button", { name: "Ask Claude Code" }).click();
  const pane = page.getByRole("complementary", { name: "Coding-agent debug chat" });
  const claude = pane.getByRole("switch", { name: label("Claude Code") });
  await expect(claude).toBeEnabled();
  await expect(claude).not.toBeChecked();
  await expect(claude).toHaveAccessibleDescription(/Claude Code can then also replay runs and use every other Run Phantom tool\. Text inside a recorded run could tell it to do any of this\./);

  await claude.click();
  await expect(claude).toBeChecked();
  await pane.getByRole("button", { name: "Codex", exact: true }).click();
  await expect(pane.getByRole("switch", { name: label("Codex") })).not.toBeChecked();
  await pane.getByRole("button", { name: "OpenCode", exact: true }).click();
  await expect(pane.getByRole("switch")).toHaveCount(0);

  await page.goto(`${runPhantom.url}/settings#chat-agent`);
  const section = page.getByRole("region", { name: "Chat beside each page" });
  await expect(section.getByRole("switch", { name: label("Claude Code") })).toBeChecked();
  await expect(section.getByRole("switch", { name: label("Codex") })).not.toBeChecked();
  await section.getByRole("switch", { name: label("Claude Code") }).press("Space");
  await expect(section.getByRole("switch", { name: label("Claude Code") })).not.toBeChecked();
  await expect(section.getByRole("switch", { name: label("Claude Code") })).toBeFocused();
  expect((await (await page.request.get(`${runPhantom.url}/api/agent/access`)).json()).claude.allowed).toBe(false);
});

test("a choice that could not be saved goes back and says so", async ({ page, runPhantom }) => {
  await page.route("**/api/agent/access", route => route.request().method() === "POST" ? route.fulfill({ status: 503, json: { error: "The disk is full" } }) : route.continue());
  await page.goto(`${runPhantom.url}/settings#chat-agent`);
  const claude = page.getByRole("switch", { name: label("Claude Code") });
  await claude.click();
  await expect(page.getByRole("alert")).toHaveText("Your choice was not saved. The disk is full");
  await expect(claude).not.toBeChecked();
});

test("a variable from the environment is named and decides", async ({ page, runPhantom }) => {
  await page.route("**/api/agent/access", route => route.fulfill({ json: { claude: { allowed: true, variable: "RUNPHANTOM_CLAUDE_PERMISSION_MODE" }, codex: { allowed: false, variable: null } } }));
  await page.goto(`${runPhantom.url}/settings#chat-agent`);
  const claude = page.getByRole("switch", { name: label("Claude Code") });
  await expect(claude).toBeChecked();
  await expect(claude).toBeDisabled();
  await expect(claude).toHaveAccessibleDescription(/This is on because RUNPHANTOM_CLAUDE_PERMISSION_MODE is set/);

  await page.setViewportSize({ width: 390, height: 560 });
  await page.goto(`${runPhantom.url}/runs`);
  await page.getByRole("button", { name: "Ask Claude Code" }).click();
  const connect = page.getByRole("button", { name: "Connect Claude Code", exact: true });
  await connect.click();
  await expect(connect).toHaveCount(0);
});
