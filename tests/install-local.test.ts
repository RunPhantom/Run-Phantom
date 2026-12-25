import { afterAll, expect, test } from "bun:test";
import { copyFileSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installBinary, restartNotice, smokeEnvironment } from "../scripts/install-local";

const directory = mkdtempSync(join(tmpdir(), "runphantom-install-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

test("a build is installed over one that is running, or says how to stop it", async () => {
  const installed = join(directory, process.platform === "win32" ? "runphantom.exe" : "runphantom"), next = join(directory, "next");
  copyFileSync(process.execPath, installed);
  writeFileSync(next, "the new build");
  const running = Bun.spawn([installed, "-e", "console.log('up'); setTimeout(() => {}, 60_000)"], { stdout: "pipe" });
  try {
    await running.stdout.getReader().read();
    let refusal = "";
    try { installBinary(next, installed); } catch (error) { refusal = String(error); }
    // Only Windows can keep a running file from being replaced.
    if (process.platform === "win32" && refusal) expect(refusal).toContain('Run "runphantom stop", then install again.');
    else expect([refusal, readFileSync(installed, "utf8")]).toEqual(["", "the new build"]);
    expect(running.exitCode).toBeNull();
    expect(readdirSync(directory).filter(name => name.endsWith(".new"))).toEqual([]);
  } finally { running.kill("SIGKILL"); await running.exited; }
});

test("the check of a new build does not write into the home folder, where a running one keeps its pages", async () => {
  const { stdout } = Bun.spawnSync([process.execPath, "-e", "console.log(require('os').homedir())"], { env: smokeEnvironment(directory, 5912) });
  expect(stdout.toString().trim()).toBe(directory);
});

test("nothing asks for a restart when Run Phantom is not running", async () => {
  expect(await restartNotice(directory)).toBeNull();
});

test("a link to the program stays a link", () => {
  const real = join(directory, "real"), link = join(directory, "link"), next = join(directory, "newer");
  writeFileSync(real, "old"); writeFileSync(next, "new");
  // Windows allows links to files only to some users, so a machine without them has nothing to keep.
  try { symlinkSync(real, link); } catch (error) { if (process.platform !== "win32") throw error; return; }
  installBinary(next, link);
  expect([lstatSync(link).isSymbolicLink(), readFileSync(real, "utf8")]).toEqual([true, "new"]);
});
