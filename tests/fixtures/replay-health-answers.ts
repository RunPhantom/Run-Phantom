import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { discoverReplayAgents, ensureAgentEndpointDetailed, loadReplayProjectsRegistry, registerReplayProject, saveAgentsConfig } from "../../src/agents-config";

// Every /health answer comes from here, so that no port of the shared range is opened.
const answers = new Map<number, object>(), home = os.homedir(), state = path.join(home, ".runphantom");
const project = path.join(home, "project"), other = path.join(home, "other"), started = path.join(home, "started");
globalThis.fetch = Object.assign(async (url: Parameters<typeof fetch>[0]) => {
  const answer = answers.get(Number(new URL(String(url)).port)) ?? (fs.existsSync(path.join(started, "own")) && String(url).includes(":61044/") ? { ok: true, eventName: "shop", cwd: project, command: "bun own.ts" } : undefined);
  if (!answer) throw new Error("nobody answers");
  return Response.json(answer);
}, { preconnect: fetch.preconnect }) as typeof fetch;
for (const folder of [project, other]) fs.mkdirSync(path.join(folder, ".runphantom"), { recursive: true });
fs.mkdirSync(started);
for (const [folder, name] of [[project, "own"], [other, "foreign"]]) fs.writeFileSync(path.join(folder, `${name}.ts`), `require("node:fs").writeFileSync(${JSON.stringify(path.join(started, name))}, "");`);
const foreign = { ok: true, cwd: other, command: "bun foreign.ts" };

saveAgentsConfig({ probe: { url: "http://127.0.0.1:6431/replay" } });
answers.set(6431, { ...foreign, eventName: "probe" }); answers.set(61040, { ...foreign, eventName: "probe" });
const found = !!(await ensureAgentEndpointDetailed("probe")).config?.url;
answers.clear();
const addressOnly = { found, registry: loadReplayProjectsRegistry(), again: (await ensureAgentEndpointDetailed("probe")).reason };

fs.writeFileSync(path.join(project, ".runphantom", "agents.yaml"), "shop:\n  command: bun own.ts\n");
await registerReplayProject(project, { validate: false });
const before = JSON.stringify(loadReplayProjectsRegistry());
answers.set(61040, { ...foreign, eventName: "shop", models: ["m-1"] });
await discoverReplayAgents();
const registryChanged = JSON.stringify(loadReplayProjectsRegistry()) !== before;
answers.clear();
answers.set(61041, { ...foreign, eventName: "shop", cwd: project, models: ["m-2"] });
await discoverReplayAgents();
const { lastSeenPort: foundOnNewPort, models } = loadReplayProjectsRegistry()[project].agents.shop;
answers.clear();
const { command } = await ensureAgentEndpointDetailed("shop");

const entry = { cwd: other, command: "bun foreign.ts" };
fs.writeFileSync(path.join(state, "replay-projects.json"), JSON.stringify({ [other]: { configPath: path.join(other, ".runphantom", "agents.yaml"), agents: { stray: entry } }, [project]: { configPath: path.join(project, ".runphantom", "agents.yaml"), agents: { shop: entry } } }));
fs.rmSync(path.join(started, "own"));
const storedEarlier = { withoutProject: (await ensureAgentEndpointDetailed("stray")).reason, overwritten: (await ensureAgentEndpointDetailed("shop")).command };
await Bun.sleep(300);
process.stdout.write(JSON.stringify({ addressOnly, foreignAnswer: { registryChanged, foundOnNewPort, models, command }, storedEarlier, started: fs.readdirSync(started) }));
process.exit(0);
