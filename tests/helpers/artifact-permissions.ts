import { afterEach, spyOn } from "bun:test";
import * as fs from "node:fs";
import path from "node:path";

// Windows cannot express POSIX owner-only modes. Exercise storage and IPC with
// synthetic data under test-owned roots, leaving native refusal tests unmocked.
export function artifactPermissionFixture() {
  const roots = new Set<string>();
  let restore: (() => void) | undefined;
  afterEach(() => {
    restore?.();
    restore = undefined;
    roots.clear();
  });
  return (root: string) => {
    if (process.platform === "win32") {
      roots.add(root);
      restore ??= projectOwnerModes(roots);
    }
    return root;
  };
}

function projectOwnerModes(roots: Set<string>) {
  const { lstatSync, openSync, fstatSync } = fs;
  const files = new Set<number>();
  const directory = spyOn(fs, "lstatSync").mockImplementation(((...args: Parameters<typeof fs.lstatSync>) => {
    const stat = lstatSync(...args);
    if (stat && typeof stat.mode === "number" && roots.has(String(args[0])) && stat.isDirectory()) {
      Object.defineProperty(stat, "mode", { value: stat.mode & ~0o077 });
    }
    return stat;
  }) as typeof fs.lstatSync);
  const open = spyOn(fs, "openSync").mockImplementation((file, flags, mode) => {
    const fd = openSync(file, flags, mode);
    if (typeof file === "string" && flags === (fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW) && roots.has(path.dirname(file))) files.add(fd);
    else files.delete(fd);
    return fd;
  });
  const file = spyOn(fs, "fstatSync").mockImplementation(((...args: Parameters<typeof fs.fstatSync>) => {
    const stat = fstatSync(...args);
    if (files.delete(args[0]) && typeof stat.mode === "number" && stat.isFile()) {
      Object.defineProperty(stat, "mode", { value: stat.mode & ~0o077 });
    }
    return stat;
  }) as typeof fs.fstatSync);
  return () => { file.mockRestore(); open.mockRestore(); directory.mockRestore(); };
}
