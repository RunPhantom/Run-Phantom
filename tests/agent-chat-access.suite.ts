import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { agentAccess, RUN_PHANTOM_MCP_TOOLS } from "../src/agent-chat";
import { buildClaudeArgs } from "../src/claude-cli-chat";
import { buildCodexArgs } from "../src/codex-cli-chat";
import { runMcpServer } from "../src/mcp/index";
import { freePort } from "./helpers/free-port";

const VARIABLES = ["RUNPHANTOM_CLAUDE_PERMISSION_MODE", "RUNPHANTOM_CODEX_BYPASS_PERMISSIONS", "RUNPHANTOM_CODEX_SANDBOX", "RUNPHANTOM_CODEX_APPROVAL_POLICY"];
const BYPASS = "--dangerously-bypass-approvals-and-sandbox";
const input = { backendUrl: "http://127.0.0.1:1", content: "Why did it fail?", cwd: "/tmp" };
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
const mode = (allowChanges?: boolean) => after(buildClaudeArgs({ ...input, allowChanges }), "--permission-mode");

describe("arguments", () => {
  const saved = new Map<string, string | undefined>();
  beforeEach(() => { for (const key of VARIABLES) { saved.set(key, process.env[key]); delete process.env[key]; } });
  afterEach(() => { for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });

  test("Claude Code keeps its checks unless the user allowed changes", () => {
    expect([mode(), mode(false), mode(true)]).toEqual(["default", "default", "bypassPermissions"]);
  });

  test("somebody decided for every tool of the server whether it needs the switch", async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcp = await runMcpServer({ url: input.backendUrl, transport: serverTransport });
    const client = new Client({ name: "agent-chat-access-test", version: "1.0.0" });
    try {
      await client.connect(clientTransport);
      const served = (await client.listTools()).tools.map(tool => tool.name);
      expect([...RUN_PHANTOM_MCP_TOOLS.withChecks, ...RUN_PHANTOM_MCP_TOOLS.withSwitch].sort()).toEqual(served.sort());
    } finally {
      await client.close();
      await mcp.close();
    }
  });

  test("with the checks on, Claude Code may use only the listed tools, whatever the user's own settings allow", () => {
    for (const permissionMode of [undefined, "acceptEdits"]) {
      if (permissionMode) process.env.RUNPHANTOM_CLAUDE_PERMISSION_MODE = permissionMode;
      const args = buildClaudeArgs(input);
      expect(after(args, "--allowedTools").split(",")).toEqual(RUN_PHANTOM_MCP_TOOLS.withChecks.map(tool => `mcp__runphantom__${tool}`));
      expect(after(args, "--allowedTools")).not.toMatch(/replay_run|ask_agent|app_act|\*/);
      expect(after(args, "--disallowedTools").split(",")).toEqual(["EnterPlanMode", "ExitPlanMode", ...RUN_PHANTOM_MCP_TOOLS.withSwitch.map(tool => `mcp__runphantom__${tool}`)]);
      expect(after(args, "--disallowedTools")).toContain("mcp__runphantom__replay_run");
      expect(after(args, "--disallowedTools")).not.toContain("permission_prompt");
      expect(after(args, "--append-system-prompt")).toContain("tools that replay a run");
      expect(after(args, "--append-system-prompt")).toContain(permissionMode ? "RUNPHANTOM_CLAUDE_PERMISSION_MODE decides this" : '"Let Claude Code change files and run commands without asking"');
    }
  });

  test("with the switch on, Claude Code gets every Run Phantom tool", () => {
    const args = buildClaudeArgs({ ...input, allowChanges: true });
    expect(after(args, "--allowedTools")).toBe("mcp__runphantom__*");
    expect(after(args, "--disallowedTools")).toBe("EnterPlanMode,ExitPlanMode");
    expect(after(args, "--append-system-prompt")).not.toContain("switched off");
  });

  test("RUNPHANTOM_CLAUDE_PERMISSION_MODE wins over the switch", () => {
    process.env.RUNPHANTOM_CLAUDE_PERMISSION_MODE = "default";
    expect(mode(true)).toBe("default");
    expect(agentAccess("claude", true)).toEqual({ allowed: false, variable: "RUNPHANTOM_CLAUDE_PERMISSION_MODE" });
    process.env.RUNPHANTOM_CLAUDE_PERMISSION_MODE = "bypassPermissions";
    expect(mode(false)).toBe("bypassPermissions");
    expect(agentAccess("claude", false).allowed).toBe(true);
    process.env.RUNPHANTOM_CLAUDE_PERMISSION_MODE = "acceptEdits";
    expect(agentAccess("claude", false).allowed).toBe(true);
  });

  test("Codex runs read-only without approvals, for a new and a resumed chat, and gets only the listed Run Phantom tools", () => {
    for (const resumeSessionId of [null, "session-1"]) {
      const args = buildCodexArgs({ ...input, resumeSessionId });
      expect(args).not.toContain(BYPASS);
      expect(after(args, "--sandbox")).toBe("read-only");
      expect(args).toContain('approval_policy="never"');
      expect(args).toContain('mcp_servers.runphantom.default_tools_approval_mode="approve"');
      const enabled = args.find(arg => arg.startsWith("mcp_servers.runphantom.enabled_tools="));
      expect(JSON.parse(enabled!.split("=")[1])).toEqual([...RUN_PHANTOM_MCP_TOOLS.withChecks]);
      expect(enabled).not.toMatch(/replay_run|ask_agent|app_act/);
      expect(args.at(-1)).toContain("tools that replay a run");
      expect(args.slice(args.indexOf("exec"), -1)).toEqual(resumeSessionId
        ? ["exec", "resume", "--json", "--skip-git-repo-check", "session-1"]
        : ["exec", "--json", "--skip-git-repo-check"]);
      expect(args.at(-1)).toContain('"Let Codex change files and run commands without asking"');
    }
  });

  test("Codex gets the bypass flag only when the user allowed changes", () => {
    const args = buildCodexArgs({ ...input, allowChanges: true });
    expect(args[0]).toBe(BYPASS);
    expect(args).not.toContain("--sandbox");
    expect(args.join(" ")).not.toContain("enabled_tools");
    expect(args.at(-1)).not.toContain("without asking");
  });

  test.each([
    ["0", true, false], ["false", true, false], ["1", false, true], ["true", false, true],
  ])("RUNPHANTOM_CODEX_BYPASS_PERMISSIONS=%s wins over the switch", (value, allowChanges, bypasses) => {
    process.env.RUNPHANTOM_CODEX_BYPASS_PERMISSIONS = value;
    expect(buildCodexArgs({ ...input, allowChanges }).includes(BYPASS)).toBe(bypasses);
    expect(agentAccess("codex", allowChanges)).toEqual({ allowed: bypasses, variable: "RUNPHANTOM_CODEX_BYPASS_PERMISSIONS" });
  });

  test("a sandbox from the environment is used, and one that lets Codex write is shown as allowed", () => {
    process.env.RUNPHANTOM_CODEX_SANDBOX = "workspace-write";
    process.env.RUNPHANTOM_CODEX_APPROVAL_POLICY = "on-request";
    const args = buildCodexArgs({ ...input, allowChanges: true });
    expect(args).not.toContain(BYPASS);
    expect(after(args, "--sandbox")).toBe("workspace-write");
    expect(args.join(" ")).toContain("enabled_tools");
    expect(args).toContain('approval_policy="on-request"');
    expect(agentAccess("codex", false)).toEqual({ allowed: true, variable: "RUNPHANTOM_CODEX_SANDBOX" });
  });
});

