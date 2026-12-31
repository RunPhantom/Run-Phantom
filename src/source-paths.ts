import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { programInProject, quotedFolder, withPort } from "./connect-helper";
import { IS_PACKAGED_RUNTIME } from "./version";

declare const __RUNPHANTOM_SOURCE_ROOT__: string | undefined;

function resolveSourceRoot(): string {
  if (
    typeof __RUNPHANTOM_SOURCE_ROOT__ === "string" &&
    __RUNPHANTOM_SOURCE_ROOT__.length > 0
  ) {
    return __RUNPHANTOM_SOURCE_ROOT__;
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

export const SOURCE_ROOT = resolveSourceRoot();
const typed = (file: string) => /^[\w/.@+-]+$/.test(file) ? file : quotedFolder(file);
/** The name of an installed program, or its file where this shell finds nothing or another one by that name. */
export function installedProgram(file: string, searchPath = process.env.PATH): string {
  const found = Bun.which("runphantom", { PATH: searchPath ?? "" });
  return found && realpathSync(found) === realpathSync(file) ? "runphantom" : typed(file);
}
// PowerShell reads a quoted file as text and does not start it.
const byName = process.platform === "win32";
/** Works in every folder and shell. `bun x runphantom-dev` would ask npm for a package of that name outside this checkout. */
export const PROGRAM = !IS_PACKAGED_RUNTIME ? `bun --cwd=${quotedFolder(SOURCE_ROOT)} src/index.ts` : byName ? "runphantom" : installedProgram(process.execPath);
/** For commands that a person or a coding agent copies from the page into a shell with a PATH of its own. */
export const PROGRAM_FILE = byName ? "runphantom" : typed(process.execPath);
/** For commands that use the folder of the shell, such as `connect` and `eval prove`. */
export const PROGRAM_IN_PROJECT = IS_PACKAGED_RUNTIME ? PROGRAM_FILE : programInProject(SOURCE_ROOT);
/** With the port that was set for this command, so that the printed one finds the same daemon. */
export function programWithPort(program = PROGRAM): string {
  const port = process.env.RUNPHANTOM_PORT?.trim();
  return port ? withPort(port, program, byName) : program;
}
/** Starts the daemon at the address that did not answer. */
export function startCommand(url: string): string {
  const { port } = new URL(url);
  return port && port !== "5947" ? withPort(port, `${PROGRAM} start`, byName) : `${PROGRAM} start`;
}
export const SOURCE_ENTRY = path.join(SOURCE_ROOT, "src", "index.ts");
export const SOURCE_MIGRATIONS_DIR = path.join(SOURCE_ROOT, "drizzle");
export const SOURCE_SKILLS_DIR = path.join(SOURCE_ROOT, "skills");
export const SOURCE_UI_DIR = path.join(SOURCE_ROOT, "app", "dist");
