#!/usr/bin/env bun
/**
 * Build the files of a GitHub release into build/release: one archive per system and SHA256SUMS, which install.sh reads.
 * The names hold no version, so that releases/latest/download/NAME always works.
 *
 * Usage:
 *   bun scripts/package-release.ts                                # all targets
 *   bun scripts/package-release.ts darwin-arm64 linux-x64
 *   bun scripts/package-release.ts --no-build                     # pack what build/bun holds
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ALL_TARGETS, outputName, plainTar } from "./build-bun";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const RELEASE_DIR = path.join(REPO_ROOT, "build", "release");
const NOTICES = ["LICENSE", "THIRD_PARTY_NOTICES.md"];
const megabytes = (bytes: number) => `${(bytes / 1_000_000).toFixed(1)} MB`;

function run(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): void {
  const { status, error } = spawnSync(command, args, { cwd: REPO_ROOT, stdio: "inherit", ...options });
  if (status !== 0) throw new Error(`${command} ${args.join(" ")} ${error ? `could not start: ${error.message}` : `ended with ${status}`}`);
}

const args = process.argv.slice(2), names = args.filter(arg => arg !== "--no-build");
const targets = names.length ? ALL_TARGETS.filter(target => names.includes(target.slice("bun-".length))) : ALL_TARGETS;
if (names.length > targets.length) {
  console.error(`Usage: bun scripts/package-release.ts [--no-build] [target ...]\nTargets: ${ALL_TARGETS.map(target => target.slice("bun-".length)).join(", ")}`);
  process.exit(2);
}
if (process.platform !== "darwin" && targets.some(target => target.startsWith("bun-darwin-"))) throw new Error("The builds for macOS need its codesign. Build them on a Mac, or name the other targets.");

const { version } = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { version: string };
if (!args.includes("--no-build")) for (const [index, target] of targets.entries()) {
  run(process.execPath, ["scripts/build-bun.ts", `--target=${target}`, ...(index ? ["--skip-ui"] : [])], { env: { ...process.env, RUNPHANTOM_VERSION: version } });
}

// An older archive in this folder would be published with the new ones.
rmSync(RELEASE_DIR, { recursive: true, force: true });
mkdirSync(RELEASE_DIR, { recursive: true });
const sums: string[] = [];
for (const target of targets) {
  const windows = target === "bun-windows-x64", built = path.join(REPO_ROOT, "build", "bun", outputName(target));
  if (!existsSync(built)) throw new Error(`${built} is missing. Run this without --no-build.`);
  if (readFileSync(built).includes(os.homedir() + path.sep)) throw new Error(`${built} contains the path of your home folder.`);
  if (target === `bun-${process.platform}-${process.arch}`) {
    const reported = spawnSync(built, ["version"], { encoding: "utf8" }).stdout?.trim();
    if (reported !== version) throw new Error(`${built} reports version ${reported}, but package.json says ${version}.`);
  }
  const folder = mkdtempSync(path.join(os.tmpdir(), "runphantom-release-"));
  try {
    const program = windows ? "runphantom.exe" : "runphantom", files = [program, ...NOTICES];
    copyFileSync(built, path.join(folder, program));
    for (const name of NOTICES) copyFileSync(path.join(REPO_ROOT, name), path.join(folder, name));
    for (const name of files) chmodSync(path.join(folder, name), name === program ? 0o755 : 0o644);
    const archive = path.join(RELEASE_DIR, `runphantom-${target.slice("bun-".length)}.${windows ? "zip" : "tar.gz"}`);
    if (windows) run("zip", ["-qX", archive, ...files], { cwd: folder });
    else run("tar", [...plainTar(), "-czf", archive, "-C", folder, ...files]);
    sums.push(`${createHash("sha256").update(readFileSync(archive)).digest("hex")}  ${path.basename(archive)}\n`);
    console.log(`[package-release] ${path.relative(REPO_ROOT, archive)}: ${megabytes(statSync(archive).size)}, installed ${megabytes(statSync(built).size)}`);
  } finally { rmSync(folder, { recursive: true, force: true }); }
}
writeFileSync(path.join(RELEASE_DIR, "SHA256SUMS"), sums.join(""));
console.log(`[package-release] version ${version}, ${targets.length} archives and SHA256SUMS in ${path.relative(REPO_ROOT, RELEASE_DIR)}`);
