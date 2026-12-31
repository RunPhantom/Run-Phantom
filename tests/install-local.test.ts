import { afterAll, expect, test } from "bun:test";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { plainTar } from "../scripts/build-bun";
import { installBinary, restartNotice, smokeEnvironment } from "../scripts/install-local";
import { installedProgram } from "../src/source-paths";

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

test.skipIf(process.platform === "win32")("printed commands name the file when the shell would not find this program by its name", () => {
  const chosen = join(directory, "my tools"), other = join(directory, "plain"), linked = join(directory, "linked"), file = join(chosen, "runphantom");
  for (const folder of [chosen, other, linked]) mkdirSync(folder);
  for (const folder of [chosen, other]) writeFileSync(join(folder, "runphantom"), "", { mode: 0o755 });
  symlinkSync(file, join(linked, "runphantom"));
  expect([chosen, linked].map(folder => installedProgram(file, `/usr/bin:${folder}`))).toEqual(["runphantom", "runphantom"]);
  expect([installedProgram(file, "/usr/bin"), installedProgram(file, `${other}:${chosen}`), installedProgram(file, "")]).toEqual(Array(3).fill(`"${file}"`));
  expect(installedProgram(join(other, "runphantom"), "/usr/bin")).toBe(join(other, "runphantom"));
});

test.skipIf(process.platform === "win32")("a published archive does not name the person who built it", () => {
  const folder = join(directory, "packed"); mkdirSync(folder); writeFileSync(join(folder, "file"), "");
  const packed = Bun.spawnSync(["tar", ...plainTar(), "-cf", "-", "-C", folder, "file"]);
  expect(packed.stderr.toString()).toBe("");
  expect(packed.stdout.subarray(108, 124).toString().replaceAll("\0", " ").trim().split(/\s+/).map(Number)).toEqual([0, 0]);
  expect(packed.stdout.subarray(265, 329).toString().replaceAll("\0", " ").trim().split(/\s+/)).toEqual(["root", "root"]);
  if (userInfo().username !== "root") expect(packed.stdout.toString("latin1")).not.toContain(userInfo().username);
});
