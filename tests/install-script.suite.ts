import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

const INSTALLER = path.resolve(import.meta.dir, "../install.sh");
const TARGETS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"];
const LATEST = "/latest/download/";
const SOURCE = "Install it from source instead: https://github.com/RunPhantom/Run-Phantom#install";
const NOTHING = "Run Phantom was not installed, and nothing was changed: ";
type Answer = Buffer | string | ((reply: ServerResponse) => void);

let root: string, home: string, server: Server, address: string, archive: Buffer;
let files: Map<string, Answer>, asked: string[];

const fake = (text: string) => `#!/bin/sh\n# ${text}\ncase $1 in version) echo 0.1.0 ;; status) exit "\${FAKE_STATUS:-1}" ;; *) exit 9 ;; esac\n`;
function pack(program: string): Buffer {
  const folder = mkdtempSync(path.join(root, "pack-"));
  writeFileSync(path.join(folder, "runphantom"), program, { mode: 0o755 }); writeFileSync(path.join(folder, "LICENSE"), "MIT");
  const packed = Bun.spawnSync(["tar", "-czf", "-", "-C", folder, "runphantom", "LICENSE"]);
  rmSync(folder, { recursive: true });
  return packed.stdout as Buffer;
}
const sums = (bytes: Buffer, names = TARGETS) => names.map(name => `${createHash("sha256").update(bytes).digest("hex")}  runphantom-${name}.tar.gz\n`).join("");
/** Every kind of machine gets the same file, so that the tests run on each of them. */
function release(bytes: Buffer, at = LATEST) {
  files.set(`${at}SHA256SUMS`, sums(bytes));
  for (const name of TARGETS) files.set(`${at}runphantom-${name}.tar.gz`, bytes);
}
const program = (folder = path.join(home, ".local/bin")) => path.join(folder, "runphantom");
function older(folder?: string) { mkdirSync(path.dirname(program(folder)), { recursive: true }); writeFileSync(program(folder), "the older one", { mode: 0o755 }); }
/** Everything below the folder of this test, so that nothing can be written unseen. */
const written = () => readdirSync(home, { recursive: true, encoding: "utf8" }).filter(name => !statSync(path.join(home, name)).isDirectory()).sort();
/** Stands in for a tool of another system. */
function stub(name: string, script: string) { mkdirSync(path.join(root, "stubs"), { recursive: true }); writeFileSync(path.join(root, "stubs", name), `#!/bin/sh\n${script}\n`, { mode: 0o755 }); }

interface Run { shell?: string; env?: Record<string, string>; script?: string; before?: string }
async function install(args: string[] = [], { shell = "sh", env = {}, script, before = "" }: Run = {}) {
  const command = script === undefined && !before ? [shell, INSTALLER, ...args] : before ? [shell, "-c", `${before}; . "$0"`, INSTALLER, ...args] : [shell, "-s", "--", ...args];
  const child = Bun.spawn(command, { cwd: home, stdin: script === undefined ? "ignore" : new Blob([script]), stdout: "pipe", stderr: "pipe",
    env: { HOME: home, TMPDIR: home, SHELL: "/bin/zsh", PATH: `${path.join(root, "stubs")}:${process.env.PATH}`, RUNPHANTOM_RELEASES_URL: address, ...env } });
  const [code, out, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out, error };
}

