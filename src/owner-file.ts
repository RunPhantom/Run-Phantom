import fs from "node:fs";
import path from "node:path";

// POSIX mode bits and a non-following open must both be enforceable by the host.
export const ownerFilesSupported = process.platform !== "win32" && typeof process.getuid === "function" && !!fs.constants.O_NOFOLLOW;

/**
 * Reads a file that only its owner can access, or returns null when there is none. Throws `refused()` when the file or
 * its directory could be changed by someone else, when it changes while it is read, or when it is larger than `maxBytes`.
 */
export function readOwnerFile(file: string, maxBytes: number, refused: () => Error): Buffer | null {
  if (!fs.existsSync(file)) return null;
  if (!ownerFilesSupported) throw refused();
  const uid = process.getuid?.(), directory = path.dirname(file), parent = fs.lstatSync(directory), before = fs.lstatSync(file);
  const trusted = (stat: fs.Stats) => stat.isFile() && stat.nlink === 1 && stat.uid === uid && (stat.mode & 0o077) === 0 &&
    stat.dev === before.dev && stat.ino === before.ino && stat.size === before.size && stat.ctimeMs === before.ctimeMs;
  if (uid === undefined || !parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o022) !== 0 || !trusted(before) || before.size > maxBytes) throw refused();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    if (!trusted(fs.fstatSync(fd))) throw refused();
    const bytes = Buffer.alloc(before.size), count = fs.readSync(fd, bytes, 0, bytes.length, 0);
    const after = fs.lstatSync(directory);
    if (count !== before.size || !trusted(fs.fstatSync(fd)) || !trusted(fs.lstatSync(file)) ||
      parent.dev !== after.dev || parent.ino !== after.ino || parent.mode !== after.mode || parent.uid !== after.uid) throw refused();
    return bytes;
  } finally { fs.closeSync(fd); }
}

/** Makes the folder, and closes one of this user that others can open. A folder that cannot be changed stays as it is; whoever writes to it reports that. */
export function ensurePrivateFolder(folder: string): void {
  try {
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const { mode, uid } = fs.statSync(folder);
    if (process.platform !== "win32" && uid === process.getuid?.() && mode & 0o077) fs.chmodSync(folder, mode & 0o700);
  } catch { /* As above. */ }
}
