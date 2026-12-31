import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  getStoredSecret,
  RUNPHANTOM_SECRET_STORE_PATH_ENV,
  setStoredSecret,
} from "../src/secret-store";

const originalStorePath = process.env[RUNPHANTOM_SECRET_STORE_PATH_ENV];
const temporaryRoots: string[] = [];

function temporaryRoot(): string {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "runphantom-secret-store-"));
  temporaryRoots.push(root);
  return root;
}

afterEach(() => {
  if (originalStorePath === undefined) delete process.env[RUNPHANTOM_SECRET_STORE_PATH_ENV];
  else process.env[RUNPHANTOM_SECRET_STORE_PATH_ENV] = originalStorePath;
  for (const root of temporaryRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe.serial("secret store filesystem security", () => {
  test("repairs owner-controlled legacy permissions before reading or writing", () => {
    const stateDirectory = path.join(temporaryRoot(), "state");
    const storePath = path.join(stateDirectory, "secrets.json");
    fs.mkdirSync(stateDirectory, { mode: 0o755 });
    if (process.platform !== "win32") fs.chmodSync(stateDirectory, 0o755);
    process.env[RUNPHANTOM_SECRET_STORE_PATH_ENV] = storePath;

    expect(getStoredSecret("anthropic")).toBeNull();
    if (process.platform !== "win32") {
      expect(fs.statSync(stateDirectory).mode & 0o777).toBe(0o700);
    }

    setStoredSecret("anthropic", "test-secret");
    expect(getStoredSecret("anthropic")).toBe("test-secret");
    if (process.platform !== "win32") {
      expect(fs.statSync(storePath).mode & 0o777).toBe(0o600);
    }
  });

  test("does not repeat what a damaged store holds", () => {
    const storePath = path.join(temporaryRoot(), "secrets.json");
    process.env[RUNPHANTOM_SECRET_STORE_PATH_ENV] = storePath;
    fs.writeFileSync(storePath, '{"gemini": AIzaInventedKeyWithoutQuotes}', { mode: 0o600 });
    let message = "";
    try { getStoredSecret("gemini"); } catch (error) { message = (error as Error).message; }
    expect(message).toContain(`${storePath} is not valid JSON`);
    expect(message).not.toContain("AIza");
  });

  test("rejects a symlinked store directory", () => {
    const root = temporaryRoot();
    const target = path.join(root, "target");
    const link = path.join(root, "linked-state");
    fs.mkdirSync(target, { mode: 0o700 });
    fs.symlinkSync(target, link, "dir");
    process.env[RUNPHANTOM_SECRET_STORE_PATH_ENV] = path.join(link, "secrets.json");

    // A link that root owns passes the check of each path component, so for root the check of the directory refuses it.
    const refusal = process.getuid?.() === 0 ? "refusing symlinked secret-store directory" : "refusing symlinked secret-store path component";
    expect(() => getStoredSecret("openai")).toThrow(`${refusal}: ${link}`);
    expect(() => setStoredSecret("openai", "test-secret")).toThrow(`${refusal}: ${link}`);
    expect(fs.readdirSync(target)).toEqual([]);
  });

  // macOS /tmp -> private/tmp is the common case; ostree systems link /home -> var/home.
  const rootLink = (() => {
    if (process.platform === "win32" || process.getuid?.() === 0) return null;
    for (const entry of fs.readdirSync("/")) {
      const link = path.join("/", entry);
      try {
        const stats = fs.lstatSync(link);
        if (!stats.isSymbolicLink() || stats.uid !== 0) continue;
        const target = fs.realpathSync(link);
        fs.accessSync(target, fs.constants.W_OK);
        if (fs.statSync(target).isDirectory()) return { link, target };
      } catch { /* not a usable system link */ }
    }
    return null;
  })();

  test.skipIf(rootLink === null)("reads and writes through a root-owned system link such as macOS /tmp", () => {
    const real = fs.mkdtempSync(path.join(rootLink!.target, "runphantom-secret-store-"));
    temporaryRoots.push(real);
    const throughLink = path.join(rootLink!.link, path.relative(rootLink!.target, real));
    const storePath = path.join(throughLink, "state", "secrets.json");
    process.env[RUNPHANTOM_SECRET_STORE_PATH_ENV] = storePath;

    expect(getStoredSecret("openai")).toBeNull();
    setStoredSecret("openai", "test-secret");
    expect(getStoredSecret("openai")).toBe("test-secret");
    expect(fs.statSync(path.join(real, "state", "secrets.json")).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(real, "state")).mode & 0o777).toBe(0o700);
  });

  test.skipIf(rootLink === null)("still refuses a user-owned link below a root-owned system link", () => {
    const real = fs.mkdtempSync(path.join(rootLink!.target, "runphantom-secret-store-"));
    temporaryRoots.push(real);
    fs.mkdirSync(path.join(real, "target"), { mode: 0o700 });
    fs.symlinkSync(path.join(real, "target"), path.join(real, "linked-state"), "dir");
    const throughLink = path.join(rootLink!.link, path.relative(rootLink!.target, real));
    process.env[RUNPHANTOM_SECRET_STORE_PATH_ENV] = path.join(throughLink, "linked-state", "secrets.json");

    expect(() => getStoredSecret("openai")).toThrow(/symlinked secret-store path component/i);
  });
});