beforeEach(async () => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "runphantom-installer-"))); home = path.join(root, "home"); mkdirSync(home);
  files = new Map(); asked = [];
  server = createServer((request, reply) => {
    asked.push(request.url!);
    const answer = files.get(request.url!);
    if (typeof answer === "function") answer(reply); else if (answer === undefined) reply.writeHead(404).end("Not Found"); else reply.end(answer);
  });
  await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", resolve); });
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  archive = pack(fake("new"));
});
afterEach(async () => {
  server.closeAllConnections(); await new Promise(resolve => { server.close(resolve); });
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("install.sh", () => {
  for (const shell of ["dash", "bash"].filter(name => Bun.which(name))) test(`${shell} installs through a pipe, and then updates`, async () => {
    release(archive);
    const script = readFileSync(INSTALLER, "utf8"), first = await install([], { shell, script });
    expect(first).toMatchObject({ code: 0, error: "" });
    expect(first.out).toContain(`Run Phantom 0.1.0 is installed: ${program()}\n`);
    expect(first.out).toEndWith("Start it, and it opens in your browser:\n\n  runphantom\n");
    expect(first.out).not.toContain("still running");
    expect(readFileSync(program(), "utf8")).toBe(fake("new"));
    expect(statSync(program()).mode & 0o777).toBe(0o755);

    release(pack(fake("newer")));
    const second = await install([], { shell, script, env: { FAKE_STATUS: "0" } });
    expect(second).toMatchObject({ code: 0, error: "" });
    expect(second.out).toEndWith("Run Phantom is still running from before this installation. Restart it, your runs are kept:\n\n  runphantom stop\n  runphantom\n");
    expect(readFileSync(program(), "utf8")).toBe(fake("newer"));
    expect(written()).toEqual([".local/bin/runphantom"]);
  });

  test("takes the asked version, with or without its v, and says when there is none", async () => {
    release(archive, "/download/v0.2.0/");
    for (const version of [["--version", "0.2.0"], ["--version=v0.2.0"]]) expect((await install(version)).code).toBe(0);
    expect(new Set(asked.map(url => path.dirname(url)))).toEqual(new Set(["/download/v0.2.0"]));
    const missing = await install(["--version", "9.9.9"]);
    expect(missing).toMatchObject({ code: 1, error: `${NOTHING}there is no release 9.9.9.\nThese exist: ${address}\n` });
  });

  test("a folder with spaces and signs of the shell, whose uninstall mark is beside the program", async () => {
    release(archive);
    const folder = path.join(home, "my $tools `x` \"y\"");
    const { code, out } = await install(["--install-dir", folder]);
    expect(code).toBe(0);
    expect(readdirSync(folder).sort()).toEqual([".runphantom-installed", "runphantom"]);
    // The printed line, typed as it is.
    const line = out.split("\n").find(text => text.startsWith("  export PATH="))!;
    expect(Bun.spawnSync(["sh", "-c", `${line}\ncommand -v runphantom`], { env: { PATH: "/usr/bin:/bin" } }).stdout.toString()).toBe(`${program(folder)}\n`);
    expect((await install(["--install-dir=~/tilde/"])).out).toContain(`installed: ${home}/tilde/runphantom\n`);
    expect((await install(["--install-dir", "relative"])).out).toContain(`installed: ${home}/relative/runphantom\n`);
  });

  test("names the line and the file for each shell, and is quiet when the folder is in PATH", async () => {
    release(archive);
    const folder = path.dirname(program()), bash = process.platform === "darwin" ? "~/.bash_profile" : "~/.bashrc";
    for (const [shell, file] of [["/bin/zsh", "~/.zshrc"], ["/usr/bin/bash", bash], ["", "~/.profile"]]) {
      expect((await install([], { env: { SHELL: shell } })).out).toContain(`${folder} is not in your PATH yet. Type this line now, and add it to ${file} for new terminals:\n\n  export PATH="${folder}:$PATH"\n`);
    }
    expect((await install([], { env: { SHELL: "/opt/homebrew/bin/fish" } })).out).toContain(`Type this line once:\n\n  fish_add_path "${folder}"\n`);
    expect((await install([], { env: { PATH: `${process.env.PATH}:${folder}` } })).out).not.toMatch(/PATH/);
    stub("runphantom", "exit 1");
    const hidden = (await install([], { env: { PATH: `${path.join(root, "stubs")}:${process.env.PATH}:${folder}` } })).out;
    expect(hidden).toContain(`Your PATH finds another runphantom first: ${path.join(root, "stubs/runphantom")}\n`);
    expect(hidden).toEndWith(`\n\n  "${program()}"\n`);
    expect(written()).toEqual([".local/bin/runphantom"]);
  }, 30_000);

  test("removes what an installation left that was killed long ago, and not that of one at work", async () => {
    release(archive); older();
    const folder = path.dirname(program()), dead = path.join(folder, ".runphantom-install.AbC123"), atWork = path.join(folder, ".runphantom-install.XyZ789"), other = path.join(folder, "other");
    for (const name of [dead, atWork, other]) { mkdirSync(name); writeFileSync(path.join(name, "SHA256SUMS"), ""); }
    for (const name of [dead, other]) utimesSync(name, new Date(Date.now() - 3 * 86_400_000), new Date(Date.now() - 3 * 86_400_000));
    expect(await install()).toMatchObject({ code: 0, error: "" });
    expect(readdirSync(folder).sort()).toEqual([path.basename(atWork), "other", "runphantom"]);
  });

  const cutOff = (reply: ServerResponse) => { reply.writeHead(200, { "content-length": archive.length }); reply.write(archive.subarray(0, 100), () => reply.destroy()); };
  const all = (answer: Answer | undefined) => { for (const name of TARGETS) if (answer === undefined) files.delete(`${LATEST}runphantom-${name}.tar.gz`); else files.set(`${LATEST}runphantom-${name}.tar.gz`, answer); };
  const failures: [name: string, prepare: () => Run | void, what: string | RegExp, advice: string][] = [
    ["no release", () => { files.clear(); }, "there is no release to download yet.", SOURCE],
    ["a wrong checksum", () => { all(pack(fake("changed on the way"))); }, /the checksum of runphantom-\S+ is wrong/, "Run this again."],
    ["a file that is not there", () => { all(undefined); }, /the release does not have runphantom-\S+, although it should\./, SOURCE],
    ["a download that is cut off", () => { all(cutOff); }, /runphantom-\S+ could not be downloaded\./, "Check the network"],
    ["no server", () => ({ env: { RUNPHANTOM_RELEASES_URL: "http://127.0.0.1:1" } }), "/SHA256SUMS could not be downloaded.", "Check the network"],
    ["a page in place of the checksums", () => { files.set(`${LATEST}SHA256SUMS`, "<html>Sign in to this network</html>"); }, "is not a list of checksums.", "Try another network."],
    ["a release without this machine", () => { files.set(`${LATEST}SHA256SUMS`, sums(archive, ["windows-x64"])); }, "this release has no build for", SOURCE],
    ["a program that does not start", () => { release(pack("#!/bin/sh\necho 'needs a newer system' >&2; exit 1\n")); }, "the program does not start on this computer. needs a newer system", SOURCE],
    ["an archive without the program", () => { release(Buffer.from("not an archive")); }, "could not be unpacked in", "Is the disk full?"],
    // Stands in for a full disk: no file may get longer than one block.
    ["a disk without room", () => { release(Buffer.concat([archive, Buffer.alloc(200_000, 1)])); return { before: "trap '' XFSZ; ulimit -f 8" }; }, "could not be written to", "Is the disk full?"],
    ["an unknown processor", () => { stub("uname", 'if [ "$1" = -s ]; then echo Linux; else echo riscv64; fi'); }, "there is no build for a riscv64 processor.", SOURCE],
    ["an unknown system", () => { stub("uname", "echo FreeBSD"); }, "there is no build for FreeBSD.", SOURCE],
    ["Alpine", () => { stub("uname", 'if [ "$1" = -s ]; then echo Linux; else echo x86_64; fi'); stub("ldd", "echo 'musl libc (x86_64)' >&2; exit 1"); }, "there is no build for Alpine", SOURCE],
  ];
  for (const [name, prepare, what, advice] of failures) test(`${name}: keeps the older program and says what to do`, async () => {
    release(archive);
    const options = prepare() ?? {}, fresh = await install([], options);
    expect(readdirSync(home)).toEqual([]);
    older();
    const { code, out, error } = await install([], options);
    expect([fresh.code, code]).toEqual([1, 1]);
    expect(error).toMatch(what); expect(error).toStartWith(NOTHING); expect(error).toContain(advice);
    expect(error.trimEnd().split("\n")).toHaveLength(2);
    expect(out).not.toContain("is installed");
    expect(readFileSync(program(), "utf8")).toBe("the older one");
    expect(readdirSync(home, { recursive: true, encoding: "utf8" }).sort()).toEqual([".local", ".local/bin", ".local/bin/runphantom"]);
  }, 30_000);

  test("a folder that cannot be written, and one that already has a folder of that name", async () => {
    release(archive);
    writeFileSync(path.join(home, "file"), "");
    const refused = await install(["--install-dir", path.join(home, "file/bin")]);
    expect(refused).toMatchObject({ code: 1, error: expect.stringContaining(`${home}/file/bin cannot be written.\nChoose a folder of your own with --install-dir DIR`) });
    older();
    chmodSync(path.dirname(program()), 0o555);
    try { if (process.getuid!() !== 0) expect(await install()).toMatchObject({ code: 1, error: expect.stringContaining("cannot be written.") }); }
    finally { chmodSync(path.dirname(program()), 0o755); }
    expect(readFileSync(program(), "utf8")).toBe("the older one");
    mkdirSync(path.join(home, "taken/runphantom"), { recursive: true });
    expect((await install(["--install-dir", path.join(home, "taken")])).error).toContain("taken/runphantom is a folder.");
    expect(asked).toEqual([]);
  });

  test("a Mac with an Apple chip gets its own build in a shell under Rosetta, and an old one does not", async () => {
    release(archive);
    stub("uname", 'if [ "$1" = -s ]; then echo Darwin; else echo x86_64; fi');
    stub("sysctl", "echo 1");
    expect((await install()).out).toContain("Downloading runphantom-darwin-arm64.tar.gz.");
    stub("sysctl", "exit 1");
    expect((await install()).out).toContain("Downloading runphantom-darwin-x64.tar.gz.");
  });

  for (const only of [["curl", "shasum"], ["curl", "sha256sum"], ["wget", "sha256sum"]]) test.skipIf(!only.every(name => Bun.which(name)))(`works with only ${only.join(" and ")}`, async () => {
    const tools = path.join(root, "tools"); mkdirSync(tools);
    for (const name of [...only, "sh", "uname", "ldd", "sysctl", "tar", "gzip", "grep", "awk", "sed", "head", "tail", "find", "mktemp", "mkdir", "rmdir", "rm", "mv", "touch", "chmod", "dirname", "cat"]) { const file = Bun.which(name); if (file) symlinkSync(file, path.join(tools, name)); }
    const run = () => install([], { shell: path.join(tools, "sh"), env: { PATH: `${tools}:${path.dirname(program())}` } });
    expect((await run()).error).toBe(`${NOTHING}there is no release to download yet.\n${SOURCE}\n`);
    release(archive);
    expect(await run()).toMatchObject({ code: 0, error: "", out: expect.not.stringContaining("PATH") });
    expect(readFileSync(program(), "utf8")).toBe(fake("new"));
    all(cutOff); older();
    expect((await run()).error).toContain("could not be downloaded.");
    all(pack(fake("changed")));
    expect((await run()).error).toContain("is wrong");
    expect(readFileSync(program(), "utf8")).toBe("the older one");
  }, 60_000);

  test("a script that was cut off runs nothing, wherever the cut is", async () => {
    release(archive);
    const script = readFileSync(INSTALLER, "utf8").trimEnd(), end = script.lastIndexOf("\n") + 1;
    const cuts = [...script.matchAll(/\n/g)].map(match => match.index).filter((_, at) => at % 4 === 0);
    for (let at = end; at < script.length; at++) cuts.push(at);
    for (const shell of ["dash", "bash"].filter(name => Bun.which(name))) await Promise.all([0, 1, 2, 3].map(async lane => {
      for (const [at, cut] of cuts.entries()) if (at % 4 === lane) await install(["--install-dir", path.join(home, "chosen")], { shell, script: script.slice(0, cut) });
    }));
    expect([asked, existsSync(path.join(home, "chosen")), readdirSync(home)]).toEqual([[], false, []]);
  }, 60_000);

  test("wrong options change nothing and end with 2, and help ends with 0", async () => {
    for (const [args, says] of [[["--prefix"], "Unknown option: --prefix."], [["--version"], "--version needs a value."], [["--version", "../x"], "--version needs a version"], [["--install-dir="], "--install-dir needs a folder."], [["--install-dir", "--help"], "--install-dir needs a folder."]] as const) {
      expect(await install([...args])).toMatchObject({ code: 2, out: "", error: expect.stringContaining(says) });
    }
    expect(await install(["--help"])).toMatchObject({ code: 0, error: "", out: expect.stringContaining("--install-dir DIR") });
    expect([asked, readdirSync(home)]).toEqual([[], []]);
  });
});
