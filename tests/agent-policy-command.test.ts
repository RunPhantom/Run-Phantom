import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { policyAgents, policyCommand } from "../app/src/components/settings/agent-policy";
import { parseExecutionPolicy, readExecutionPolicyFile } from "../src/evaluations/execution-endpoint";
import { ownerFilesSupported } from "../src/owner-file";

const agent = { name: "support-agent", url: "http://127.0.0.1:61020/replay" }, FILE = "~/.runphantom/dataset-execution-policy.json";

test("only agents that a policy can name are offered", () => {
  expect(policyAgents({
    "support-agent": { url: agent.url }, "my agent": { url: agent.url }, "$(id)": { url: agent.url }, "by-name": { url: "http://localhost:61020/replay" },
    remote: { url: "http://192.0.2.1:61020/replay" }, query: { url: `${agent.url}?a='` }, login: { url: "http://a:b@127.0.0.1:61020/replay" }, broken: { url: "no" }, none: {}, six: { url: "http://[::1]:61021/replay" },
  })).toEqual([{ name: "six", url: "http://[::1]:61021/replay" }, agent]);
});

test("the command holds a policy that the daemon accepts", () => {
  const json = policyCommand(agent, FILE).split("<<'JSON'\n")[1].split("\nJSON")[0];
  expect(parseExecutionPolicy(JSON.parse(json))).toMatchObject({ enabled: true, endpoints: [{ endpointName: agent.name, url: agent.url, costMode: "free_local", maximumTotalMicrousd: 0 }] });
});

test.if(ownerFilesSupported)("the command writes a private file once and never replaces one", () => {
  const home = mkdtempSync(join(tmpdir(), "rp-policy-")), file = join(home, ".runphantom", "dataset-execution-policy.json");
  const run = (name: string) => Bun.spawnSync(["sh", "-c", policyCommand({ ...agent, name }, FILE)], { env: { PATH: process.env.PATH ?? "", HOME: home }, stderr: "pipe" });
  try {
    mkdirSync(join(home, ".runphantom"), { mode: 0o700 });
    expect(run("support-agent").exitCode).toBe(0);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readExecutionPolicyFile(file).policy.endpoints[0].endpointName).toBe("support-agent");
    const before = readFileSync(file, "utf8"), again = run("other-agent");
    expect(again.exitCode).not.toBe(0);
    expect(again.stderr.toString()).not.toBe("");
    expect(readFileSync(file, "utf8")).toBe(before);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
