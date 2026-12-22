import { describe, expect, test } from "bun:test";
import { chmodSync, linkSync, mkdtempSync, readdirSync, rmSync, writeFileSync, symlinkSync, unlinkSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BrowserArtifactStore } from "../src/verification/browser-artifacts";
import { artifactPermissionFixture } from "./helpers/artifact-permissions";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=", "base64");
const source = { engine: "chromium" as const, ownership: "owned" as const, generation: 1 };
const fixtureRoot = artifactPermissionFixture();
describe("private admitted browser artifact storage", () => {
  test("native storage refuses a directory without enforceable owner-only modes before writing artifacts", () => {
    const root = mkdtempSync(path.join(tmpdir(), "rp-browser-artifact-refusal-"));
    try {
      if (process.platform !== "win32") chmodSync(root, 0o755);
      expect(() => new BrowserArtifactStore(root)).toThrow("restricted to its owner");
      expect(readdirSync(root)).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  test("a linked artifact directory cannot authorize writes to its target", () => {
    const parent = mkdtempSync(path.join(tmpdir(), "rp-browser-artifact-link-"));
    try {
      const target = mkdtempSync(path.join(parent, "target-")), alias = path.join(parent, "alias");
      symlinkSync(target, alias, process.platform === "win32" ? "junction" : "dir");
      expect(() => new BrowserArtifactStore(alias)).toThrow();
      expect(readdirSync(target)).toEqual([]);
    } finally { rmSync(parent, { recursive: true, force: true }); }
  });
  test("atomic artifact bytes and hash reopen without live authority or host paths", () => {
    const root = fixtureRoot(mkdtempSync(path.join(tmpdir(), "rp-browser-artifact-")));
    try {
      const store = new BrowserArtifactStore(root);
      const meta = store.admit(png, { kind: "screenshot", raw: false, maskScope: "inputs-editable-private-known-secrets", ...source });
      expect(meta.width).toBe(1); expect(meta.height).toBe(1); expect(meta.bytes).toBe(png.length);
      expect(store.read(meta.id)).toEqual(png);
      const reopened = new BrowserArtifactStore(root); expect(reopened.list()).toEqual([meta]);
      expect(JSON.stringify(meta)).not.toContain(root); expect(JSON.stringify(meta)).not.toContain("sessionId");
      expect(() => reopened.read("../x")).toThrow();
      writeFileSync(path.join(root, `${meta.id}.png`), "corrupted");
      expect(() => reopened.read(meta.id)).toThrow("unavailable");
      expect(reopened.metadata(meta.id).availability).toBe("unavailable");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  test("linked file, unconsented raw, invalid dimensions and immutable capacity refuse", () => {
    const root = fixtureRoot(mkdtempSync(path.join(tmpdir(), "rp-browser-artifact-cap-")));
    try {
      const store = new BrowserArtifactStore(root);
      expect(() => store.admit(png, { kind: "screenshot", raw: true, maskScope: "none", ...source })).toThrow();
      const huge = Buffer.from(png); huge.writeUInt32BE(1921, 16);
      expect(() => store.admit(huge, { kind: "screenshot", raw: false, maskScope: "inputs-editable-private-known-secrets", ...source })).toThrow();
      const first = store.admit(png, { kind: "screenshot", raw: false, maskScope: "inputs-editable-private-known-secrets", ...source });
      const file = path.join(root, `${first.id}.png`), external = path.join(root, "external.png"); writeFileSync(external, png); unlinkSync(file);
      if (process.platform === "win32") linkSync(external, file); else symlinkSync(external, file);
      expect(() => store.read(first.id)).toThrow("unavailable");
      expect(readFileSync(external)).toEqual(png);
      unlinkSync(file); writeFileSync(file, png, { mode: 0o600 });
      for (let i = 1; i < 100; i++) store.admit(png, { kind: "screenshot", raw: false, maskScope: "inputs-editable-private-known-secrets", ...source });
      const before = readFileSync(path.join(root, "manifest.json"));
      expect(() => store.admit(png, { kind: "screenshot", raw: false, maskScope: "inputs-editable-private-known-secrets", ...source })).toThrow("capacity");
      expect(readFileSync(path.join(root, "manifest.json"))).toEqual(before); expect(store.read(first.id)).toEqual(png);
      store.delete(first.id); expect(new BrowserArtifactStore(root).list()).toHaveLength(99);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