// The stand-ins are shell scripts.
describe.skipIf(process.platform === "win32")("the daemon", () => {
  let home: string, url: string, daemon: ChildProcess | undefined;
  const state = () => path.join(home, ".runphantom", "agent-provider.json");
  const post = (route: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${url}${route}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  const access = async () => (await fetch(`${url}/api/agent/access`)).json();
  async function startedWith(program: string): Promise<string[]> {
    expect((await post("/api/agent/messages", { content: "Why did it fail?", cwd: home })).status).toBe(200);
    return readFileSync(path.join(home, `${program}.args`), "utf8").split("\0");
  }

  async function start(): Promise<void> {
    const port = await freePort();
    url = `http://127.0.0.1:${port}`;
    daemon = spawn(process.execPath, ["--no-env-file", path.resolve(import.meta.dir, "../src/index.ts"), "serve"], {
      cwd: home, stdio: "ignore",
      env: {
        HOME: home, PATH: `${path.join(home, "bin")}:${process.env.PATH}`, RUNPHANTOM_PORT: String(port),
        RUNPHANTOM_CLAUDE_BIN: path.join(home, "bin", "claude"), RUNPHANTOM_CODEX_BIN: path.join(home, "bin", "codex"),
      },
    });
    const deadline = Date.now() + 15_000;
    while (!await fetch(`${url}/health`).then(response => response.ok, () => false)) {
      if (Date.now() > deadline || daemon.exitCode !== null) throw new Error("The daemon did not start");
      await Bun.sleep(50);
    }
  }
  async function stop(): Promise<void> {
    if (!daemon || daemon.exitCode !== null) return;
    const closed = once(daemon, "exit");
    daemon.kill("SIGTERM");
    await closed;
  }

  beforeEach(() => {
    home = mkdtempSync(path.join(realpathSync(tmpdir()), "rp-chat-access-"));
    mkdirSync(path.join(home, "bin"));
    mkdirSync(path.join(home, ".runphantom"));
    for (const [program, answer] of [
      ["claude", '{"type":"result","subtype":"success","is_error":false,"result":"stub reply"}'],
      ["codex", '{"type":"item.completed","item":{"type":"agent_message","text":"stub reply"}}'],
    ]) {
      const file = path.join(home, "bin", program);
      writeFileSync(file, `#!/bin/sh\nprintf '%s\\0' "$@" > '${home}/${program}.args'\necho '${answer}'\n`);
      chmodSync(file, 0o755);
    }
  });
  afterEach(async () => { await stop(); rmSync(home, { recursive: true, force: true }); });

  test("starts both programs with their checks on after an update, keeps a choice for each and passes it on", async () => {
    writeFileSync(state(), JSON.stringify({ provider: "claude", updated_at: "2026-12-01T00:00:00.000Z" }));
    await start();
    expect(await access()).toEqual({ claude: { allowed: false, variable: null }, codex: { allowed: false, variable: null } });
    expect(after(await startedWith("claude"), "--permission-mode")).toBe("default");

    expect(await (await post("/api/agent/access", { provider: "claude", allowed: true })).json())
      .toEqual({ claude: { allowed: true, variable: null }, codex: { allowed: false, variable: null } });
    expect(after(await startedWith("claude"), "--permission-mode")).toBe("bypassPermissions");

    expect((await post("/api/agent/provider", { provider: "codex" })).ok).toBe(true);
    expect(after(await startedWith("codex"), "--sandbox")).toBe("read-only");

    await stop();
    await start();
    expect(await access()).toEqual({ claude: { allowed: true, variable: null }, codex: { allowed: false, variable: null } });
    expect((await (await fetch(`${url}/api/agent/provider`)).json())).toEqual({ provider: "codex" });
    expect((await post("/api/agent/access", { provider: "claude", allowed: false })).ok).toBe(true);
    expect((await access()).claude.allowed).toBe(false);
  }, 40_000);

  test("refuses to save the choice for another website, for OpenCode and for anything but true or false", async () => {
    await start();
    const choice = { provider: "claude", allowed: true };
    expect((await post("/api/agent/access", choice, { Origin: "https://example.com" })).status).toBe(403);
    expect((await post("/api/agent/access", choice, { Origin: "http://127.0.0.1:9" })).status).toBe(403);
    expect((await post("/api/agent/access", choice, { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect((await post("/api/agent/access", { provider: "opencode", allowed: true })).status).toBe(400);
    expect((await post("/api/agent/access", { provider: "claude", allowed: "true" })).status).toBe(400);
    expect(existsSync(state())).toBe(false);
    expect((await post("/api/agent/access", choice, { Origin: url })).status).toBe(200);
  }, 30_000);
});
